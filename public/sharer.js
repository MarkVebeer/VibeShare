// Megosztó oldal: képernyő capture -> nézőnként 1 direkt P2P RTCPeerConnection (csillag topológia).
import { PROFILES, autoMaxBitrate, MotionDetector, LinkRate } from "./abr.js";

const VS = window.VS;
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

// ---------- beállítások ----------
const DEFAULTS = { res: "native", fps: "native", maxBitrate: "auto", budget: "0", content: "auto", codec: "auto", audio: false };
const settings = { ...DEFAULTS, ...safeJson(localStorage.getItem("vs.settings")) };
function safeJson(s) {
  try { return JSON.parse(s) || {}; } catch { return {}; }
}
const saveSettings = () => localStorage.setItem("vs.settings", JSON.stringify(settings));

// Monitor natív beállításai (felbontás fizikai pixelben + frissítési frekvencia)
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
    $("#ws").textContent = up ? "szerver: OK" : "szerver: újracsatlakozás…";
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
        if (!l) links.set(m.id, new Link(m.id, m.ip));
        else {
          l.orphanSince = 0;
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
        if (l) l.rebuild();
        else links.set(m.from, new Link(m.from, m.ip));
        break;
      }
      case "signal":
        links.get(m.from)?.onSignal(m.data, m.ip);
        break;
      case "replaced":
        stop(false);
        setStatus("Egy másik gép átvette a megosztást.", "warn");
        break;
    }
  },
});

/**
 * A szerver nézőlistája alapján egyeztet. Aki nincs a listán, azt nem bontjuk azonnal:
 * szerver újraindulás után a nézők csak fokozatosan csatlakoznak vissza, a P2P kapcsolatuk közben él.
 * Az "árva" link akkor záródik, ha a P2P kapcsolata sem él (lásd Link.tick).
 */
function reconcile(list) {
  const ids = new Set(list.map((v) => v.id));
  for (const v of list) {
    const l = links.get(v.id);
    if (!l) links.set(v.id, new Link(v.id, v.ip));
    else l.orphanSince = 0;
  }
  for (const [id, l] of links) if (!ids.has(id) && !l.orphanSince) l.orphanSince = performance.now();
}

// ---------- P2P kapcsolat nézőnként ----------
let genCounter = 0;

class Link {
  constructor(id, ip) {
    this.id = id;
    this.ip = ip;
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
    // Negotiated DataChannel: heartbeat + néző visszajelzés, P2P, retransmit nélkül
    this.dc = pc.createDataChannel("ctl", { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 });
    this.dc.onmessage = (e) => {
      try {
        const m = JSON.parse(e.data);
        if (m.fb) this.fb = m.fb;
      } catch {}
    };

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
      sig.send({ t: "signal", to: this.id, data: { gen: this.gen, sdp: { type: "offer", sdp: pc.localDescription.sdp } } });
    } catch (e) {
      console.warn("offer hiba", e);
    }
  }

  async onSignal(data, ip) {
    if (!data || data.gen !== this.gen) return; // régi generációhoz tartozó üzenet
    if (ip) this.ip = ip;
    const pc = this.pc;
    if (data.sdp?.type === "answer") {
      if (pc.signalingState !== "have-local-offer") return;
      const startKbps = Math.round(Math.min(capBitrate() * 0.6, 8e6) / 1000);
      try {
        await pc.setRemoteDescription({ type: "answer", sdp: mungeAnswer(data.sdp.sdp, startKbps) });
      } catch (e) {
        console.warn("munged answer elutasítva, eredetivel próbálom", e);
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

  onState() {
    const s = this.pc.connectionState;
    clearTimeout(this.discTimer);
    if (s === "disconnected") {
      // először gyors ICE restart, a teljes újraépítés csak ha ez sem segít
      this.discTimer = setTimeout(() => {
        if (this.pc.connectionState === "disconnected") this.negotiate(true);
      }, 1500);
    } else if (s === "failed") {
      this.rebuild();
    }
  }

  rebuild() {
    const now = performance.now();
    if (now - this.lastRebuild < 2000) {
      clearTimeout(this.rebuildTimer);
      this.rebuildTimer = setTimeout(() => this.rebuild(), 2000 - (now - this.lastRebuild));
      return;
    }
    this.lastRebuild = now;
    this.closePc();
    this.build();
  }

  closePc() {
    clearTimeout(this.discTimer);
    try { this.pc.close(); } catch {}
  }

  close() {
    clearTimeout(this.rebuildTimer);
    this.closePc();
    this.closed = true;
  }

  /** 1 s-enként: statisztika -> AIMD -> encoder paraméterek */
  async tick() {
    const pc = this.pc;
    if (pc.connectionState !== "connected") {
      // árva (a szerver nem ismeri) és a P2P sem él -> a néző elment, bezárjuk
      if (this.orphanSince && performance.now() - this.orphanSince > 10000) {
        this.close();
        links.delete(this.id);
        return;
      }
      // 10 s alatt sem jött létre -> újra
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
    if (!this.haveAnswer || this.setting) return;
    const prof = currentProfile();
    const budget = Number(settings.budget) > 0 ? (Number(settings.budget) * 1e6) / Math.max(1, links.size) : Infinity;
    const bitrate = Math.round(Math.max(300e3, Math.min(capBitrate() * prof.frac * this.rate.vcap, budget)));
    const fps = Math.min(targetFps(), prof.fpsCap);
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
      if (!withPref) console.warn("setParameters hiba", err);
    }
  }
  return false;
}

/** H264 előre (HW encode/decode, TV-k is jól bírják), azon belül packetization-mode=1 + constrained baseline. */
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
    console.warn("codec preferencia hiba", e);
  }
}

