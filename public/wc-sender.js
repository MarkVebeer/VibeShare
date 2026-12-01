// One-encode mode, sharer side: a single WebCodecs VideoEncoder per codec, whose encoded frames are
// sent byte for byte to every viewer over that viewer's "media" data channel.
// Per-viewer network adaptation is frame dropping (backpressure), not a per-viewer encode.

const W = window.VSWire;
const wall = () => performance.timeOrigin + performance.now();

export class WcEncoder {
  /** choice: {family, codec, encHw, svc, label} from VSCaps.choose() */
  constructor(track, choice, { onError = () => {} } = {}) {
    this.choice = choice;
    this.onError = onError;
    this.viewers = new Set(); // objects with .media (RTCDataChannel) and per-viewer send state
    this.cfgId = 0;
    this.seq = 0;
    this.baseSeq = 0;
    this.target = { bitrate: 4e6, fps: 30, hint: "motion" };
    this.forceKey = true;
    this.lastKey = 0;
    this.lastKeyRequest = 0;
    this.capture = new Map(); // frame timestamp (µs) -> wall-clock capture time (ms)
    this.stats = { frames: 0, bytes: 0, fps: 0, kbps: 0, dropped: 0, lastSample: performance.now() };
    this.closed = false;
    this.failed = false;
    this.setTrack(track);
  }

  get label() {
    return `${this.choice.label}${this.choice.encHw ? " hw" : ""}`;
  }

  setTrack(track) {
    this.stopReading();
    this.track = track.clone();
    this.reader = new MediaStreamTrackProcessor({ track: this.track }).readable.getReader();
    this.forceKey = true;
    this.readLoop(this.reader);
  }

  /** Bitrate / frame rate / content hint from the content-aware controller. */
  setTarget({ bitrate, fps, hint }) {
    const t = this.target;
    const changed = Math.abs(bitrate - t.bitrate) / t.bitrate > 0.1 || fps !== t.fps || hint !== t.hint;
    this.target = { bitrate, fps, hint };
    if (changed && this.encoder && this.encoder.state === "configured") this.configure(this.width, this.height);
  }

  add(viewer) {
    viewer.wc = { needKey: true, dropped: 0, sentFrames: 0, throttleUntil: 0 };
    this.viewers.add(viewer);
    if (this.config) this.sendConfig(viewer);
    this.requestKey(true);
  }

  remove(viewer) {
    this.viewers.delete(viewer);
  }

  /** A keyframe soon. Throttled to one per second unless forced (a viewer just joined). */
  requestKey(force = false) {
    const now = performance.now();
    if (!force && now - this.lastKeyRequest < 1000) return;
    this.lastKeyRequest = now;
    this.forceKey = true;
  }

  async readLoop(reader) {
    for (;;) {
      let r;
      try {
        r = await reader.read();
      } catch {
        return;
      }
      if (r.done || reader !== this.reader) {
        r.value?.close();
        return;
      }
      this.encodeFrame(r.value);
    }
  }

  encodeFrame(frame) {
    try {
      const now = performance.now();
      // Frame pacing with credits: on average at most target fps, but a jittery source (frames a
      // little early, then a little late) doesn't lose frames like a fixed minimum gap would.
      const interval = 1000 / Math.max(1, this.target.fps);
      this.credit = Math.min(2, (this.credit ?? 1) + (now - (this.lastFrameAt ?? now)) / interval);
      this.lastFrameAt = now;
      if (this.closed || this.failed || this.viewers.size === 0) return;
      if (this.credit < 1) return; // the source is faster than the target fps
      this.credit -= 1;
      const w = frame.displayWidth & ~1, h = frame.displayHeight & ~1;
      if (!this.encoder || this.encoder.state === "closed" || w !== this.width || h !== this.height) this.configure(w, h);
      if (this.encoder.encodeQueueSize > 2) {
        this.stats.dropped++;
        return;
      }
      const key = this.forceKey || now - this.lastKey > 4000; // a safety-net keyframe every 4 s
      if (key) {
        this.forceKey = false;
        this.lastKey = now;
      }
      this.capture.set(frame.timestamp, wall());
      if (this.capture.size > 120) this.capture.delete(this.capture.keys().next().value);
      this.encoder.encode(frame, { keyFrame: key });
    } catch (e) {
      this.fail(e);
    } finally {
      frame.close();
    }
  }

