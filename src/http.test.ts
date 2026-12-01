import { describe, expect, test } from "bun:test";
import { clientIp, isSecureRequest, trustsProxy } from "./http";

const h = (o: Record<string, string>) => new Headers(o);

describe("reverse proxy", () => {
  test("auto: a loopback/privát proxyban megbízunk, publikus peerben nem", () => {
    expect(trustsProxy("auto", "127.0.0.1")).toBe(true);
    expect(trustsProxy("auto", "::ffff:172.18.0.1")).toBe(true);
    expect(trustsProxy("auto", "8.8.8.8")).toBe(false);
    expect(trustsProxy("true", "8.8.8.8")).toBe(true);
    expect(trustsProxy("false", "127.0.0.1")).toBe(false);
  });

  test("kliens IP az X-Forwarded-For első eleméből", () => {
    expect(clientIp(h({ "x-forwarded-for": "192.168.1.20, 10.0.0.1" }), "127.0.0.1", "auto")).toBe("192.168.1.20");
    expect(clientIp(h({ "x-real-ip": "192.168.1.21" }), "172.17.0.1", "auto")).toBe("192.168.1.21");
    expect(clientIp(h({ "x-forwarded-for": "1.2.3.4" }), "8.8.8.8", "auto")).toBe("8.8.8.8");
    expect(clientIp(h({}), "::ffff:192.168.5.5", "auto")).toBe("192.168.5.5");
  });

  test("HTTPS felismerése X-Forwarded-Proto alapján", () => {
    expect(isSecureRequest(h({ "x-forwarded-proto": "https" }), false, "127.0.0.1", "auto")).toBe(true);
    expect(isSecureRequest(h({ "x-forwarded-proto": "http" }), false, "127.0.0.1", "auto")).toBe(false);
    expect(isSecureRequest(h({ "x-forwarded-proto": "https" }), false, "8.8.8.8", "auto")).toBe(false);
    expect(isSecureRequest(h({}), true, "8.8.8.8", "auto")).toBe(true);
  });
});
