import { describe, expect, test } from "bun:test";
import "../public/wc-wire.js";

const W = (globalThis as any).VSWire;
const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 255);
const meta = (o: Record<string, unknown> = {}) => ({ seq: 1, baseSeq: 1, key: false, layer: 0, ts: 1_700_000_000_123.5, dur: 16_667, cfg: 3, ...o });

describe("wc-wire framing", () => {
  test("header round-trip", () => {
    const [msg] = W.split(bytes(100), meta({ key: true, layer: 2, seq: 4_000_000_000, baseSeq: 77 }));
    const h = W.parse(msg);
    expect([h.key, h.layer, h.seq, h.baseSeq, h.chunk, h.chunks, h.ts, h.dur, h.cfg]).toEqual([true, 2, 4_000_000_000, 77, 0, 1, 1_700_000_000_123.5, 16_667, 3]);
    expect(h.payload.byteLength).toBe(100);
    expect(W.parse(new ArrayBuffer(10))).toBeNull();
  });

  test("a big frame is split and reassembled byte for byte", () => {
    const data = bytes(70_000);
    const msgs = W.split(data, meta({ key: true }), 16_000);
    expect(msgs.length).toBe(5);
    const r = new W.Reassembler();
    const done = msgs.map((m: ArrayBuffer) => r.push(m)).filter(Boolean);
    expect(done.length).toBe(1);
    expect(done[0].key).toBe(true);
    expect(Buffer.compare(Buffer.from(done[0].data), Buffer.from(data))).toBe(0);
  });

  test("slices may arrive out of order, duplicates are ignored", () => {
    const data = bytes(40_000, 7);
    const msgs = W.split(data, meta({ seq: 9 }), 16_000);
    const r = new W.Reassembler();
    expect(r.push(msgs[2])).toBeNull();
    expect(r.push(msgs[0])).toBeNull();
    expect(r.push(msgs[0])).toBeNull();
    const f = r.push(msgs[1]);
    expect(Buffer.compare(Buffer.from(f.data), Buffer.from(data))).toBe(0);
  });

  test("a frame with a missing slice is discarded once a newer frame completes", () => {
    const r = new W.Reassembler();
    const broken = W.split(bytes(30_000), meta({ seq: 1 }), 16_000);
    r.push(broken[0]); // slice 1 never arrives
    const next = W.split(bytes(100), meta({ seq: 2 }), 16_000);
    expect(r.push(next[0]).seq).toBe(2);
    expect(r.push(broken[1])).toBeNull(); // too late: stale
    expect(Object.keys(r.partial).length).toBe(0);
  });

  test("decodability: keyframes, base chain, enhancement layers", () => {
    const s = { cfg: 3, baseSeq: 10 };
    expect(W.check(null, { key: true, cfg: 3 })).toBe("decode");
    expect(W.check(null, { key: false, cfg: 3, layer: 0, baseSeq: 1 })).toBe("gap");
    expect(W.check(s, { key: false, cfg: 3, layer: 0, baseSeq: 11 })).toBe("decode");
    expect(W.check(s, { key: false, cfg: 3, layer: 0, baseSeq: 13 })).toBe("gap"); // base frames lost
    expect(W.check(s, { key: false, cfg: 3, layer: 1, baseSeq: 10 })).toBe("decode"); // enhancement on top of the latest base
    expect(W.check(s, { key: false, cfg: 3, layer: 1, baseSeq: 9 })).toBe("gap");
    expect(W.check(s, { key: false, cfg: 4, layer: 0, baseSeq: 11 })).toBe("gap"); // new encoder config needs a keyframe
  });
});
