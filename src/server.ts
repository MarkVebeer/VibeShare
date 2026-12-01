import { join, normalize } from "node:path";
import type { Server } from "bun";
import { config } from "./config";
import { ensureCerts, lanIPv4s } from "./certs";
import {
  authEnabled,
  checkCredentials,
  clearCookie,
  COOKIE,
  createSession,
  LoginLimiter,
  readCookie,
  safeNext,
  sessionCookie,
  verifySession,
} from "./auth";
import { clientIp, isLocalHost, isSecureRequest } from "./http";
import { isLang, renderPage, type Lang } from "./i18n";
import { websocket, status, type WsData } from "./signaling";

const PUBLIC = join(import.meta.dir, "..", "public");
const PAGES: Record<string, string> = {
  "/": "index.html",
  "/share": "share.html",
  "/clock": "clock.html",
  "/probe": "probe.html",
};
// Open even when every page needs a login: app manifest/icons (fetched without cookies), and the
// /probe diagnostics page with the two scripts it needs, so a TV can be checked before signing in.
const PUBLIC_ASSETS = new Set(["/manifest.webmanifest", "/icon-192.png", "/icon-512.png", "/probe", "/probe/results", "/common.js", "/wc-caps.js"]);

/** Recent /probe reports (in memory): what each device can encode/decode. */
const probeResults: Record<string, unknown>[] = [];
async function handleProbeResults(req: Request, ip: string): Promise<Response> {
  if (req.method === "POST") {
    const text = await req.text();
    if (text.length > 8192) return new Response("too large", { status: 413 });
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      return new Response("bad json", { status: 400 });
    }
    const str = (v: unknown, n: number) => String(v ?? "").slice(0, n);
    const b = body?.bench;
    probeResults.unshift({
      at: Date.now(),
      ip,
      ua: str(body?.ua, 400),
      view: str(body?.view, 200),
      share: str(body?.share, 200),
      bench: b ? { label: str(b.label, 20), encFps: Number(b.encFps) || 0, decFps: Number(b.decFps) || 0, decMs: Number(b.decMs) || 0 } : null,
    });
    probeResults.length = Math.min(probeResults.length, 20);
    return new Response(null, { status: 204 });
  }
  return Response.json(probeResults, { headers: { "Cache-Control": "no-store" } });
}
const startedAt = Date.now();

// Pages are immutable within a release, so each (page, language) is rendered once.
const pageCache = new Map<string, string>();
async function page(file: string, lang: Lang): Promise<Response> {
  const key = `${file}:${lang}`;
  let html = pageCache.get(key);
  if (html === undefined) {
    html = renderPage(await Bun.file(join(PUBLIC, file)).text(), lang);
    pageCache.set(key, html);
  }
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
}

const auth = config.auth;
const loginOn = authEnabled(auth);
const limiter = new LoginLimiter();

/** Whether a path needs a signed-in session (when login is on). */
function protectedPath(path: string): boolean {
  if (path === "/login" || path === "/logout" || path === "/health" || path.startsWith("/__deploy/")) return false;
  // Browsers fetch the manifest without cookies; the app icons aren't sensitive either.
  if (PUBLIC_ASSETS.has(path)) return false;
  if (auth.scope === "all") return true;
  // scope "share": the share page and the sharer's state; the WebSocket checks the sharer role itself
  return path === "/share" || path === "/status";
}

const redirect = (location: string, headers: Record<string, string> = {}) =>
  new Response(null, { status: 303, headers: { Location: location, ...headers } });

async function handleLogin(req: Request, ip: string, secure: boolean, lang: Lang): Promise<Response> {
  if (!loginOn) return redirect("/");
  if (req.method !== "POST") return page("login.html", lang);
  const form = await req.formData().catch(() => null);
  const next = safeNext(String(form?.get("next") ?? "/"));
  const back = (error: string) => redirect(`/login?error=${error}&next=${encodeURIComponent(next)}${lang !== config.language ? `&lang=${lang}` : ""}`);
  if (limiter.locked(ip)) return back("locked");
  const ok = checkCredentials(auth, String(form?.get("username") ?? ""), String(form?.get("password") ?? ""));
  if (!ok) {
    limiter.fail(ip);
    console.log(`[auth] failed login from ${ip}`);
    return back(limiter.locked(ip) ? "locked" : "1");
  }
  limiter.succeed(ip);
  return redirect(next, { "Set-Cookie": sessionCookie(auth, createSession(auth), secure) });
}

