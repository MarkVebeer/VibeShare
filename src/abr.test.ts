import { describe, expect, test } from "bun:test";
// @ts-ignore plain browser ES module, no types
import { LinkRate } from "../public/abr.js";

// Minimal RTCStatsReport stand-in: the sharer sends `fps` frames per second.
const stats = (fps: number, t: number, bytes: number) =>
  new Map<string, any>([["out", { type: "outbound-rtp", kind: "video", framesPerSecond: fps, timestamp: t, bytesSent: bytes, frameWidth: 1920, frameHeight: 1080 }]]);
const fb = (o: Record<string, number | boolean | null>) => ({ fps: 60, dropped: 0, freezes: 0, jb: 10, dec: 5, lag: 20, ...o });

describe("per-viewer rate control", () => {
  test("a viewer that keeps up stays at full rate", () => {
    const r = new LinkRate();
    for (let i = 1; i <= 10; i++) r.update(stats(60, i * 1000, i * 1e6), fb({}), i * 1000);
    expect(r.vcap).toBe(1);
    expect(r.fpsCap).toBe(Infinity);
  });

  test("a lagging viewer gets less bitrate", () => {
    const r = new LinkRate();
    r.update(stats(60, 1000, 1e6), fb({ lag: 400 }), 1000);
    expect(r.vcap).toBeLessThan(1);
  });

  test("a decode-bound TV gets a frame rate cap near what it decodes, and it recovers", () => {
    const r = new LinkRate();
    let t = 0;
    for (let i = 0; i < 6; i++) r.update(stats(60, (t += 1000), t * 1e3), fb({ fps: 32, lag: 200 }), t);
    expect(r.fpsCap).toBe(30);
    // keeps up again: the cap is given back step by step (every 10 s)
    for (let i = 0; i < 120; i++) r.update(stats(30, (t += 1000), t * 1e3), fb({ fps: 30, lag: 30 }), t);
    expect(r.fpsCap).toBe(Infinity);
  });

  test("a static picture (few frames sent) is not mistaken for a slow decoder", () => {
    const r = new LinkRate();
    let t = 0;
    for (let i = 0; i < 10; i++) r.update(stats(2, (t += 1000), t * 10), fb({ fps: 1, lag: 130, freezes: 1 }), t);
    expect(r.fpsCap).toBe(Infinity);
    expect(r.vcap).toBe(1);
  });
});
