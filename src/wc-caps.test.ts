import { describe, expect, test } from "bun:test";
import "../public/wc-caps.js";

const C = (globalThis as any).VSCaps;
const enc = (families: Record<string, object>) => ({ webcodecs: true, processor: true, families });
const dec = (families: Record<string, object>) => ({ webcodecs: true, generator: true, families });

describe("codec choice", () => {
  test("hardware on both sides wins over family order", () => {
    const e = enc({ h264: { hw: false, sw: true, codec: "avc1.42E033" }, vp9: { hw: true, sw: true, codec: "vp09.00.41.08" } });
    const d = dec({ h264: { hw: true, sw: true }, vp9: { hw: true, sw: true } });
    expect(C.choose(e, d)).toMatchObject({ family: "vp9", encHw: true, decHw: true });
  });

  test("same tier: H264 before VP9 before VP8", () => {
    const e = enc({ h264: { hw: true, codec: "avc1.42E033" }, vp9: { hw: true, codec: "vp09.00.41.08" }, vp8: { hw: true, codec: "vp8" } });
    const d = dec({ h264: { hw: true }, vp9: { hw: true }, vp8: { hw: true } });
    expect(C.choose(e, d).family).toBe("h264");
  });

  test("Chromium without H264 falls back to a codec both have", () => {
    const e = enc({ vp8: { hw: false, sw: true, codec: "vp8" }, vp9: { hw: false, sw: true, codec: "vp09.00.10.08" } });
    const d = dec({ h264: { hw: true }, vp8: { hw: true } });
    expect(C.choose(e, d)).toMatchObject({ family: "vp8", codec: "vp8", decHw: true });
  });

  test("no WebCodecs, no track processor, or no common codec -> classic WebRTC", () => {
    const e = enc({ vp8: { sw: true, codec: "vp8" } });
    expect(C.choose(e, { webcodecs: false, families: {} })).toBeNull();
    expect(C.choose({ ...e, processor: false }, dec({ vp8: { sw: true } }))).toBeNull();
    expect(C.choose(e, dec({ h264: { hw: true } }))).toBeNull();
    expect(C.choose(null, dec({ vp8: { sw: true } }))).toBeNull();
  });
});