function makeFetch(isTls: boolean, internal = false) {
  return async (req: Request, server: Server<WsData>) => {
    const url = new URL(req.url);
    const path = url.pathname;
    const peer = server.requestIP(req)?.address || "";
    const ip = clientIp(req.headers, peer, config.trustProxy);
    const secure = isSecureRequest(req.headers, isTls, peer, config.trustProxy);
    const q = url.searchParams.get("lang");
    const lang: Lang = isLang(q) ? q : config.language;
    // The supervisor's internal health port never needs a session.
    const signedIn = !loginOn || internal || verifySession(auth, readCookie(req.headers.get("cookie"), COOKIE));

    // Screen capture needs a secure context: send plain HTTP to HTTPS (PUBLIC_URL behind a proxy).
    if (path === "/share" && !isLocalHost(url.hostname) && !secure) {
      const keep = isLang(q) ? `?lang=${q}` : "";
      if (config.publicUrl.startsWith("https://")) return Response.redirect(`${config.publicUrl}/share${keep}`, 302);
      if (config.httpsPort) return Response.redirect(`https://${url.hostname}:${config.httpsPort}/share${keep}`, 302);
    }

    if (path === "/login") return handleLogin(req, ip, secure, lang);
    if (path === "/logout") return redirect(auth.scope === "all" ? "/login" : "/", { "Set-Cookie": clearCookie(secure) });

    if (loginOn && !signedIn && protectedPath(path)) {
      if (PAGES[path]) return redirect(`/login?next=${encodeURIComponent(path + url.search)}`);
      return new Response("login required", { status: 401 });
    }

    if (path === "/ws") {
      if (server.upgrade(req, { data: { id: null, ip, signedIn } })) return;
      return new Response("websocket expected", { status: 400 });
    }
    if (path === "/config") {
      return Response.json(
        { iceServers: config.iceServers, httpPort: config.httpPort, httpsPort: config.httpsPort, publicUrl: config.publicUrl, lang, login: loginOn },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    if (path === "/probe/results") return handleProbeResults(req, ip);
    if (path === "/health") {
      return Response.json(
        { ok: true, uptime: Math.round((Date.now() - startedAt) / 1000), build: config.buildSha || null },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    if (path === "/status") {
      return Response.json(
        { ok: true, uptime: Math.round((Date.now() - startedAt) / 1000), build: config.buildSha || null, ...status() },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    // Deploy webhook and status live in the supervisor; forward to its internal port.
    if (path.startsWith("/__deploy/")) return forwardToSupervisor(req, url);

    if (PAGES[path]) return page(PAGES[path], lang);

    const rel = normalize(path).replace(/^[\\/]+/, "");
    if (rel.includes("..") || rel.endsWith(".html")) return new Response("not found", { status: 404 });
    const file = Bun.file(join(PUBLIC, rel));
    if (!(await file.exists())) return new Response("not found", { status: 404 });
    const headers: Record<string, string> = { "Cache-Control": "no-cache" };
    if (rel.endsWith(".webmanifest")) headers["Content-Type"] = "application/manifest+json";
    return new Response(file, { headers });
  };
}

async function forwardToSupervisor(req: Request, url: URL) {
  if (!config.deployControlUrl) return new Response("Not found", { status: 404 });
  try {
    const res = await fetch(`${config.deployControlUrl}${url.pathname}${url.search}`, {
      method: req.method,
      headers: req.headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
      signal: AbortSignal.timeout(10_000),
    });
    return new Response(res.body, { status: res.status, headers: res.headers });
  } catch {
    return new Response("Deploy supervisor unreachable", { status: 502 });
  }
}

// ---------- listeners ----------

const servers: Server<WsData>[] = [];

/** Binds with retries: during a deploy switch the previous release is just releasing the port. */
async function serveWithRetry(opts: Parameters<typeof Bun.serve<WsData>>[0], label: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      const s = Bun.serve<WsData>(opts);
      servers.push(s);
      return s;
    } catch (err) {
      if (attempt >= 100) throw err;
      if (attempt === 0) console.log(`[app] ${label} port is busy, waiting…`);
      await Bun.sleep(100);
    }
  }
}

let listening = false;
async function listenPublic() {
  if (listening) return;
  listening = true;
  await serveWithRetry({ port: config.httpPort, hostname: "0.0.0.0", fetch: makeFetch(false), websocket, idleTimeout: 30 }, "HTTP");
  if (config.httpsPort) {
    const { cert, key } = await ensureCerts();
    await serveWithRetry(
      {
        port: config.httpsPort,
        hostname: "0.0.0.0",
        tls: { cert: Bun.file(cert), key: Bun.file(key) },
        fetch: makeFetch(true),
        websocket,
        idleTimeout: 30,
      },
      "HTTPS",
    );
  }
  printUrls();
  process.send?.({ type: "listening" });
}

function printUrls() {
  console.log(`\n  VibeShare is running (port ${config.httpPort}, language ${config.language}, login ${loginOn ? `on (${auth.scope === "all" ? "every page" : "share page only"})` : "off"})\n`);
  if (config.publicUrl) {
    console.log(`  Watch (TV):  ${config.publicUrl}/`);
    console.log(`  Share:       ${config.publicUrl}/share\n`);
    return;
  }
  const ips = lanIPv4s();
  console.log("  Watch (save this link on the TV):");
  for (const ip of ips) console.log(`    http://${ip}:${config.httpPort}/`);
  console.log("\n  Start sharing:");
  console.log(`    http://localhost:${config.httpPort}/share   (on this machine)`);
  if (config.httpsPort) for (const ip of ips) console.log(`    https://${ip}:${config.httpsPort}/share`);
  console.log("");
}

let stopping = false;
function shutdown(reason: string) {
  if (stopping) return;
  stopping = true;
  console.log(`[app] shutting down (${reason})`);
  // WebSocket clients reconnect to the next release right away; P2P video keeps flowing meanwhile.
  for (const s of servers) s.stop(true);
  setTimeout(() => process.exit(0), 50);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

if (config.supervised) {
  // Internal health port for the supervisor; the public port opens only when the switch comes.
  if (config.internalPort) {
    await serveWithRetry({ port: config.internalPort, hostname: "127.0.0.1", fetch: makeFetch(false, true), websocket }, "internal");
  }
  process.on("message", (m: any) => {
    if (m?.type === "listen") listenPublic();
    else if (m?.type === "shutdown") shutdown("supervisor");
  });
  console.log(`[app] ready, waiting for the supervisor (health: 127.0.0.1:${config.internalPort})`);
} else {
  await listenPublic();
}