/** Answer SDP finomhangolás: gyors indulás magas bitrate-en (nem kell másodpercekig felfutni), sztereó Opus. */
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

// ---------- megosztás indítás / leállítás ----------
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
    setStatus("Megosztás megszakítva: " + e.message, "warn");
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
      setStatus("A megosztás leállt.", "");
    }
  });

  motion?.stop();
  motion = new MotionDetector(videoTrack);
  $("#preview").srcObject = s;

  if (active && hadAudio === !!audioTrack) {
    // forrás csere menet közben: nincs újratárgyalás, a nézők nem is veszik észre
    for (const l of links.values()) {
      l.vt.sender.replaceTrack(videoTrack).catch(() => l.rebuild());
      if (audioTrack) l.at?.sender.replaceTrack(audioTrack).catch(() => l.rebuild());
    }
  } else if (active) {
    for (const l of links.values()) l.rebuild();
  }
  oldStream?.getTracks().forEach((t) => t.stop());

  if (!active) {
    active = true;
    // -> a szerver visszaküldi a nézőlistát, abból épülnek a kapcsolatok.
    // Ha a WS épp nem él, a következő hello viszi a claim-et.
    needClaim = !sig.send({ t: "claim" });
  }
  setStatus("Megosztás fut.", "ok");
  renderButtons();
}

