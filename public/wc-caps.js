/* WebCodecs capability detection and codec choice for the one-encode mode.
 * Classic script (ES2017); attaches to globalThis.VSCaps (and VS.caps when common.js is loaded).
 *
 * Encoding (teacher's PC) and decoding (TV) are separate capabilities on separate devices, so each
 * side reports what it can do and the sharer picks a codec both support. Viewers without a match
 * stay on classic WebRTC.
 */
(function (root) {
  "use strict";

  // Codec families, cheapest to decode on a TV first. Encoder strings: constrained baseline first,
  // because every H.264 decoder handles it; levels high enough for 1080p60 / 1440p.
  var FAMILIES = [
    { id: "h264", label: "H264", enc: ["avc1.42E033", "avc1.42E02A", "avc1.4D4033", "avc1.640033", "avc1.42E01F"], dec: ["avc1.42E033", "avc1.42E02A", "avc1.640033"] },
    { id: "vp9", label: "VP9", enc: ["vp09.00.41.08", "vp09.00.10.08"], dec: ["vp09.00.41.08", "vp09.00.10.08"] },
    { id: "vp8", label: "VP8", enc: ["vp8"], dec: ["vp8"] },
    { id: "av1", label: "AV1", enc: ["av01.0.08M.08", "av01.0.04M.08"], dec: ["av01.0.08M.08", "av01.0.04M.08"] },
  ];

  function withTimeout(p, ms) {
    return new Promise(function (resolve) {
      var done = false;
      var t = setTimeout(function () { if (!done) { done = true; resolve(null); } }, ms);
      p.then(function (v) { if (!done) { done = true; clearTimeout(t); resolve(v); } }, function () {
        if (!done) { done = true; clearTimeout(t); resolve(null); }
      });
    });
  }

  function encSupported(codec, hw, w, h, fps, svc) {
    var cfg = { codec: codec, width: w, height: h, framerate: fps, bitrate: 6000000, latencyMode: "realtime", hardwareAcceleration: hw ? "prefer-hardware" : "prefer-software" };
    if (codec.indexOf("avc1") === 0) cfg.avc = { format: "annexb" };
    if (svc) cfg.scalabilityMode = "L1T2";
    return withTimeout(root.VideoEncoder.isConfigSupported(cfg), 3000).then(function (r) { return !!(r && r.supported); });
  }

  function decSupported(codec, hw, w, h) {
    var cfg = { codec: codec, codedWidth: w, codedHeight: h, optimizeForLatency: true, hardwareAcceleration: hw ? "prefer-hardware" : "prefer-software" };
    return withTimeout(root.VideoDecoder.isConfigSupported(cfg), 3000).then(function (r) { return !!(r && r.supported); });
  }

  /** What this device can encode. {webcodecs, processor, families: {id: {hw, sw, codec, svc}}} */
  async function detectEncode(w, h, fps) {
    var out = { webcodecs: typeof root.VideoEncoder === "function", processor: typeof root.MediaStreamTrackProcessor === "function", families: {} };
    if (!out.webcodecs) return out;
    for (var i = 0; i < FAMILIES.length; i++) {
      var f = FAMILIES[i], best = null;
      for (var j = 0; j < f.enc.length && !best; j++) {
        var c = f.enc[j];
        var hw = await encSupported(c, true, w, h, fps, false);
        var sw = hw ? true : await encSupported(c, false, w, h, fps, false);
        if (hw || sw) best = { hw: hw, sw: sw, codec: c, svc: await encSupported(c, hw, w, h, fps, true) };
      }
      if (best) out.families[f.id] = best;
    }
    return out;
  }

  /** What this device can decode. {webcodecs, generator, families: {id: {hw, sw}}} */
  async function detectDecode(w, h) {
    var out = {
      webcodecs: typeof root.VideoDecoder === "function",
      generator: typeof root.MediaStreamTrackGenerator === "function",
      families: {},
    };
    if (!out.webcodecs) return out;
    for (var i = 0; i < FAMILIES.length; i++) {
      var f = FAMILIES[i], hw = false, sw = false;
      for (var j = 0; j < f.dec.length && !(hw && sw); j++) {
        if (!hw) hw = await decSupported(f.dec[j], true, w, h);
        if (!sw) sw = await decSupported(f.dec[j], false, w, h);
      }
      if (hw || sw) out.families[f.id] = { hw: hw, sw: sw };
    }
    return out;
  }

  /**
   * Picks the codec for one viewer: hardware on both sides first, then hardware encode with
   * software decode, then the rest; within a tier the FAMILIES order. null = use classic WebRTC.
   */
  function choose(enc, dec) {
    if (!enc || !dec || !enc.webcodecs || !enc.processor || !dec.webcodecs) return null;
    var best = null, bestScore = -1;
    for (var i = 0; i < FAMILIES.length; i++) {
      var id = FAMILIES[i].id, e = enc.families && enc.families[id], d = dec.families && dec.families[id];
      if (!e || !d) continue;
      var score = (e.hw ? 2 : 0) + (d.hw ? 1 : 0);
      score = score * 10 + (FAMILIES.length - i); // tier first, then family order
      if (score > bestScore) {
        bestScore = score;
        best = { family: id, label: FAMILIES[i].label, codec: e.codec, encHw: !!e.hw, decHw: !!d.hw, svc: !!e.svc };
      }
    }
    return best;
  }

  var api = { FAMILIES: FAMILIES, detectEncode: detectEncode, detectDecode: detectDecode, choose: choose };
  root.VSCaps = api;
  if (root.VS) root.VS.caps = api;
})(typeof window !== "undefined" ? window : globalThis);
