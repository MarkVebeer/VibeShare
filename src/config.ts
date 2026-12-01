// Minden beállítás env változóból felülírható (Pelicanben a Startup fülön).
const env = process.env;

const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" ? Number(v) : d);

export const config = {
  /** Publikus HTTP port. Pelican a SERVER_PORT-ban adja az allocation portját. */
  httpPort: num(env.SERVER_PORT || env.PORT, 8080),
  /**
   * Külön HTTPS port saját (self-signed) certtel, LAN-os futtatáshoz reverse proxy nélkül:
   * a getDisplayMedia csak secure contextben megy. Reverse proxy mögött 0 (kikapcsolva).
   */
  httpsPort: num(env.HTTPS_PORT, 8443),
  /** Saját cert/key a HTTPS porthoz. Ha nincs megadva, self-signed generálódik a certs/ mappába. */
  tlsCert: env.TLS_CERT || "",
  tlsKey: env.TLS_KEY || "",
  /** A publikus cím a reverse proxy mögött, pl. https://share.example.com (perjel nélkül). */
  publicUrl: (env.PUBLIC_URL || "").trim().replace(/\/+$/, ""),
  /**
   * X-Forwarded-For / X-Forwarded-Proto elfogadása. "auto": csak ha a közvetlen kapcsolat
   * loopback vagy privát címről jön (tipikus reverse proxy). "true" / "false" kényszerít.
   */
  trustProxy: (env.TRUST_PROXY || "auto").toLowerCase(),
  /** Ennyi ideig tartjuk meg a lecsatlakozott klienst (WS blip ne törje a P2P kapcsolatot). */
  sharerGraceMs: num(env.SHARER_GRACE_MS, 8000),
  viewerGraceMs: num(env.VIEWER_GRACE_MS, 10000),
  /** Supervisor alatt: belső health port (csak 127.0.0.1), és a publikus portot csak IPC jelre nyitjuk. */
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
  // Opcionális TURN – csak szimmetrikus NAT / szigorú tűzfal esetén kell (interneten át).
  if (env.TURN_URL) {
    servers.push({
      urls: env.TURN_URL.split(",").map((s) => s.trim()),
      username: env.TURN_USER || "",
      credential: env.TURN_PASS || "",
    });
  }
  return servers;
}
