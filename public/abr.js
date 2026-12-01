// Tartalomfüggő + hálófüggő bitrate szabályozás (csak a megosztó oldalon fut).

/** Tartalom profilok. A frac a beállított max bitrate (plafon) hányada. */
export const PROFILES = {
  static: { label: "statikus", frac: 0.35, fpsCap: 30, pref: "maintain-resolution", hint: "detail" },
  medium: { label: "közepes", frac: 0.6, fpsCap: Infinity, pref: "balanced", hint: "detail" },
  high: { label: "mozgás", frac: 1.0, fpsCap: Infinity, pref: "maintain-framerate", hint: "motion" },
  // kézi módok
  text: { label: "szöveg (kézi)", frac: 0.6, fpsCap: Infinity, pref: "maintain-resolution", hint: "detail" },
  video: { label: "videó (kézi)", frac: 1.0, fpsCap: Infinity, pref: "maintain-framerate", hint: "motion" },
};
const ORDER = ["static", "medium", "high"];

/** Auto plafon: 1080p60 ≈ 10 Mbps, felbontással és fps-sel szublineárisan skálázva. */
export function autoMaxBitrate(w, h, fps) {
  const px = (w * h) / (1920 * 1080);
  const b = 10e6 * Math.pow(px, 0.75) * Math.pow(fps / 60, 0.5);
  return Math.round(Math.min(40e6, Math.max(1.5e6, b)));
}

/**
 * Mozgásdetektor: a megosztott track klónjából ~6 fps-sel 64×36-os luma képet vesz,
 * és az előző kockához képest megváltozott pixelek arányát méri.
 * Chrome-ban a képernyő capture statikus tartalomnál alig ad kockát -> az is jel.
 */
export class MotionDetector {
  constructor(track) {
    this.samples = []; // {t, frac}
    this.level = "medium";
    this.lowSince = 0;
    this.prev = null;
    this.stopped = false;
    this.rate = 0;
    this.area = 0;
    this.clone = track.clone();
    this.clone.applyConstraints({ frameRate: { max: 10 } }).catch(() => {});
    this.canvas =
      typeof OffscreenCanvas !== "undefined"
        ? new OffscreenCanvas(64, 36)
        : Object.assign(document.createElement("canvas"), { width: 64, height: 36 });
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
    if (typeof MediaStreamTrackProcessor !== "undefined") this.#runProcessor();
    else this.#runVideo();
  }

  async #runProcessor() {
    const reader = new MediaStreamTrackProcessor({ track: this.clone }).readable.getReader();
    let last = 0;
    while (!this.stopped) {
      const { value: frame, done } = await reader.read().catch(() => ({ done: true }));
      if (done) break;
      const now = performance.now();
      if (now - last >= 150) {
        last = now;
        try {
          this.ctx.drawImage(frame, 0, 0, 64, 36);
          this.#sample(now);
        } catch {}
      }
      frame.close();
    }
    reader.cancel().catch(() => {});
  }

  #runVideo() {
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.srcObject = new MediaStream([this.clone]);
    v.play().catch(() => {});
    this.timer = setInterval(() => {
      if (v.readyState >= 2) {
        this.ctx.drawImage(v, 0, 0, 64, 36);
        this.#sample(performance.now());
      }
    }, 166);
  }

  #sample(now) {
    const d = this.ctx.getImageData(0, 0, 64, 36).data;
    const n = 64 * 36;
    const lum = new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) lum[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
    if (this.prev) {
      let changed = 0;
      for (let i = 0; i < n; i++) if (Math.abs(lum[i] - this.prev[i]) > 10) changed++;
      this.samples.push({ t: now, frac: changed / n });
    }
    this.prev = lum;
  }

  /** 1 s-enként hívandó. Felfelé azonnal vált, lefelé csak 3 s stabil alacsonyabb szint után, lépcsőnként. */
  update(now = performance.now()) {
    const win = 1500;
    this.samples = this.samples.filter((s) => now - s.t < win);
    const changes = this.samples.filter((s) => s.frac > 0.003);
    this.rate = changes.length / (win / 1000); // változó kocka / s
    this.area = changes.length ? changes.reduce((a, s) => a + s.frac, 0) / changes.length : 0;

    let raw = "static";
    if (this.rate >= 3.5 && this.area >= 0.02) raw = "high";
    else if (this.rate >= 0.7) raw = "medium";

    const cur = ORDER.indexOf(this.level);
    const nxt = ORDER.indexOf(raw);
    if (nxt > cur) {
      this.level = raw;
      this.lowSince = 0;
    } else if (nxt < cur) {
      if (!this.lowSince) this.lowSince = now;
      else if (now - this.lowSince > 3000) {
        this.level = ORDER[cur - 1];
        this.lowSince = now;
      }
    } else this.lowSince = 0;
    return this.level;
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.clone.stop();
  }
}

