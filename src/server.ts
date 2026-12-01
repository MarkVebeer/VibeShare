import { join, normalize } from "node:path";
import type { Server } from "bun";
import { config } from "./config";
import { ensureCerts, lanIPv4s } from "./certs";
import { clientIp, isLocalHost, isSecureRequest } from "./http";
import { isLang, renderPage, type Lang } from "./i18n";
import { websocket, status, type WsData } from "./signaling";

const PUBLIC = join(import.meta.dir, "..", "public");
const PAGES: Record<string, string> = {
  "/": "index.html",
  "/share": "share.html",
  "/clock": "clock.html",
};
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

function makeFetch(isTls: boolean) {
  return async (req: Request, server: Server<WsData>) => {
    const url = new URL(req.url);
    const path = url.pathname;
    const peer = server.requestIP(req)?.address || "";
    const q = url.searchParams.get("lang");
    const lang: Lang = isLang(q) ? q : config.language;

    if (path === "/ws") {
      const ip = clientIp(req.headers, peer, config.trustProxy);
      if (server.upgrade(req, { data: { id: null, ip } })) return;
      return new Response("websocket expected", { status: 400 });
    }
    if (path === "/config") {
      return Response.json(
        { iceServers: config.iceServers, httpPort: config.httpPort, httpsPort: config.httpsPort, publicUrl: config.publicUrl, lang },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    if (path === "/health" || path === "/status") {
      return Response.json(
        { ok: true, uptime: Math.round((Date.now() - startedAt) / 1000), build: config.buildSha || null, ...status() },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    // Deploy webhook and status live in the supervisor; forward to its internal port.
    if (path.startsWith("/__deploy/")) return forwardToSupervisor(req, url);

    // Screen capture needs a secure context: send plain HTTP to HTTPS (PUBLIC_URL behind a proxy).
    if (path === "/share" && !isLocalHost(url.hostname) && !isSecureRequest(req.headers, isTls, peer, config.trustProxy)) {
      const keep = isLang(q) ? `?lang=${q}` : "";
      if (config.publicUrl.startsWith("https://")) return Response.redirect(`${config.publicUrl}/share${keep}`, 302);
      if (config.httpsPort) return Response.redirect(`https://${url.hostname}:${config.httpsPort}/share${keep}`, 302);
    }

    if (PAGES[path]) return page(PAGES[path], lang);

    const rel = normalize(path).replace(/^[\\/]+/, "");
    if (rel.includes("..") || rel.endsWith(".html")) return new Response("not found", { status: 404 });
    const file = Bun.file(join(PUBLIC, rel));
    if (!(await file.exists())) return new Response("not found", { status: 404 });
    return new Response(file, { headers: { "Cache-Control": "no-cache" } });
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
  console.log(`\n  VibeShare is running (port ${config.httpPort}, language ${config.language})\n`);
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
    await serveWithRetry({ port: config.internalPort, hostname: "127.0.0.1", fetch: makeFetch(false), websocket }, "internal");
  }
  process.on("message", (m: any) => {
    if (m?.type === "listen") listenPublic();
    else if (m?.type === "shutdown") shutdown("supervisor");
  });
  console.log(`[app] ready, waiting for the supervisor (health: 127.0.0.1:${config.internalPort})`);
} else {
  await listenPublic();
}
