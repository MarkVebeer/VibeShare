// Optional login: a form sets a signed, long-lived session cookie, so a TV signs in once and stays
// signed in. Sessions are stateless (HMAC over the expiry), so they survive restarts and deploys;
// the key is derived from the credentials, so changing the password signs everyone out.
import crypto from "node:crypto";

export type AuthScope = "all" | "share";

export type AuthSettings = {
  username: string;
  password: string;
  scope: AuthScope;
  sessionDays: number;
};

export const COOKIE = "vs_session";

/** Login is on when a password is set. */
export const authEnabled = (a: AuthSettings) => a.password !== "";

const b64url = (buf: Buffer) => buf.toString("base64url");
const sessionKey = (a: AuthSettings) =>
  crypto.createHash("sha256").update(`vibeshare-session\0${a.username}\0${a.password}`).digest();
const sign = (a: AuthSettings, payload: string) => b64url(crypto.createHmac("sha256", sessionKey(a)).update(payload).digest());

/** Compares two strings in constant time (via fixed-length digests). */
export function safeEqual(x: string, y: string): boolean {
  const hx = crypto.createHash("sha256").update(x).digest();
  const hy = crypto.createHash("sha256").update(y).digest();
  return crypto.timingSafeEqual(hx, hy);
}

export function checkCredentials(a: AuthSettings, username: string, password: string): boolean {
  // Evaluate both, so the response time doesn't reveal which one was wrong.
  const userOk = a.username === "" ? true : safeEqual(username.trim(), a.username);
  const passOk = safeEqual(password, a.password);
  return userOk && passOk;
}

export function createSession(a: AuthSettings, now = Date.now()): string {
  const exp = String(now + a.sessionDays * 86_400_000);
  return `${exp}.${sign(a, exp)}`;
}

export function verifySession(a: AuthSettings, token: string | undefined, now = Date.now()): boolean {
  if (!token) return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const exp = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!/^\d+$/.test(exp) || Number(exp) < now) return false;
  return safeEqual(sig, sign(a, exp));
}

export function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

export function sessionCookie(a: AuthSettings, token: string, secure: boolean): string {
  const maxAge = Math.round(a.sessionDays * 86_400);
  return `${COOKIE}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export const clearCookie = (secure: boolean) =>
  `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;

/** Only same-site paths are allowed as the post-login target. */
export function safeNext(next: string | null | undefined): string {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return "/";
  return next;
}

/** Brute-force guard: after `max` failures within `windowMs`, an IP is locked out for `lockMs`. */
export class LoginLimiter {
  private entries = new Map<string, { fails: number; first: number; lockedUntil: number }>();
  constructor(private max = 5, private windowMs = 10 * 60_000, private lockMs = 10 * 60_000) {}

  locked(ip: string, now = Date.now()): boolean {
    const e = this.entries.get(ip);
    return !!e && e.lockedUntil > now;
  }

  fail(ip: string, now = Date.now()): void {
    let e = this.entries.get(ip);
    if (!e || now - e.first > this.windowMs) e = { fails: 0, first: now, lockedUntil: 0 };
    e.fails++;
    if (e.fails >= this.max) e.lockedUntil = now + this.lockMs;
    this.entries.set(ip, e);
    if (this.entries.size > 10_000) this.prune(now);
  }

  succeed(ip: string): void {
    this.entries.delete(ip);
  }

  private prune(now: number) {
    for (const [ip, e] of this.entries) if (e.lockedUntil < now && now - e.first > this.windowMs) this.entries.delete(ip);
  }
}