function stop(sendRelease) {
  active = false;
  for (const l of links.values()) l.close();
  links.clear();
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

// ---------- periodikus munka (worker tickerrel, háttérben is) ----------
VS.ticker(500, () => {
  for (const l of links.values()) if (l.dc?.readyState === "open") try { l.dc.send('{"hb":1}'); } catch {}
});

VS.ticker(1000, async () => {
  if (!active) return renderStats();
  motion?.update();
  const prof = currentProfile();
  if (videoTrack && videoTrack.contentHint !== prof.hint) videoTrack.contentHint = prof.hint;
  await Promise.all([...links.values()].map((l) => l.tick()));
  renderStats();
});

// ---------- UI ----------
function setStatus(text, kind) {
  $("#status").textContent = text;
  $("#status").className = "status " + (kind || "");
}

function renderButtons() {
  $("#start").textContent = active ? "Forrás cseréje" : "Megosztás indítása";
  $("#stop").hidden = !active;
  document.body.classList.toggle("live", active);
}

function renderStats() {
  const prof = currentProfile();
  const [w, h] = actualDims();
  $("#live-info").innerHTML = active
    ? `<span class="chip">${w}×${h} @ ${targetFps()} fps</span>
       <span class="chip">plafon ${VS.fmtBps(capBitrate())}</span>
       <span class="chip ${motion?.level === "high" ? "hot" : ""}">tartalom: ${prof.label}${settings.content === "auto" && motion ? ` (${motion.rate.toFixed(1)}/s, ${(motion.area * 100).toFixed(0)}%)` : ""}</span>
       <span class="chip">${links.size} néző</span>`
    : "";
  const rows = [...links.values()].map((l) => {
    const i = l.rate.info;
    const fb = i.fb;
    return `<tr>
      <td>${l.id.slice(0, 6)}</td>
      <td class="${l.pc.connectionState === "connected" ? "ok" : "warn"}">${l.pc.connectionState}</td>
      <td>${i.path || "–"}</td>
      <td>${VS.fmtBps(i.bitrate)} / ${VS.fmtBps(l.applied.bitrate)}</td>
      <td>${i.w ? `${i.w}×${i.h}` : "–"}</td>
      <td>${i.fps ?? "–"}</td>
      <td>${i.rtt != null ? (i.rtt * 1000).toFixed(0) + " ms" : "–"}</td>
      <td>${i.loss != null ? (i.loss * 100).toFixed(1) + "%" : "–"}</td>
      <td>${(l.rate.vcap * 100).toFixed(0)}%</td>
      <td>${i.limit || "–"}</td>
      <td>${fb ? `${fb.fps} fps, drop ${fb.dropped}, jb ${fb.jb} ms` : "–"}</td>
    </tr>`;
  });
  $("#viewers tbody").innerHTML = rows.join("") || `<tr><td colspan="11" class="muted">Nincs csatlakozott néző.</td></tr>`;
}

function fillSelect(sel, options, value) {
  sel.innerHTML = options.map(([v, label]) => `<option value="${v}">${label}</option>`).join("");
  sel.value = value;
  if (sel.value !== value) sel.value = options[0][0];
}

function buildSettingsUi() {
  fillSelect($("#res"), [
    ["native", `Monitor natív (${nativeW}×${nativeH})`],
    ["2160", "2160p"], ["1440", "1440p"], ["1080", "1080p"], ["900", "900p"], ["720", "720p"],
  ].filter(([v]) => v === "native" || Number(v) <= nativeH), settings.res);
  fillSelect($("#fps"), [["native", `Monitor (${nativeHz} Hz)`], ["30", "30"], ["60", "60"], ["120", "120"]], settings.fps);
  fillSelect($("#maxBitrate"), [["auto", "Auto (felbontás szerint)"], ...[2, 4, 6, 8, 12, 16, 20, 30, 40].map((m) => [String(m), `${m} Mbps`])], settings.maxBitrate);
  fillSelect($("#budget"), [["0", "Nincs limit"], ...[10, 20, 50, 100, 200, 500].map((m) => [String(m), `${m} Mbps összesen`])], settings.budget);
  fillSelect($("#content"), [["auto", "Auto (tartalomfüggő)"], ["text", "Szöveg / slide"], ["video", "Videó / mozgás"]], settings.content);
  fillSelect($("#codec"), [["auto", "Auto (H264)"], ["H264", "H264"], ["VP8", "VP8"], ["VP9", "VP9"], ["AV1", "AV1"]], settings.codec);
  $("#audio").checked = !!settings.audio;
}

for (const id of ["res", "fps", "maxBitrate", "budget", "content", "codec", "audio"]) {
  $("#" + id).addEventListener("change", async (e) => {
    settings[id] = e.target.type === "checkbox" ? e.target.checked : e.target.value;
    saveSettings();
    if (!active) return;
    if (id === "res" || id === "fps") await videoTrack.applyConstraints(videoConstraints()).catch((err) => console.warn(err));
    if (id === "codec") for (const l of links.values()) l.rebuild();
    if (id === "audio") setStatus("A hang beállítás a következő forrásválasztásnál érvényes (Forrás cseréje).", "");
    for (const l of links.values()) l.apply();
  });
}

$("#start").addEventListener("click", start);
$("#stop").addEventListener("click", () => {
  stop(true);
  setStatus("Megosztás leállítva.", "");
});

// Reverse proxy mögött a PUBLIC_URL; saját HTTPS porton a sima HTTP port (TV-n nincs cert warning).
const viewerUrl = cfg.publicUrl
  ? `${cfg.publicUrl}/`
  : location.protocol === "https:" && cfg.httpsPort && String(cfg.httpsPort) === location.port
    ? `http://${location.hostname}:${cfg.httpPort}/`
    : `${location.origin}/`;
$("#viewer-url").textContent = viewerUrl;
$("#viewer-url").href = viewerUrl;
$("#copy").addEventListener("click", () => navigator.clipboard?.writeText(viewerUrl));

if (!window.isSecureContext || !navigator.mediaDevices?.getDisplayMedia) {
  setStatus("A megosztáshoz HTTPS kell (vagy localhost). Nyisd meg a https:// címet.", "warn");
  $("#start").disabled = true;
}

buildSettingsUi();
renderButtons();
renderStats();
nativeHz = await measureHz();
buildSettingsUi();
