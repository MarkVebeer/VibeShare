// Share page: screen capture -> one direct P2P RTCPeerConnection per viewer (star topology).
// Video goes either as one shared WebCodecs encode sent over each viewer's data channel
// ("webcodecs" mode), or as a classic WebRTC video track with its own encode ("webrtc" mode).
import { PROFILES, autoMaxBitrate, MotionDetector, LinkRate } from "./abr.js";
import { WcEncoder } from "./wc-sender.js";

const VS = window.VS;
const t = VS.t;
const $ = (s) => document.querySelector(s);

const myId = VS.makeId();
const cfg = await VS.getConfig();

let stream = null;
let videoTrack = null;
let audioTrack = null;
let active = false;
let needClaim = false;
let motion = null;
const links = new Map(); // viewerId -> Link
const debug = /[?&]debug/.test(location.search);
const wall = () => performance.timeOrigin + performance.now();

// ---------- settings ----------
const DEFAULTS = { res: "native", fps: "native", maxBitrate: "auto", budget: "0", content: "auto", codec: "auto", transport: "auto", audio: false };
const settings = { ...DEFAULTS, ...safeJson(localStorage.getItem("vs.settings")) };
function safeJson(s) {
  try { return JSON.parse(s) || {}; } catch { return {}; }
}
const saveSettings = () => localStorage.setItem("vs.settings", JSON.stringify(settings));

// The monitor's native settings (resolution in physical pixels + refresh rate)
const dpr = window.devicePixelRatio || 1;
const nativeW = Math.round(screen.width * dpr);
const nativeH = Math.round(screen.height * dpr);
let nativeHz = 60;

function measureHz() {
  return new Promise((resolve) => {
    let n = 0, t0;
    const timeout = setTimeout(() => resolve(60), 2000);
    const f = (t) => {
      if (t0 === undefined) t0 = t;
      n++;
      if (t - t0 < 1000) requestAnimationFrame(f);
      else {
        clearTimeout(timeout);
        const hz = (n * 1000) / (t - t0);
        const steps = [24, 30, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 240];
        resolve(steps.reduce((a, b) => (Math.abs(b - hz) < Math.abs(a - hz) ? b : a)));
      }
    };
    requestAnimationFrame(f);
  });
}

const targetFps = () => (settings.fps === "native" ? nativeHz : Number(settings.fps));
function targetDims() {
  if (settings.res === "native") return [nativeW, nativeH];
  const h = Number(settings.res);
  return [Math.round((h * nativeW) / nativeH / 2) * 2, h];
}
function actualDims() {
  const s = videoTrack?.getSettings?.() || {};
  return s.width && s.height ? [s.width, s.height] : targetDims();
}
function capBitrate() {
  if (settings.maxBitrate !== "auto") return Number(settings.maxBitrate) * 1e6;
  const [w, h] = actualDims();
  return autoMaxBitrate(w, h, targetFps());
}
function currentProfile() {
  if (settings.content === "text") return PROFILES.text;
  if (settings.content === "video") return PROFILES.video;
  return PROFILES[motion?.level || "medium"];
}
function videoConstraints() {
  const fps = targetFps();
  const c = { frameRate: { ideal: fps, max: fps } };
  if (settings.res !== "native") {
    const [w, h] = targetDims();
    c.width = { max: w };
    c.height = { max: h };
  }
  return c;
}

// ---------- one-encode mode (WebCodecs) ----------
const Caps = window.VSCaps;
let encCaps = null; // what this PC can encode, detected when sharing starts
let wcBroken = false; // an encoder failed this session -> classic WebRTC for everyone
const encoders = new Map(); // codec string -> WcEncoder (viewers on the same codec share one)

async function detectEncoderCaps() {
  const [w, h] = actualDims();
  try {
    encCaps = await Caps.detectEncode(w, h, targetFps());
  } catch {
    encCaps = null;
  }
}

/** The shared-encode codec for this viewer, or null for classic WebRTC. */
function chooseFor(link) {
  if (settings.transport !== "auto" || wcBroken || link.forceRtc || !encCaps || !videoTrack) return null;
  return Caps.choose(encCaps, link.caps);
}

function encoderFor(choice) {
  let e = encoders.get(choice.codec);
  if (!e) {
    e = new WcEncoder(videoTrack, choice, { onError: () => onEncoderError(choice.codec) });
    encoders.set(choice.codec, e);
  }
  return e;
}

