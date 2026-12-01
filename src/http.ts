// Reverse proxy kezelés: valódi kliens IP és protokoll a forwarded headerekből.

const PRIVATE_OR_LOOPBACK = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i;

export const cleanIp = (ip = "") => ip.trim().replace(/^::ffff:/, "").replace(/^\[|\]$/g, "");

export function trustsProxy(mode: string, peerIp: string): boolean {
  if (mode === "true" || mode === "1") return true;
  if (mode === "false" || mode === "0") return false;
  return PRIVATE_OR_LOOPBACK.test(cleanIp(peerIp));
}

/** A kliens IP-je: megbízható proxy mögött az X-Forwarded-For (vagy X-Real-IP) első eleme. */
export function clientIp(headers: Headers, peerIp: string, mode: string): string {
  const peer = cleanIp(peerIp);
  if (!trustsProxy(mode, peer)) return peer;
  const xff = headers.get("x-forwarded-for");
  if (xff) {
    const first = cleanIp(xff.split(",")[0]);
    if (first) return first;
  }
  const real = headers.get("x-real-ip");
  return real ? cleanIp(real) : peer;
}

/** HTTPS-en érkezett-e a kérés (közvetlenül TLS-sel, vagy a proxy szerint). */
export function isSecureRequest(headers: Headers, isTls: boolean, peerIp: string, mode: string): boolean {
  if (isTls) return true;
  if (!trustsProxy(mode, peerIp)) return false;
  const proto = (headers.get("x-forwarded-proto") || "").split(",")[0].trim().toLowerCase();
  return proto === "https";
}

export const isLocalHost = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "[::1]";
