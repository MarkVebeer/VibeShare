/* Binary framing for encoded video frames sent over a data channel (one-encode mode).
 * Classic script (ES2017); attaches to globalThis.VSWire, and is also loadable in bun tests.
 *
 * Every message = 30-byte header + a slice of one encoded frame. Big frames (keyframes) are split
 * into several messages. Header, little endian:
 *   u16 magic 0x5653 ("VS") | u8 version | u8 flags (bit0 key, bits1-2 temporal layer)
 *   u32 seq       frame number, unique per encoder (used to reassemble)
 *   u32 baseSeq   counts base-layer (layer 0) frames; enhancement frames carry the current one
 *   u16 chunk     index of this slice | u16 chunks  number of slices
 *   f64 ts        capture time, ms since the epoch (sharer clock)
 *   u32 dur       duration in µs | u16 cfg  encoder configuration id
 *
 * baseSeq lets a viewer tell "frames were dropped on purpose" (enhancement layer, harmless) from
 * "the reference chain is broken" (needs a keyframe).
 */
(function (root) {
  "use strict";
  var MAGIC = 0x5653, VERSION = 1, HEADER = 30;
  var MAX_CHUNK = 16000; // payload bytes per message; safe for every SCTP implementation

  /** Splits one encoded frame into messages. meta: {seq, baseSeq, key, layer, ts, dur, cfg} */
  function split(data, meta, maxChunk) {
    var size = maxChunk || MAX_CHUNK;
    var bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    var count = Math.max(1, Math.ceil(bytes.byteLength / size));
    var out = [];
    for (var i = 0; i < count; i++) {
      var part = bytes.subarray(i * size, Math.min(bytes.byteLength, (i + 1) * size));
      var buf = new ArrayBuffer(HEADER + part.byteLength);
      var v = new DataView(buf);
      v.setUint16(0, MAGIC, true);
      v.setUint8(2, VERSION);
      v.setUint8(3, (meta.key ? 1 : 0) | ((meta.layer & 3) << 1));
      v.setUint32(4, meta.seq >>> 0, true);
      v.setUint32(8, meta.baseSeq >>> 0, true);
      v.setUint16(12, i, true);
      v.setUint16(14, count, true);
      v.setFloat64(16, meta.ts || 0, true);
      v.setUint32(24, Math.max(0, Math.round(meta.dur || 0)) >>> 0, true);
      v.setUint16(28, meta.cfg & 0xffff, true);
      new Uint8Array(buf, HEADER).set(part);
      out.push(buf);
    }
    return out;
  }

  /** Reads a message header; null if it isn't one of ours. */
  function parse(buf) {
    if (!buf || buf.byteLength < HEADER) return null;
    var v = new DataView(buf);
    if (v.getUint16(0, true) !== MAGIC || v.getUint8(2) !== VERSION) return null;
    var flags = v.getUint8(3);
    return {
      key: (flags & 1) === 1,
      layer: (flags >> 1) & 3,
      seq: v.getUint32(4, true),
      baseSeq: v.getUint32(8, true),
      chunk: v.getUint16(12, true),
      chunks: v.getUint16(14, true),
      ts: v.getFloat64(16, true),
      dur: v.getUint32(24, true),
      cfg: v.getUint16(28, true),
      payload: new Uint8Array(buf, HEADER),
    };
  }

  /**
   * Collects slices into whole frames. push() returns {meta..., data} when a frame completes,
   * otherwise null. Slices may arrive in any order; frames that never complete are dropped once
   * newer frames have completed (keeps at most `keep` partial frames).
   */
  function Reassembler(keep) {
    this.keep = keep || 8;
    this.partial = {}; // seq -> {h, parts[], got, bytes}
    this.lastDone = -1;
  }
  Reassembler.prototype.push = function (buf) {
    var h = parse(buf);
    if (!h || h.chunks === 0 || h.chunk >= h.chunks) return null;
    if (h.seq <= this.lastDone && this.lastDone - h.seq < 0x7fffffff) return null; // stale
    var f = this.partial[h.seq];
    if (!f) {
      f = this.partial[h.seq] = { h: h, parts: new Array(h.chunks), got: 0, bytes: 0 };
    }
    if (f.parts[h.chunk]) return null; // duplicate
    f.parts[h.chunk] = h.payload;
    f.got++;
    f.bytes += h.payload.byteLength;
    if (f.got < h.chunks) return null;

    delete this.partial[h.seq];
    this.lastDone = h.seq;
    // drop partial frames that can no longer complete in time
    var seqs = Object.keys(this.partial);
    for (var i = 0; i < seqs.length; i++) {
      var s = Number(seqs[i]);
      if (s < h.seq || seqs.length - i > this.keep) delete this.partial[s];
    }
    var data = new Uint8Array(f.bytes), off = 0;
    for (var j = 0; j < f.parts.length; j++) {
      data.set(f.parts[j], off);
      off += f.parts[j].byteLength;
    }
    var m = f.h;
    return { key: m.key, layer: m.layer, seq: m.seq, baseSeq: m.baseSeq, ts: m.ts, dur: m.dur, cfg: m.cfg, data: data };
  };

  /**
   * Decides whether a completed frame can be decoded given what was decoded before.
   * state: {cfg, baseSeq} of the last decodable frame (null before the first keyframe).
   * Returns "decode", "skip" (harmless: wrong config or old) or "gap" (need a keyframe).
   */
  function check(state, f) {
    if (f.key) return "decode";
    if (!state || state.cfg !== f.cfg) return "gap";
    if (f.layer === 0) return f.baseSeq === ((state.baseSeq + 1) >>> 0) ? "decode" : f.baseSeq <= state.baseSeq ? "skip" : "gap";
    return f.baseSeq === state.baseSeq ? "decode" : "gap"; // enhancement frame needs the latest base frame
  }

  var api = { split: split, parse: parse, Reassembler: Reassembler, check: check, HEADER: HEADER, MAX_CHUNK: MAX_CHUNK };
  root.VSWire = api;
  if (root.VS) root.VS.wire = api;
})(typeof window !== "undefined" ? window : globalThis);