function releaseEncoder(link) {
  for (const [codec, e] of encoders) {
    e.remove(link);
    if (e.viewers.size === 0) {
      e.close(); // frees the hardware encoder session
      encoders.delete(codec);
    }
  }
}

function onEncoderError(codec) {
  wcBroken = true;
  const e = encoders.get(codec);
  encoders.delete(codec);
  e?.close();
  for (const l of links.values()) if (l.mode === "webcodecs") l.rebuild();
}

function closeEncoders() {
  for (const e of encoders.values()) e.close();
  encoders.clear();
}

// ---------- signaling ----------
const sig = new VS.Signal({
  id: myId,
  role: "sharer",
  getHello: () => {
    const h = { active, claim: active && needClaim };
    needClaim = false;
    return h;
  },
  onState: (up) => {
    $("#ws").textContent = up ? t("ws.ok") : t("ws.reconnecting");
    $("#ws").className = "chip " + (up ? "ok" : "warn");
  },
  onMessage: (m) => {
    switch (m.t) {
      case "viewers":
        if (active) reconcile(m.list);
        break;
      case "viewer-joined": {
        if (!active) break;
        const l = links.get(m.id);
        if (!l) links.set(m.id, new Link(m.id, m.ip, m.caps));
        else {
          l.orphanSince = 0;
          if (m.caps) l.caps = m.caps;
          if (l.pc.connectionState !== "connected") l.rebuild();
        }
        break;
      }
      case "viewer-left":
        links.get(m.id)?.close();
        links.delete(m.id);
        break;
      case "request-offer": {
        if (!active) break;
        const l = links.get(m.from);
        if (l) l.rebuild({ catchup: !!m.catchup });
        else links.set(m.from, new Link(m.from, m.ip, m.caps));
        break;
      }
      case "signal":
        links.get(m.from)?.onSignal(m.data, m.ip);
        break;
      case "replaced":
        stop(false);
        setStatus(t("status.replaced"), "warn");
        break;
    }
  },
});

/**
 * Reconciles against the server's viewer list. Viewers missing from the list are not dropped at once:
 * after a server restart viewers reconnect gradually while their P2P links stay alive.
 * An "orphan" link is closed only once its P2P connection is dead too (see Link.tick).
 */
function reconcile(list) {
  const ids = new Set(list.map((v) => v.id));
  for (const v of list) {
    const l = links.get(v.id);
    if (!l) links.set(v.id, new Link(v.id, v.ip, v.caps));
    else {
      l.orphanSince = 0;
      if (v.caps) l.caps = v.caps;
    }
  }
  for (const [id, l] of links) if (!ids.has(id) && !l.orphanSince) l.orphanSince = performance.now();
}

// ---------- one P2P connection per viewer ----------
let genCounter = 0;

class Link {
  constructor(id, ip, caps) {
    this.id = id;
    this.ip = ip;
    this.caps = caps || null; // the viewer's decoder capabilities
    this.forceRtc = false; // set when the viewer couldn't decode the shared stream
    this.rate = new LinkRate();
    this.lastRebuild = 0;
    this.build();
  }