  configure(width, height) {
    this.width = width;
    this.height = height;
    const c = this.choice, t = this.target;
    if (!this.encoder || this.encoder.state === "closed") {
      this.encoder = new VideoEncoder({ output: (chunk, meta) => this.onChunk(chunk, meta), error: (e) => this.fail(e) });
    }
    const cfg = {
      codec: c.codec,
      width,
      height,
      bitrate: Math.round(t.bitrate),
      framerate: t.fps,
      latencyMode: "realtime",
      bitrateMode: "variable",
      hardwareAcceleration: c.encHw ? "prefer-hardware" : "no-preference",
    };
    if (c.family === "h264") cfg.avc = { format: "annexb" };
    if (c.svc) cfg.scalabilityMode = "L1T2";
    if (t.hint) cfg.contentHint = t.hint === "motion" ? "motion" : "detail";
    try {
      this.encoder.configure(cfg);
    } catch (e) {
      delete cfg.contentHint; // older Chromium doesn't know contentHint
      this.encoder.configure(cfg);
    }
    this.cfgId = (this.cfgId + 1) & 0xffff;
    this.config = { t: "config", codec: c.codec, width, height, cfg: this.cfgId, label: this.label };
    for (const v of this.viewers) {
      this.sendConfig(v);
      v.wc.needKey = true;
    }
    this.forceKey = true;
  }

  sendConfig(v) {
    try {
      if (v.media?.readyState === "open") v.media.send(JSON.stringify(this.config));
    } catch {}
  }

  onChunk(chunk, meta) {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    const key = chunk.type === "key";
    const layer = key ? 0 : meta?.svc?.temporalLayerId ?? 0;
    if (layer === 0) this.baseSeq = (this.baseSeq + 1) >>> 0;
    this.seq = (this.seq + 1) >>> 0;
    const ts = this.capture.get(chunk.timestamp) ?? wall();
    const msgs = W.split(data, { seq: this.seq, baseSeq: this.baseSeq, key, layer, ts, dur: chunk.duration || 0, cfg: this.cfgId });
    this.stats.frames++;
    this.stats.bytes += data.byteLength;
    for (const v of this.viewers) this.sendFrame(v, msgs, key, layer, data.byteLength);
  }

  /** Backpressure: a viewer whose channel is backed up skips frames instead of slowing the others. */
  sendFrame(v, msgs, key, layer, size) {
    const dc = v.media, s = v.wc;
    if (!dc || dc.readyState !== "open") return;
    if (s.needKey && !key) return; // its reference chain is broken until the next keyframe
    const limit = Math.max(64 * 1024, (this.target.bitrate / 8) * 0.15); // ~150 ms of video
    const congested = dc.bufferedAmount > (key ? limit * 4 : limit) || performance.now() < s.throttleUntil;
    if (congested) {
      s.dropped++;
      if (layer === 0) {
        s.needKey = true; // dropping a base frame breaks the chain: wait for a keyframe
        this.requestKey();
      }
      return;
    }
    try {
      for (const m of msgs) dc.send(m);
      if (key) s.needKey = false;
      s.sentFrames++;
    } catch {
      s.needKey = true;
      this.requestKey();
    }
  }

  /** Once a second: encoded fps and bitrate. */
  sample() {
    const now = performance.now(), dt = (now - this.stats.lastSample) / 1000;
    if (dt <= 0) return this.stats;
    this.stats.fps = Math.round(this.stats.frames / dt);
    this.stats.kbps = Math.round((this.stats.bytes * 8) / dt / 1000);
    this.stats.frames = 0;
    this.stats.bytes = 0;
    this.stats.lastSample = now;
    return this.stats;
  }

  fail(e) {
    if (this.failed) return;
    this.failed = true;
    console.warn("WebCodecs encoder failed", e);
    this.onError(e);
  }

  stopReading() {
    const r = this.reader;
    this.reader = null;
    r?.cancel().catch(() => {});
    this.track?.stop();
  }

  close() {
    this.closed = true;
    this.stopReading();
    try {
      if (this.encoder && this.encoder.state !== "closed") this.encoder.close();
    } catch {}
    this.viewers.clear();
  }
}
