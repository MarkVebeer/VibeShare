/* One-encode mode, viewer side: reassembles the shared encoded frames from the "media" data
 * channel, decodes them with WebCodecs and renders them into a MediaStream, so the existing
 * double-buffered <video> elements, fullscreen and waiting screen keep working unchanged.
 * Classic script (ES2017), only used when VideoDecoder exists; attaches to VS.WcReceiver.
 *
 * Latency: frames are shown as soon as they are decoded (no jitter buffer). If the decoder backs
 * up, it is reset and a fresh keyframe is requested, which jumps straight back to live.
 * If this device can't decode the stream, onFallback() asks the sharer for classic WebRTC.
 */
(function (root) {
  "use strict";
  var W = root.VSWire;
  var wall = function () { return performance.timeOrigin + performance.now(); };

  function WcReceiver(opts) {
    this.opts = opts; // { send(obj), onStream(stream), onFallback(reason) }
    this.reasm = new W.Reassembler();
    this.stream = new MediaStream();
    this.streamShown = false;
    this.decoder = null;
    this.config = null; // last {t:"config", codec, width, height, cfg}
    this.state = null; // {cfg, baseSeq} of the last frame handed to the decoder
    this.offset = 0; // sharer clock - our clock (ms)
    this.bestRtt = Infinity;
    this.lastKeyReq = 0;
    this.lastOutput = performance.now();
    this.errors = [];
    this.closed = false;
    this.fellBack = false;
    this.lagEma = 0;
    this.s = { frames: 0, bytes: 0, dropped: 0, lagSum: 0, lagN: 0, decSum: 0, decN: 0, at: performance.now() };
    this.decodeStart = {};
  }

  WcReceiver.prototype.attach = function (dc) {
    var self = this;
    this.dc = dc;
    dc.binaryType = "arraybuffer";
    dc.onmessage = function (e) {
      if (self.closed) return;
      if (typeof e.data === "string") {
        var m;
        try { m = JSON.parse(e.data); } catch (err) { return; }
        self.onText(m);
      } else {
        self.onBinary(e.data);
      }
    };
    var ping = function () { self.send({ t: "ping", a: wall() }); };
    dc.onopen = function () { ping(); setTimeout(ping, 300); setTimeout(ping, 800); };
    this.pingTimer = setInterval(ping, 2000);
    this.watchTimer = setInterval(function () { self.watchdog(); }, 1000);
  };

  WcReceiver.prototype.send = function (obj) {
    try { if (this.dc && this.dc.readyState === "open") this.dc.send(JSON.stringify(obj)); } catch (e) {}
  };

  WcReceiver.prototype.onText = function (m) {
    if (m.t === "config") return this.applyConfig(m);
    if (m.t === "pong") {
      // NTP-style clock offset; trust the samples with the lowest round trip
      var rtt = wall() - m.a;
      if (rtt <= this.bestRtt * 1.5) {
        this.offset = m.b - (m.a + rtt / 2);
        this.bestRtt = Math.min(this.bestRtt, rtt);
      }
      this.bestRtt *= 1.05; // let it adapt if the network changes
    }
  };

  WcReceiver.prototype.ensureOutput = function () {
    if (this.writer || this.canvas) return;
    var track;
    if (typeof root.MediaStreamTrackGenerator === "function") {
      var gen = new root.MediaStreamTrackGenerator({ kind: "video" });
      this.writer = gen.writable.getWriter();
      this.genTrack = track = gen;
    } else {
      // no breakout box: draw into a canvas and capture it
      this.canvas = document.createElement("canvas");
      this.ctx = this.canvas.getContext("2d");
      track = this.canvas.captureStream().getVideoTracks()[0];
      this.genTrack = track;
    }
    this.stream.addTrack(track);
  };

  WcReceiver.prototype.applyConfig = function (m) {
    var self = this;
    var prev = this.config;
    this.config = m;
    this.state = null; // a new configuration starts with a keyframe
    if (this.decoder && this.decoder.state !== "closed" && prev && prev.codec === m.codec && prev.width === m.width && prev.height === m.height) return;
    this.closeDecoder();
    var cfg = { codec: m.codec, codedWidth: m.width, codedHeight: m.height, optimizeForLatency: true };
    root.VideoDecoder.isConfigSupported(cfg).then(function (r) {
      if (self.closed || self.config !== m) return;
      if (!r || !r.supported) return self.fallback("decoder does not support " + m.codec);
      try {
        self.decoder = new root.VideoDecoder({
          output: function (frame) { self.onFrame(frame); },
          error: function (e) { self.onDecodeError(e); },
        });
        self.decoder.configure(cfg);
        self.ensureOutput();
        self.requestKey(true);
      } catch (e) {
        self.fallback("configure failed: " + (e && e.message));
      }
    }, function (e) { self.fallback("isConfigSupported failed: " + (e && e.message)); });
  };

  WcReceiver.prototype.onBinary = function (buf) {
    var f = this.reasm.push(buf);
    if (!f) return;
    this.s.bytes += f.data.byteLength;
    var d = this.decoder;
    if (!d || d.state !== "configured" || !this.config || f.cfg !== this.config.cfg) return;
    var verdict = W.check(this.state, f);
    if (verdict === "skip") return;
    if (verdict === "gap") {
      this.state = null;
      this.s.dropped++;
      this.requestKey();
      return;
    }
    // Catch-up: the decoder is falling behind -> drop what's queued and restart from a keyframe.
    if (!f.key && d.decodeQueueSize > 3) {
      this.resetDecoder();
      this.s.dropped++;
      return;
    }
    var ts = Math.round(f.ts * 1000);
    this.decodeStart[ts] = performance.now();
    try {
      d.decode(new root.EncodedVideoChunk({ type: f.key ? "key" : "delta", timestamp: ts, duration: f.dur || undefined, data: f.data }));
      this.state = { cfg: f.cfg, baseSeq: f.baseSeq };
    } catch (e) {
      this.onDecodeError(e);
    }
  };

  WcReceiver.prototype.onFrame = function (frame) {
    var now = performance.now();
    this.lastOutput = now;
    var started = this.decodeStart[frame.timestamp];
    if (started !== undefined) {
      this.s.decSum += now - started;
      this.s.decN++;
      delete this.decodeStart[frame.timestamp];
    }
    var lag = wall() + this.offset - frame.timestamp / 1000; // capture (sharer clock) -> on screen
    if (this.bestRtt < Infinity && lag > -50 && lag < 60000) {
      this.s.lagSum += Math.max(0, lag);
      this.s.lagN++;
    }
    this.s.frames++;
    if (this.writer) {
      if (this.writer.desiredSize !== null && this.writer.desiredSize <= 0) {
        frame.close(); // the renderer is behind: show the next one instead
        this.s.dropped++;
      } else {
        this.writer.write(frame).catch(function () {});
      }
    } else if (this.ctx) {
      if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
        this.canvas.width = frame.displayWidth;
        this.canvas.height = frame.displayHeight;
      }
      this.ctx.drawImage(frame, 0, 0);
      frame.close();
    } else {
      frame.close();
    }
    if (!this.streamShown) {
      this.streamShown = true;
      this.opts.onStream(this.stream);
    }
    if (Object.keys(this.decodeStart).length > 120) this.decodeStart = {};
  };

  WcReceiver.prototype.addAudio = function (track) {
    if (this.stream.getTrackById(track.id)) return;
    this.stream.addTrack(track);
  };

  WcReceiver.prototype.requestKey = function (force) {
    var now = performance.now();
    if (!force && now - this.lastKeyReq < 500) return;
    this.lastKeyReq = now;
    this.send({ t: "key" });
  };

  WcReceiver.prototype.resetDecoder = function () {
    try {
      this.decoder.reset();
      this.decoder.configure({ codec: this.config.codec, codedWidth: this.config.width, codedHeight: this.config.height, optimizeForLatency: true });
    } catch (e) {
      return this.onDecodeError(e);
    }
    this.state = null;
    this.decodeStart = {};
    this.requestKey(true);
  };

  WcReceiver.prototype.onDecodeError = function (e) {
    var now = performance.now();
    this.errors = this.errors.filter(function (t) { return now - t < 10000; });
    this.errors.push(now);
    console.warn("decode error", e);
    // A few errors can be a broken frame; repeated ones mean this device can't decode the stream.
    if (this.errors.length >= 3) return this.fallback("repeated decode errors: " + (e && e.message));
    var self = this;
    setTimeout(function () {
      if (self.closed || !self.config) return;
      self.closeDecoder();
      self.applyConfig(Object.assign({}, self.config));
    }, 100);
  };

  WcReceiver.prototype.fallback = function (reason) {
    if (this.fellBack) return;
    this.fellBack = true;
    console.warn("one-encode mode unavailable, falling back to WebRTC:", reason);
    this.send({ t: "fallback", reason: String(reason).slice(0, 200) });
    this.opts.onFallback(reason);
  };

  WcReceiver.prototype.watchdog = function () {
    // frames should keep coming (at least the 4-second keyframes); if not, ask for one
    if (this.decoder && this.decoder.state === "configured" && performance.now() - this.lastOutput > 3000) {
      this.lastOutput = performance.now();
      this.state = null;
      this.requestKey(true);
    }
  };

  /** Feedback in the same shape as the WebRTC path's, once a second. */
  WcReceiver.prototype.stats = function () {
    var now = performance.now(), dt = (now - this.s.at) / 1000 || 1, s = this.s;
    var lag = s.lagN ? Math.round(s.lagSum / s.lagN) : null;
    if (lag != null) this.lagEma = this.lagEma ? this.lagEma * 0.6 + lag * 0.4 : lag;
    var out = {
      mode: "webcodecs",
      fps: Math.round(s.frames / dt),
      dropped: s.dropped,
      freezes: 0,
      jb: 0,
      dec: s.decN ? Math.round(s.decSum / s.decN) : 0,
      lag: lag,
      kbps: Math.round((s.bytes * 8) / dt / 1000),
      w: this.config ? this.config.width : 0,
      h: this.config ? this.config.height : 0,
      codec: this.config ? this.config.codec : "",
      behind: this.lagEma > 150,
    };
    this.s = { frames: 0, bytes: 0, dropped: 0, lagSum: 0, lagN: 0, decSum: 0, decN: 0, at: now };
    return out;
  };

  WcReceiver.prototype.closeDecoder = function () {
    try { if (this.decoder && this.decoder.state !== "closed") this.decoder.close(); } catch (e) {}
    this.decoder = null;
  };

  WcReceiver.prototype.close = function () {
    this.closed = true;
    clearInterval(this.pingTimer);
    clearInterval(this.watchTimer);
    this.closeDecoder();
    try { if (this.writer) this.writer.close(); } catch (e) {}
    try { if (this.genTrack) this.genTrack.stop(); } catch (e) {}
  };

  root.VSWcReceiver = WcReceiver;
  if (root.VS) root.VS.WcReceiver = WcReceiver;
})(typeof window !== "undefined" ? window : globalThis);