  build() {
    this.gen = `${myId}-${++genCounter}`;
    this.built = performance.now();
    this.pending = [];
    this.haveAnswer = false;
    this.applied = {};
    this.fb = null;
    const pc = (this.pc = new RTCPeerConnection({
      iceServers: cfg.iceServers,
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
      iceCandidatePoolSize: 2,
    }));
    // Negotiated data channel: heartbeat + viewer feedback, P2P, no retransmits
    this.dc = pc.createDataChannel("ctl", { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 });
    this.dc.onmessage = (e) => {
      try {
        const m = JSON.parse(e.data);
        if (m.fb) this.fb = m.fb;
      } catch {}
    };

    const choice = (this.choice = chooseFor(this));
    this.mode = choice ? "webcodecs" : "webrtc";
    this.vt = null;
    this.media = null;
    if (choice) {
      // One shared encode: no video track here (that would start a per-viewer encoder), just a
      // reliable, ordered data channel that carries the encoded frames.
      const media = (this.media = pc.createDataChannel("media", { negotiated: true, id: 1, ordered: true }));
      media.binaryType = "arraybuffer";
      media.onopen = () => { if (this.media === media) encoderFor(choice).add(this); };
      media.onclose = () => { if (this.media === media) releaseEncoder(this); };
      media.onmessage = (e) => { if (this.media === media) this.onMedia(e.data); };
    } else {
      const prof = currentProfile();
      this.vt = pc.addTransceiver(videoTrack, {
        direction: "sendonly",
        streams: [stream],
        sendEncodings: [{
          maxBitrate: Math.round(capBitrate() * prof.frac),
          maxFramerate: Math.min(targetFps(), prof.fpsCap),
          priority: "high",
          networkPriority: "high",
        }],
      });
      applyCodecPrefs(this.vt);
    }
    if (audioTrack) {
      this.at = pc.addTransceiver(audioTrack, {
        direction: "sendonly",
        streams: [stream],
        sendEncodings: [{ maxBitrate: 128000, priority: "high", networkPriority: "high" }],
      });
    }

    pc.onicecandidate = (e) => {
      if (e.candidate) sig.send({ t: "signal", to: this.id, data: { gen: this.gen, cand: e.candidate.toJSON() } });
    };
    pc.onconnectionstatechange = () => this.onState();
    this.negotiate(false);
  }

  async negotiate(iceRestart) {
    const pc = this.pc;
    try {
      const offer = await pc.createOffer({ iceRestart });
      if (pc !== this.pc) return;
      await pc.setLocalDescription(offer);
      this.haveAnswer = false;
      sig.send({ t: "signal", to: this.id, data: { gen: this.gen, mode: this.mode, sdp: { type: "offer", sdp: pc.localDescription.sdp } } });
    } catch (e) {
      console.warn("offer error", e);
    }
  }

  async onSignal(data, ip) {
    if (!data || data.gen !== this.gen) return; // message for an older generation
    if (ip) this.ip = ip;
    const pc = this.pc;
    if (data.sdp?.type === "answer") {
      if (pc.signalingState !== "have-local-offer") return;
      const startKbps = Math.round(Math.min(capBitrate() * 0.6, 8e6) / 1000);
      try {
        await pc.setRemoteDescription({ type: "answer", sdp: mungeAnswer(data.sdp.sdp, startKbps) });
      } catch (e) {
        console.warn("munged answer rejected, retrying with the original", e);
        await pc.setRemoteDescription({ type: "answer", sdp: data.sdp.sdp });
      }
      this.haveAnswer = true;
      for (const c of this.pending.splice(0)) await VS.addRemoteCandidate(pc, c, this.ip);
      this.applied = {};
      this.apply();
    } else if (data.cand) {
      if (!this.haveAnswer) this.pending.push(data.cand);
      else await VS.addRemoteCandidate(pc, data.cand, this.ip);
    }
  }

