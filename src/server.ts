import { join, normalize } from "node:path";
import type { Server } from "bun";
import { config } from "./config";
import { ensureCerts, lanIPv4s } from "./certs";
import { clientIp, isLocalHost, isSecureRequest } from "./http";
import { websocket, status, type WsData } from "./signaling";

const PUBLIC = join(import.meta.dir, "..", "public");
const PAGES: Record<string, string> = {
  "/": "index.html",
  "/share": "share.html",
  "/clock": "clock.html",
};
const startedAt = Date.now();

function makeFetch(isTls: boolean) {
  return async (req: Request, server: Server<WsData>) => {
    const url = new URL(req.url);
    const path = url.pathname;
    const peer = server.requestIP(req)?.address || "";

    if (path === "/ws") {
      const ip = clientIp(req.headers, peer, config.trustProxy);
      if (server.upgrade(req, { data: { id: null, ip } })) return;
      return new Response("websocket expected", { status: 400 });
    }
    if (path === "/config") {
      return Response.json(
        { iceServers: config.iceServers, httpPort: config.httpPort, httpsPort: config.httpsPort, publicUrl: config.publicUrl },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    if (path === "/health" || path === "/status") {
      return Response.json(
        { ok: true, uptime: Math.round((Date.now() - startedAt) / 1000), build: config.buildSha || null, ...status() },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    // Deploy webhook / státusz: a supervisor belső portjára továbbítjuk.
    if (path.startsWith("/__deploy/")) return forwardToSupervisor(req, url);

    // A megosztáshoz secure context kell: HTTP-ről átdobjuk HTTPS-re (proxy mögött a PUBLIC_URL-re).
    if (path === "/share" && !isLocalHost(url.hostname) && !isSecureRequest(req.headers, isTls, peer, config.trustProxy)) {
      if (config.publicUrl.startsWith("https://")) return Response.redirect(`${config.publicUrl}/share`, 302);
      if (config.httpsPort) return Response.redirect(`https://${url.hostname}:${config.httpsPort}/share`, 302);
    }

    const rel = PAGES[path] ?? normalize(path).replace(/^[\\/]+/, "");
    if (rel.includes("..")) return new Response("no", { status: 400 });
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

// ---------- szerverek indítása ----------

const servers: Server<WsData>[] = [];

/** Bind újrapróbálással: deploy átváltáskor a régi release épp engedi el a portot. */
async function serveWithRetry(opts: Parameters<typeof Bun.serve<WsData>>[0], label: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      const s = Bun.serve<WsData>(opts);
      servers.push(s);
      return s;
    } catch (err) {
      if (attempt >= 100) throw err;
      if (attempt === 0) console.log(`[app] ${label} port foglalt, várok…`);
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
  console.log(`\n  VibeShare fut (port ${config.httpPort})\n`);
  if (config.publicUrl) {
    console.log(`  Nézés (TV):  ${config.publicUrl}/`);
    console.log(`  Megosztás:   ${config.publicUrl}/share\n`);
    return;
  }
  const ips = lanIPv4s();
  console.log("  Nézés (TV-re ezt mentsd el):");
  for (const ip of ips) console.log(`    http://${ip}:${config.httpPort}/`);
  console.log("\n  Megosztás indítása:");
  console.log(`    http://localhost:${config.httpPort}/share   (ezen a gépen)`);
  if (config.httpsPort) for (const ip of ips) console.log(`    https://${ip}:${config.httpsPort}/share`);
  console.log("");
}

let stopping = false;
function shutdown(reason: string) {
  if (stopping) return;
  stopping = true;
  console.log(`[app] leállás (${reason})`);
  // A WS kliensek azonnal újracsatlakoznak az új release-hez; a P2P média közben megy tovább.
  for (const s of servers) s.stop(true);
  setTimeout(() => process.exit(0), 50);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

if (config.supervised) {
  // Belső health port a supervisornak; a publikus portot csak akkor nyitjuk, amikor az átváltás jön.
  if (config.internalPort) {
    await serveWithRetry({ port: config.internalPort, hostname: "127.0.0.1", fetch: makeFetch(false), websocket }, "belső");
  }
  process.on("message", (m: any) => {
    if (m?.type === "listen") listenPublic();
    else if (m?.type === "shutdown") shutdown("supervisor");
  });
  console.log(`[app] kész, várom a supervisor jelét (health: 127.0.0.1:${config.internalPort})`);
} else {
  await listenPublic();
}
