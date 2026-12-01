// Every setting can be overridden from the environment (on Pelican: the Startup tab).
import type { AuthSettings } from "./auth";
import { isLang, type Lang } from "./i18n";

const env = process.env;

const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" ? Number(v) : d);
const lang = (env.LANGUAGE || "en").trim().toLowerCase();

export const config = {
  /** Public HTTP port. Pelican passes the allocation port in SERVER_PORT. */
  httpPort: num(env.SERVER_PORT || env.PORT, 8080),
  /**
   * Extra HTTPS port with its own (self-signed) certificate, for running on a LAN without a
   * reverse proxy: getDisplayMedia only works in a secure context. 0 turns it off (use 0 behind a proxy).
   */
  httpsPort: num(env.HTTPS_PORT, 8443),
  /** Own certificate and key for the HTTPS port. Without them a self-signed pair is generated into certs/. */
  tlsCert: env.TLS_CERT || "",
  tlsKey: env.TLS_KEY || "",
  /** Public address behind the reverse proxy, e.g. https://share.example.com (no trailing slash). */
  publicUrl: (env.PUBLIC_URL || "").trim().replace(/\/+$/, ""),
  /** UI language: en or hu. Pages also accept ?lang=xx. */
  language: (isLang(lang) ? lang : "en") as Lang,
  /**
   * Optional login. On when AUTH_PASSWORD is set. AUTH_SCOPE "share" (default) protects only the share page,
   * so anyone can watch; "all" protects every page (TVs sign in once). Sessions last AUTH_SESSION_DAYS.
   */
  auth: {
    username: (env.AUTH_USERNAME || "").trim(),
    password: env.AUTH_PASSWORD || "",
    scope: env.AUTH_SCOPE === "all" ? "all" : "share",
    sessionDays: Math.max(1, num(env.AUTH_SESSION_DAYS, 365)),
  } satisfies AuthSettings as AuthSettings,
  /**
   * Accept X-Forwarded-For / X-Forwarded-Proto. "auto": only when the direct peer is a loopback or
   * private address (a typical reverse proxy). "true" / "false" force it.
   */
  trustProxy: (env.TRUST_PROXY || "auto").toLowerCase(),
  /** How long a disconnected client is kept, so a WebSocket blip never tears down the P2P links. */
  sharerGraceMs: num(env.SHARER_GRACE_MS, 8000),
  viewerGraceMs: num(env.VIEWER_GRACE_MS, 10000),
  /** Under the supervisor: internal health port (127.0.0.1 only); the public port opens on an IPC signal. */
  internalPort: num(env.INTERNAL_PORT, 0),
  supervised: env.VIBESHARE_SUPERVISED === "1",
  deployControlUrl: env.DEPLOY_CONTROL_URL || "",
  buildSha: env.BUILD_SHA || "",
  iceServers: buildIceServers(),
};

function buildIceServers(): RTCIceServer[] {
  const servers: RTCIceServer[] = [];
  const stun = env.STUN_URLS ?? "stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478";
  if (stun) servers.push({ urls: stun.split(",").map((s) => s.trim()).filter(Boolean) });
  // Optional TURN: only needed for symmetric NAT / strict firewalls across the internet.
  if (env.TURN_URL) {
    servers.push({
      urls: env.TURN_URL.split(",").map((s) => s.trim()),
      username: env.TURN_USER || "",
      credential: env.TURN_PASS || "",
    });
  }
  return servers;
}
