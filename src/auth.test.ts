import { describe, expect, test } from "bun:test";
import {
  authEnabled,
  checkCredentials,
  createSession,
  LoginLimiter,
  readCookie,
  safeNext,
  sessionCookie,
  verifySession,
  type AuthSettings,
} from "./auth";

const a: AuthSettings = { username: "teacher", password: "s3cret-pass", scope: "all", sessionDays: 365 };

describe("auth", () => {
  test("login is on only when a password is set", () => {
    expect(authEnabled(a)).toBe(true);
    expect(authEnabled({ ...a, password: "" })).toBe(false);
  });

  test("credentials", () => {
    expect(checkCredentials(a, "teacher", "s3cret-pass")).toBe(true);
    expect(checkCredentials(a, " teacher ", "s3cret-pass")).toBe(true);
    expect(checkCredentials(a, "teacher", "wrong")).toBe(false);
    expect(checkCredentials(a, "other", "s3cret-pass")).toBe(false);
    // no username configured: any username, the password decides
    expect(checkCredentials({ ...a, username: "" }, "whoever", "s3cret-pass")).toBe(true);
  });

  test("sessions verify, expire, and die with a password change", () => {
    const now = 1_000_000;
    const token = createSession(a, now);
    expect(verifySession(a, token, now + 1000)).toBe(true);
    expect(verifySession(a, token, now + 366 * 86_400_000)).toBe(false);
    expect(verifySession({ ...a, password: "new-password" }, token, now)).toBe(false);
    expect(verifySession(a, token.replace(/.$/, (c) => (c === "A" ? "B" : "A")), now)).toBe(false);
    expect(verifySession(a, `${now + 10 ** 9}.forged`, now)).toBe(false);
    expect(verifySession(a, undefined, now)).toBe(false);
    expect(verifySession(a, "garbage", now)).toBe(false);
  });

  test("cookie helpers", () => {
    expect(readCookie("a=1; vs_session=abc.def; b=2", "vs_session")).toBe("abc.def");
    expect(readCookie(null, "vs_session")).toBeUndefined();
    const c = sessionCookie(a, "tok", true);
    expect(c).toContain("HttpOnly");
    expect(c).toContain("Secure");
    expect(c).toContain(`Max-Age=${365 * 86_400}`);
    expect(sessionCookie(a, "tok", false)).not.toContain("Secure");
  });

  test("next only allows same-site paths", () => {
    expect(safeNext("/share?lang=hu")).toBe("/share?lang=hu");
    expect(safeNext("//evil.example")).toBe("/");
    expect(safeNext("https://evil.example")).toBe("/");
    expect(safeNext("/\\evil")).toBe("/");
    expect(safeNext(null)).toBe("/");
  });

  test("limiter locks an IP after repeated failures", () => {
    const l = new LoginLimiter(3, 60_000, 60_000);
    const t = 5_000;
    l.fail("1.1.1.1", t);
    l.fail("1.1.1.1", t);
    expect(l.locked("1.1.1.1", t)).toBe(false);
    l.fail("1.1.1.1", t);
    expect(l.locked("1.1.1.1", t)).toBe(true);
    expect(l.locked("2.2.2.2", t)).toBe(false);
    expect(l.locked("1.1.1.1", t + 61_000)).toBe(false);
    l.succeed("1.1.1.1");
    expect(l.locked("1.1.1.1", t)).toBe(false);
  });
});