/**
 * Nézőnkénti hálózati szabályozó (AIMD): veszteség / eldobott kocka / fagyás esetén
 * azonnal 30%-ot vág, egyébként 2 s-enként +10%-ot enged vissza (max 1.0).
 * A WebRTC saját torlódásvezérlése (GCC) ezen belül még finomabban szabályoz.
 */
export class LinkRate {
  constructor() {
    this.vcap = 1;
    this.lastDown = 0;
    this.lastUp = 0;
    this.prev = null;
    this.info = {};
  }

  /** stats: RTCStatsReport, fb: néző visszajelzés (vagy null) */
  update(stats, fb, now = performance.now()) {
    let out = null, pair = null, remote = null;
    stats.forEach((s) => {
      if (s.type === "outbound-rtp" && s.kind === "video") out = s;
      else if (s.type === "remote-inbound-rtp" && s.kind === "video") remote = s;
      else if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") pair = s;
    });
    const info = { ...this.info };
    if (out && this.prev) {
      const dt = (out.timestamp - this.prev.timestamp) / 1000;
      if (dt > 0) info.bitrate = ((out.bytesSent - this.prev.bytesSent) * 8) / dt;
    }
    if (out) {
      info.fps = out.framesPerSecond || 0;
      info.w = out.frameWidth || 0;
      info.h = out.frameHeight || 0;
      info.limit = out.qualityLimitationReason || "none";
      info.encoder = out.encoderImplementation || "";
      this.prev = out;
    }
    if (remote) {
      info.loss = remote.fractionLost || 0;
      info.rtt = remote.roundTripTime;
    }
    if (pair) {
      info.avail = pair.availableOutgoingBitrate;
      if (pair.currentRoundTripTime != null) info.rtt = pair.currentRoundTripTime;
      const local = stats.get(pair.localCandidateId);
      const rem = stats.get(pair.remoteCandidateId);
      info.path = `${local?.candidateType || "?"}→${rem?.candidateType || "?"}`;
    }
    info.fb = fb || null;
    this.info = info;

    const dropRate = fb && fb.fps + fb.dropped > 0 ? fb.dropped / (fb.fps + fb.dropped) : 0;
    // Statikus képnél a capture alig ad kockát, amit a néző "fagyásnak" számol: az nem hálózati hiba.
    // Fagyást csak akkor veszünk komolyan, ha a megosztó közben folyamatosan küld (>= 15 fps).
    const realFreeze = fb && fb.freezes > 0 && (info.fps || 0) >= 15;
    const bad = (info.loss || 0) > 0.05 || dropRate > 0.1 || realFreeze;
    if (bad) {
      if (now - this.lastDown > 900) {
        this.vcap = Math.max(0.1, this.vcap * 0.7);
        this.lastDown = now;
      }
    } else if (now - this.lastDown > 2000 && now - this.lastUp > 2000 && this.vcap < 1) {
      this.vcap = Math.min(1, this.vcap + 0.1);
      this.lastUp = now;
    }
    return this.vcap;
  }

  get resScale() {
    return this.vcap < 0.25 ? 2 : this.vcap < 0.45 ? 1.5 : 1;
  }
}