  /** Text messages on the media channel: clock sync, keyframe requests, decoder fallback. */
  onMedia(data) {
    if (typeof data !== "string") return;
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m.t === "ping") {
      try { this.media.send(JSON.stringify({ t: "pong", a: m.a, b: wall() })); } catch {}
    } else if (m.t === "key") {
      for (const e of encoders.values()) if (e.viewers.has(this)) e.requestKey();
    } else if (m.t === "fallback") {
      console.warn(`viewer ${this.id} can't decode the shared stream (${m.reason || "?"}); using classic WebRTC for it`);
      this.forceRtc = true;
      this.rebuild();
    }
  }

  onState() {
    const s = this.pc.connectionState;
    clearTimeout(this.discTimer);
    if (s === "disconnected") {
      // a quick ICE restart first; a full rebuild only if that doesn't help
      this.discTimer = setTimeout(() => {
        if (this.pc.connectionState === "disconnected") this.negotiate(true);
      }, 1500);
    } else if (s === "failed") {
      this.rebuild();
    }
  }

  /**
   * A fresh connection. On a catch-up request the viewer swaps to the new stream only once it plays,
   * so the old connection keeps sending for a few more seconds (make before break).
   */
  rebuild({ catchup = false } = {}) {
    const now = performance.now();
    if (now - this.lastRebuild < 2000) {
      clearTimeout(this.rebuildTimer);
      this.rebuildTimer = setTimeout(() => this.rebuild({ catchup }), 2000 - (now - this.lastRebuild));
      return;
    }
    this.lastRebuild = now;
    if (catchup && this.mode === "webcodecs") {
      this.closePc(); // the shared stream catches up by itself (keyframe), no parallel connection needed
    } else if (catchup) {
      const old = this.pc;
      clearTimeout(this.discTimer);
      old.onconnectionstatechange = null;
      setTimeout(() => { try { old.close(); } catch {} }, 8000);
      this.catchups = (this.catchups || 0) + 1;
    } else {
      this.closePc();
    }
    this.build();
  }

  closePc() {
    clearTimeout(this.discTimer);
    releaseEncoder(this);
    this.media = null;
    try { this.pc.close(); } catch {}
  }

  close() {
    clearTimeout(this.rebuildTimer);
    this.closePc();
    this.closed = true;
  }

  /** Every second: stats -> AIMD -> encoder parameters */
  async tick() {
    const pc = this.pc;
    if (pc.connectionState !== "connected") {
      // orphan (unknown to the server) and the P2P link is dead -> the viewer is gone, close it
      if (this.orphanSince && performance.now() - this.orphanSince > 10000) {
        this.close();
        links.delete(this.id);
        return;
      }
      // not connected within 10 s -> try again
      if (performance.now() - this.built > 10000 && sig.ws?.readyState === 1) this.rebuild();
      return;
    }
    try {
      this.rate.update(await pc.getStats(), this.fb);
    } catch {}
    this.fb = null;
    await this.apply();
  }

  async apply() {
    if (!this.vt || !this.haveAnswer || this.setting) return;
    const prof = currentProfile();
    const budget = Number(settings.budget) > 0 ? (Number(settings.budget) * 1e6) / Math.max(1, links.size) : Infinity;
    const bitrate = Math.round(Math.max(300e3, Math.min(capBitrate() * prof.frac * this.rate.vcap, budget)));
    const fps = Math.min(targetFps(), prof.fpsCap, this.rate.fpsCap);
    const scale = this.rate.resScale;
    const pref = prof.pref;
    const a = this.applied;
    if (a.pref === pref && a.fps === fps && a.scale === scale && Math.abs(a.bitrate - bitrate) / bitrate < 0.05) return;

    this.setting = true;
    try {
      const ok = await setSenderParams(this.vt.sender, { bitrate, fps, scale, pref });
      if (ok) this.applied = { pref, fps, scale, bitrate };
    } finally {
      this.setting = false;
    }
  }
}

async function setSenderParams(sender, { bitrate, fps, scale, pref }) {
  for (const withPref of [true, false]) {
    try {
      const p = sender.getParameters();
      if (!p.encodings?.length) return false;
      const e = p.encodings[0];
      e.maxBitrate = bitrate;
      e.maxFramerate = fps;
      e.scaleResolutionDownBy = scale;
      e.priority = "high";
      e.networkPriority = "high";
      if (withPref) p.degradationPreference = pref;
      await sender.setParameters(p);
      return true;
    } catch (err) {
      if (!withPref) console.warn("setParameters error", err);
    }
  }
  return false;
}

/** H264 first (hardware encode/decode, TVs handle it well), preferring packetization-mode=1 + constrained baseline. */
function applyCodecPrefs(tr) {
  if (!tr.setCodecPreferences || !RTCRtpReceiver.getCapabilities) return;
  const caps = RTCRtpReceiver.getCapabilities("video")?.codecs || [];
  const sendable = new Set((RTCRtpSender.getCapabilities("video")?.codecs || []).map((c) => c.mimeType.toLowerCase()));
  const want = ("video/" + (settings.codec === "auto" ? "H264" : settings.codec)).toLowerCase();
  const score = (c) => {
    const mt = c.mimeType.toLowerCase();
    if (/rtx|red|ulpfec|flexfec/.test(mt)) return 100;
    if (mt === want && sendable.has(mt)) {
      let s = 0;
      const f = c.sdpFmtpLine || "";
      if (mt === "video/h264") {
        if (/packetization-mode=1/.test(f)) s -= 2;
        if (/profile-level-id=42e0/.test(f)) s -= 1;
      }
      return s;
    }
    return 10;
  };
  try {
    tr.setCodecPreferences([...caps].sort((a, b) => score(a) - score(b)));
  } catch (e) {
    console.warn("codec preference error", e);
  }
}

/** Answer SDP tuning: start at a high bitrate (no seconds-long ramp-up) and stereo Opus. */
function mungeAnswer(sdp, startKbps) {
  const lines = sdp.split("\r\n");
  const videoPts = new Set(), withFmtp = new Set();
  let opusPt = null, section = "";
  for (const l of lines) {
    if (l.startsWith("m=")) section = l.slice(2).split(" ")[0];
    const r = l.match(/^a=rtpmap:(\d+) ([\w-]+)\//);
    if (r && section === "video" && /^(VP8|VP9|H264|AV1|H265)$/i.test(r[2])) videoPts.add(r[1]);
    if (r && section === "audio" && /^opus$/i.test(r[2])) opusPt = r[1];
    const f = l.match(/^a=fmtp:(\d+) /);
    if (f) withFmtp.add(f[1]);
  }
  const out = [];
  section = "";
  for (const l of lines) {
    if (l.startsWith("m=")) section = l.slice(2).split(" ")[0];
    const f = l.match(/^a=fmtp:(\d+) /);
    if (f && section === "video" && videoPts.has(f[1]) && !l.includes("x-google-start-bitrate")) {
      out.push(`${l};x-google-start-bitrate=${startKbps}`);
      continue;
    }
    if (f && section === "audio" && f[1] === opusPt && !l.includes("stereo=1")) {
      out.push(`${l};stereo=1;sprop-stereo=1;maxaveragebitrate=128000`);
      continue;
    }
    out.push(l);
    const r = l.match(/^a=rtpmap:(\d+) /);
    if (r && section === "video" && videoPts.has(r[1]) && !withFmtp.has(r[1])) {
      out.push(`a=fmtp:${r[1]} x-google-start-bitrate=${startKbps}`);
    }
  }
  return out.join("\r\n");
}

// ---------- start / stop sharing ----------
async function start() {
  let s;
  try {
    s = await navigator.mediaDevices.getDisplayMedia({
      video: { ...videoConstraints(), cursor: "always" },
      audio: settings.audio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
      systemAudio: settings.audio ? "include" : "exclude",
      selfBrowserSurface: "exclude",
      surfaceSwitching: "include",
      monitorTypeSurfaces: "include",
    });
  } catch (e) {
    setStatus(t("status.aborted", { msg: e.message }), "warn");
    return;
  }

  const oldStream = stream;
  const hadAudio = !!audioTrack;
  stream = s;
  videoTrack = s.getVideoTracks()[0];
  audioTrack = s.getAudioTracks()[0] || null;
  videoTrack.contentHint = currentProfile().hint;
  videoTrack.addEventListener("ended", () => {
    if (videoTrack === s.getVideoTracks()[0]) {
      stop(true);
      setStatus(t("status.ended"), "");
    }
  });

  motion?.stop();
  motion = new MotionDetector(videoTrack);
  $("#preview").srcObject = s;

  if (active && hadAudio === !!audioTrack) {
    // switching the source live: no renegotiation, viewers don't even notice
    for (const l of links.values()) {
      l.vt?.sender.replaceTrack(videoTrack).catch(() => l.rebuild());
      if (audioTrack) l.at?.sender.replaceTrack(audioTrack).catch(() => l.rebuild());
    }
    for (const e of encoders.values()) e.setTrack(videoTrack);
  } else if (active) {
    for (const l of links.values()) l.rebuild();
  }
  oldStream?.getTracks().forEach((t) => t.stop());

  if (!active) {
    await detectEncoderCaps(); // before the connections are built: decides webcodecs vs webrtc
    active = true;
    // -> the server answers with the viewer list, and the connections are built from it.
    // If the socket is down right now, the next hello carries the claim.
    needClaim = !sig.send({ t: "claim" });
  }
  setStatus(t("status.running"), "ok");
  renderButtons();
}

function stop(sendRelease) {
  active = false;
  for (const l of links.values()) l.close();
  links.clear();
  closeEncoders();
  motion?.stop();
  motion = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = videoTrack = audioTrack = null;
  $("#preview").srcObject = null;
  if (sendRelease) sig.send({ t: "release" });
  renderButtons();
}

window.addEventListener("beforeunload", () => {
  if (active) sig.send({ t: "release" });
});

// ---------- periodic work (worker ticker, keeps running in the background) ----------
VS.ticker(500, () => {
  for (const l of links.values()) if (l.dc?.readyState === "open") try { l.dc.send('{"hb":1}'); } catch {}
});

VS.ticker(1000, async () => {
  if (!active) return renderStats();
  motion?.update();
  const prof = currentProfile();
  if (videoTrack && videoTrack.contentHint !== prof.hint) videoTrack.contentHint = prof.hint;
  await Promise.all([...links.values()].map((l) => l.tick()));
  const budget = Number(settings.budget) > 0 ? Number(settings.budget) * 1e6 : Infinity;
  for (const e of encoders.values()) {
    const bitrate = Math.round(Math.max(300e3, Math.min(capBitrate() * prof.frac, budget / Math.max(1, e.viewers.size))));
    e.setTarget({ bitrate, fps: Math.min(targetFps(), prof.fpsCap), hint: prof.hint });
    e.sample();
  }
  renderStats();
});

// ---------- UI ----------
function setStatus(text, kind) {
  $("#status").textContent = text;
  $("#status").className = "status " + (kind || "");
}

function renderButtons() {
  $("#start").textContent = active ? t("share.switch") : t("share.start");
  $("#stop").hidden = !active;
  document.body.classList.toggle("live", active);
}

function renderStats() {
  const prof = currentProfile();
  const [w, h] = actualDims();
  $("#live-info").innerHTML = active
    ? `<span class="chip">${w}×${h} @ ${targetFps()} fps</span>
       <span class="chip">${t("chip.ceiling", { v: VS.fmtBps(capBitrate()) })}</span>
       <span class="chip ${motion?.level === "high" ? "hot" : ""}">${t("chip.content", { v: t(prof.labelKey) })}${settings.content === "auto" && motion ? ` (${motion.rate.toFixed(1)}/s, ${(motion.area * 100).toFixed(0)}%)` : ""}</span>
       <span class="chip">${t("chip.viewers", { n: links.size })}</span>
       ${encoders.size ? `<span class="chip ok">${t("chip.encoders", { n: encoders.size, v: [...encoders.values()].reduce((a, e) => a + e.viewers.size, 0) })}</span>` : ""}`
    : "";
  const rows = [...links.values()].map((l) => {
    const i = l.rate.info;
    const fb = i.fb;
    const enc = l.mode === "webcodecs" ? [...encoders.values()].find((e) => e.viewers.has(l)) : null;
    const mode = l.mode === "webcodecs"
      ? `WebCodecs · ${l.choice.label}${l.choice.encHw ? " hw" : ""}`
      : `WebRTC${i.encoder ? " · " + i.encoder : ""}`;
    return `<tr>
      <td>${l.id.slice(0, 6)}</td>
      <td class="${l.pc.connectionState === "connected" ? "ok" : "warn"}">${l.pc.connectionState}</td>
      <td class="${l.mode === "webcodecs" ? "ok" : ""}">${mode}</td>
      <td>${i.path || "–"}</td>
      <td>${enc ? `${VS.fmtBps(enc.stats.kbps * 1000)} (shared)` : `${VS.fmtBps(i.bitrate)} / ${VS.fmtBps(l.applied.bitrate)}`}</td>
      <td>${enc ? `${enc.width}×${enc.height}` : i.w ? `${i.w}×${i.h}` : "–"}</td>
      <td>${enc ? enc.stats.fps : i.fps ?? "–"}</td>
      <td>${i.rtt != null ? (i.rtt * 1000).toFixed(0) + " ms" : "–"}</td>
      <td>${i.loss != null ? (i.loss * 100).toFixed(1) + "%" : "–"}</td>
      <td>${l.mode === "webcodecs" ? "–" : (l.rate.vcap * 100).toFixed(0) + "%"}</td>
      <td>${l.mode === "webcodecs" ? (l.wc?.dropped ? `skip ${l.wc.dropped}` : "–") : i.limit || "–"}</td>
      <td class="${fb?.behind ? "warn" : ""}">${fb ? `${fb.fps} fps · lag ${fb.lag ?? "–"} ms · drop ${fb.dropped}` : "–"}${i.fpsCap && i.fpsCap !== Infinity ? ` · cap ${i.fpsCap} fps` : ""}${l.catchups ? ` · ↻${l.catchups}` : ""}</td>
    </tr>`;
  });
  $("#viewers tbody").innerHTML = rows.join("") || `<tr><td colspan="12" class="muted">${t("table.empty")}</td></tr>`;
}

function fillSelect(sel, options, value) {
  sel.innerHTML = options.map(([v, label]) => `<option value="${v}">${label}</option>`).join("");
  sel.value = value;
  if (sel.value !== value) sel.value = options[0][0];
}

function buildSettingsUi() {
  fillSelect($("#res"), [
    ["native", t("opt.resNative", { w: nativeW, h: nativeH })],
    ["2160", "2160p"], ["1440", "1440p"], ["1080", "1080p"], ["900", "900p"], ["720", "720p"],
  ].filter(([v]) => v === "native" || Number(v) <= nativeH), settings.res);
  fillSelect($("#fps"), [["native", t("opt.fpsNative", { hz: nativeHz })], ["30", "30"], ["60", "60"], ["120", "120"]], settings.fps);
  fillSelect($("#maxBitrate"), [["auto", t("opt.bitrateAuto")], ...[2, 4, 6, 8, 12, 16, 20, 30, 40].map((m) => [String(m), `${m} Mbps`])], settings.maxBitrate);
  fillSelect($("#budget"), [["0", t("opt.budgetNone")], ...[10, 20, 50, 100, 200, 500].map((m) => [String(m), t("opt.budgetTotal", { m })])], settings.budget);
  fillSelect($("#content"), [["auto", t("opt.contentAuto")], ["text", t("opt.contentText")], ["video", t("opt.contentVideo")]], settings.content);
  fillSelect($("#codec"), [["auto", "Auto (H264)"], ["H264", "H264"], ["VP8", "VP8"], ["VP9", "VP9"], ["AV1", "AV1"]], settings.codec);
  fillSelect($("#transport"), [["auto", t("opt.transportAuto")], ["webrtc", t("opt.transportRtc")]], settings.transport);
  $("#audio").checked = !!settings.audio;
}

for (const id of ["res", "fps", "maxBitrate", "budget", "content", "codec", "transport", "audio"]) {
  $("#" + id).addEventListener("change", async (e) => {
    settings[id] = e.target.type === "checkbox" ? e.target.checked : e.target.value;
    saveSettings();
    if (!active) return;
    if (id === "res" || id === "fps") await videoTrack.applyConstraints(videoConstraints()).catch((err) => console.warn(err));
    if (id === "codec" || id === "transport") for (const l of links.values()) l.rebuild();
    if (id === "audio") setStatus(t("status.audioNext"), "");
    for (const l of links.values()) l.apply();
  });
}

$("#start").addEventListener("click", start);
$("#stop").addEventListener("click", () => {
  stop(true);
  setStatus(t("status.stopped"), "");
});

// Behind a reverse proxy: PUBLIC_URL; on our own HTTPS port: the plain HTTP port (no cert warning on TVs).
if (cfg.login) $("#logout").hidden = false;

const viewerUrl = cfg.publicUrl
  ? `${cfg.publicUrl}/`
  : location.protocol === "https:" && cfg.httpsPort && String(cfg.httpsPort) === location.port
    ? `http://${location.hostname}:${cfg.httpPort}/`
    : `${location.origin}/`;
$("#viewer-url").textContent = viewerUrl;
$("#viewer-url").href = viewerUrl;
$("#copy").addEventListener("click", () => navigator.clipboard?.writeText(viewerUrl));

if (!window.isSecureContext || !navigator.mediaDevices?.getDisplayMedia) {
  setStatus(t("status.needHttps"), "warn");
  $("#start").disabled = true;
}

// ?debug: handles for testing from the console
if (debug) {
  window.__vs = {
    encoders: () => [...encoders.values()].map((e) => ({ codec: e.choice.codec, hw: e.choice.encHw, viewers: e.viewers.size, ...e.stats })),
    links: () => [...links.values()].map((l) => ({ id: l.id, mode: l.mode, videoSender: !!l.vt, dropped: l.wc?.dropped ?? 0 })),
    encCaps: () => encCaps,
    throttle: (id, ms) => { const l = links.get(id); if (l?.wc) l.wc.throttleUntil = performance.now() + ms; },
  };
}

buildSettingsUi();
renderButtons();
renderStats();
nativeHz = await measureHz();
buildSettingsUi();
