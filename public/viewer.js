/* Viewer (TV) page. Classic script, ES2017 syntax, so it runs on old smart TV browsers too.
 * Always the answerer: the sharer sends offers, we answer. Self-healing: heartbeat watchdog,
 * re-offer requests, soft reset, and as a very last resort a page reload.
 *
 * Catch-up: the viewer measures how far behind live it plays (jitter buffer + decode). When it
 * falls behind it first re-asks for a minimal jitter buffer, then builds a fresh connection next to
 * the current one ("make before break"): the fresh stream starts at live, plays in the hidden video
 * element, and only then swaps to the front, so the jump to live has no black frame. */
(function () {
  "use strict";
  var VS = window.VS;
  var myId = VS.makeId();
  var debug = /[?&]debug/.test(location.search);

  // Double-buffered video: a new stream only comes to the front once it plays -> no black flash
  var front = document.getElementById("va");
  var back = document.getElementById("vb");
  var waitEl = document.getElementById("wait");
  var soundBtn = document.getElementById("sound");
  var dbgEl = document.getElementById("dbg");
  if (debug) dbgEl.hidden = false;

  // Catch-up tuning. Normal on a LAN: 10–40 ms from packet to decoded frame.
  var LAG_HIGH_MS = 150; // above this (smoothed) we are behind
  var LAG_STEP1_MS = 2000; // behind this long -> re-apply the minimal jitter buffer
  var LAG_STEP2_MS = 5000; // still behind -> seamless reconnect
  var CATCHUP_GAP_MS = 20000; // at most one reconnect per 20 s
  var CATCHUP_MAX = 3; // and at most 3 per 2 minutes; beyond that the TV is decode-bound

  var cfg = null;
  var sig = null;
  var broadcaster; // undefined: not known yet, null: nobody is sharing
  var cur = null; // { pc, dc, gen, from, cands } the connection on screen
  var nxt = null; // a fresh connection being built for catch-up
  var lastAlive = performance.now(), lastReq = 0, prevIn = null;
  var audioUnlocked = false;
  var fbInfo = {};
  var lagEma = 0, behindSince = 0, step1Done = false, catchups = [], catchupTimer = null;

  function now() { return performance.now(); }

  function showWaiting(on) {
    waitEl.classList.toggle("on", on);
    renderStatus();
  }

  // ---- what the waiting screen says: server / share / connection stage, and this TV's decoding ----
  var waitTitle = document.getElementById("wait-title");
  var waitDetail = document.getElementById("wait-detail");
  var waitCaps = document.getElementById("wait-caps");

  function renderStatus() {
    if (!waitEl.classList.contains("on")) return;
    var title, detail = "", state = "";
    // (broadcaster stays unknown for a few seconds after a server restart; that is not "offline")
    if (!sig || !sig.ws || sig.ws.readyState !== 1) {
      title = VS.t("viewer.connectingServer");
      detail = location.host;
      state = "offline";
    } else if (!broadcaster) {
      title = VS.t("viewer.waiting");
      detail = VS.t("viewer.startAt") + " " + location.host + "/share";
    } else {
      title = VS.t("viewer.connectingShare");
      state = "connecting";
      var pcState = cur ? cur.pc.connectionState : "";
      if (!cur) detail = VS.t("viewer.stage.offer");
      else if (pcState === "connected") detail = VS.t("viewer.stage.video");
      else if (pcState === "failed" || pcState === "disconnected") detail = VS.t("viewer.stage.retry");
      else detail = VS.t("viewer.stage.ice");
      if (cur) detail += " · " + (cur.mode === "webcodecs" ? "WebCodecs" : "WebRTC");
    }
    if (waitTitle.textContent !== title) waitTitle.textContent = title;
    if (waitDetail.textContent !== detail) waitDetail.textContent = detail;
    waitEl.classList.toggle("connecting", state === "connecting");
    waitEl.classList.toggle("offline", state === "offline");
  }

  function renderCaps(caps) {
    if (!caps) return;
    var C = window.VSCaps;
    var names = C ? C.FAMILIES.filter(function (f) { return caps.families && caps.families[f.id]; })
      .map(function (f) { return f.label + (caps.families[f.id].hw ? " (hw)" : ""); }) : [];
    waitCaps.textContent = caps.webcodecs && names.length
      ? VS.t("viewer.caps.wc", { codecs: names.join(", ") })
      : VS.t("viewer.caps.rtc");
  }

  function setBroadcaster(id) {
    if (id === broadcaster) return renderStatus();
    broadcaster = id;
    lastAlive = now();
    if (!id) {
      closeAll();
      clearVideo();
      showWaiting(true);
    } else if (!cur || cur.from !== id) {
      // new sharer: drop the old connection; the last frame stays up until the new stream arrives
      closeAll();
    }
  }

  function clearVideo() {
    front.srcObject = null;
    back.srcObject = null;
    soundBtn.hidden = true;
  }

  function closeConn(c) {
    if (!c) return;
    if (c.wc) c.wc.close();
    try { c.pc.close(); } catch (e) {}
  }

  function closeAll() {
    closeConn(cur);
    closeConn(nxt);
    cur = nxt = null;
    prevIn = null;
    endCatchup();
  }

  function newConn(from, gen, mode) {
    var c = { pc: null, dc: null, gen: gen, from: from, cands: [], mode: mode === "webcodecs" ? "webcodecs" : "webrtc", wc: null };
    var p = (c.pc = new RTCPeerConnection({ iceServers: cfg.iceServers, bundlePolicy: "max-bundle", rtcpMuxPolicy: "require" }));
    try {
      c.dc = p.createDataChannel("ctl", { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 });
      c.dc.onmessage = function () { if (c === cur) lastAlive = now(); };
    } catch (e) {}
    if (c.mode === "webcodecs") {
      // One shared encode: video arrives as encoded frames on the "media" channel, we decode it.
      var media = p.createDataChannel("media", { negotiated: true, id: 1, ordered: true });
      c.wc = new VS.WcReceiver({
        onStream: function (stream) { if (c === cur || c === nxt) attach(stream, c); },
        onFallback: function () { /* the sharer switches this viewer to classic WebRTC and sends a new offer */ },
      });
      c.wc.attach(media);
    }
    p.ontrack = function (e) {
      // minimal jitter buffer = minimal latency
      try { e.receiver.jitterBufferTarget = 0; } catch (err) {}
      try { e.receiver.playoutDelayHint = 0; } catch (err) {}
      if (c.wc) {
        // audio still comes as a normal WebRTC track; it joins the decoded video's stream
        if (e.track.kind === "audio") {
          c.wc.addAudio(e.track);
          if (c.wc.streamShown) updateSound(c.wc.stream);
        }
        return;
      }
      attach(e.streams && e.streams[0] ? e.streams[0] : new MediaStream([e.track]), c);
    };
    p.onicecandidate = function (e) {
      if (e.candidate && (c === cur || c === nxt)) sig.send({ t: "signal", to: from, data: { gen: gen, cand: e.candidate.toJSON() } });
    };
    p.onconnectionstatechange = function () {
      if (c === cur) {
        if (p.connectionState === "connected") lastAlive = now();
        if (p.connectionState === "failed") requestOffer();
      } else if (c === nxt && p.connectionState === "failed") {
        closeConn(nxt);
        nxt = null;
        endCatchup();
      }
    };
    return c;
  }

  /** Puts a stream on screen via the hidden element. A catch-up stream replaces cur once it plays. */
  function attach(stream, conn) {
    if (front.srcObject === stream) return updateSound(stream);
    if (back.srcObject !== stream) {
      back.srcObject = stream;
      back.muted = true; // never two audible streams during a swap
      var b = back;
      var swap = function () {
        b.removeEventListener("playing", swap);
        if (b !== back || (conn !== cur && conn !== nxt)) return;
        b.classList.add("front");
        front.classList.remove("front");
        var old = front;
        front = b;
        back = old;
        front.muted = !audioUnlocked;
        old.muted = true;
        setTimeout(function () { if (old !== front) old.srcObject = null; }, 300);
        showWaiting(false);
        if (conn === nxt) promote();
      };
      b.addEventListener("playing", swap);
      var pr = b.play();
      if (pr && pr.catch) pr.catch(function () { b.play().catch(function () {}); });
    }
    updateSound(stream);
  }

  /** The catch-up connection is live on screen: it becomes the current one. */
  function promote() {
    closeConn(cur);
    cur = nxt;
    nxt = null;
    prevIn = null;
    lagEma = 0;
    behindSince = 0;
    lastAlive = now();
    endCatchup();
  }

  function updateSound(stream) {
    soundBtn.hidden = audioUnlocked || stream.getAudioTracks().length === 0;
  }

  function connFor(gen) {
    if (cur && cur.gen === gen) return cur;
    if (nxt && nxt.gen === gen) return nxt;
    return null;
  }

  async function handleSignal(m) {
    var d = m.data || {};
    if (m.from !== broadcaster) return;
    try {
      if (d.sdp && d.sdp.type === "offer") {
        var c = connFor(d.gen);
        if (!c) {
          if (catchupTimer && cur && cur.from === m.from) {
            // make before break: keep cur on screen while the fresh connection comes up
            closeConn(nxt);
            c = nxt = newConn(m.from, d.gen, d.mode);
          } else {
            closeAll();
            c = cur = newConn(m.from, d.gen, d.mode);
          }
        }
        await c.pc.setRemoteDescription(d.sdp);
        var answer = await c.pc.createAnswer();
        await c.pc.setLocalDescription(answer);
        if (c !== cur && c !== nxt) return;
        sig.send({ t: "signal", to: m.from, data: { gen: d.gen, sdp: { type: "answer", sdp: c.pc.localDescription.sdp } } });
        var q = c.cands;
        c.cands = [];
        for (var i = 0; i < q.length; i++) await VS.addRemoteCandidate(c.pc, q[i], m.ip);
        lastAlive = now();
      } else if (d.cand) {
        var k = connFor(d.gen);
        if (k && k.pc.remoteDescription) await VS.addRemoteCandidate(k.pc, d.cand, m.ip);
        else if (k) k.cands.push(d.cand);
      }
    } catch (e) {
      console.warn("signal error", e);
      requestOffer();
    }
  }

  var lastSoftReset = 0;
  function softReset() {
    lastSoftReset = now();
    closeAll();
    lastReq = 0;
    if (sig.ws) { try { sig.ws.close(); } catch (e) {} } // reconnects on its own, then we ask for an offer
    setTimeout(requestOffer, 500);
  }

  function requestOffer() {
    if (now() - lastReq < 3000) return;
    lastReq = now();
    lastAlive = now();
    sig.send({ t: "request-offer" });
  }

  // ---- catch-up ----
  function reapplyMinimalBuffer() {
    if (!cur) return;
    cur.pc.getReceivers().forEach(function (r) {
      try { r.jitterBufferTarget = 0; } catch (e) {}
      try { r.playoutDelayHint = 0; } catch (e) {}
    });
  }

  function startCatchup() {
    var t = now();
    catchups = catchups.filter(function (x) { return t - x < 120000; });
    if (catchupTimer || catchups.length >= CATCHUP_MAX || (catchups.length && t - catchups[catchups.length - 1] < CATCHUP_GAP_MS)) return;
    catchups.push(t);
    // give up on this attempt if the fresh connection isn't on screen within 8 s
    catchupTimer = setTimeout(function () {
      closeConn(nxt);
      nxt = null;
      endCatchup();
    }, 8000);
    sig.send({ t: "request-offer", catchup: true });
  }

  function endCatchup() {
    clearTimeout(catchupTimer);
    catchupTimer = null;
  }

  function trackLag(lag, t) {
    if (lag == null) return;
    lagEma = lagEma ? lagEma * 0.6 + lag * 0.4 : lag;
    if (lagEma <= LAG_HIGH_MS) {
      behindSince = 0;
      step1Done = false;
      return;
    }
    if (!behindSince) behindSince = t;
    if (!step1Done && t - behindSince > LAG_STEP1_MS) {
      step1Done = true;
      reapplyMinimalBuffer();
    }
    if (t - behindSince > LAG_STEP2_MS) startCatchup();
  }

  // ---- watchdog, lag tracking, feedback to the sharer (over the P2P data channel) ----
  async function tick() {
    if (!sig) return;
    var t = now();
    if (!broadcaster) { lastAlive = t; return renderDbg(); }
    var silent = t - lastAlive;
    if (silent > 4000) requestOffer();
    // No picture for 30 s while the server is reachable: rebuild the connection and the socket in
    // place, which keeps fullscreen. A full reload (which leaves fullscreen) only after 2 minutes.
    var serverUp = sig.ws && sig.ws.readyState === 1;
    if (silent > 30000 && serverUp && t - lastSoftReset > 30000) softReset();
    if (silent > 120000 && serverUp) location.reload();

    var c = cur;
    if (c && c.wc && c.pc.connectionState === "connected") {
      // one-encode mode: the receiver measures itself and catches up on its own (keyframe)
      var wfb = c.wc.stats();
      lagEma = c.wc.lagEma;
      fbInfo = wfb;
      if (c.dc && c.dc.readyState === "open") { try { c.dc.send(JSON.stringify({ fb: wfb })); } catch (e) {} }
    } else if (c && c.pc.connectionState === "connected") {
      try {
        var stats = await c.pc.getStats();
        if (c !== cur) return;
        var inb = null;
        stats.forEach(function (s) { if (s.type === "inbound-rtp" && s.kind === "video") inb = s; });
        if (inb) {
          var pv = prevIn;
          var fb = {
            fps: Math.round(inb.framesPerSecond || 0),
            dropped: pv ? Math.max(0, (inb.framesDropped || 0) - (pv.framesDropped || 0)) : 0,
            freezes: pv ? Math.max(0, (inb.freezeCount || 0) - (pv.freezeCount || 0)) : 0,
            jb: 0,
            dec: 0,
            lag: null,
            w: inb.frameWidth || 0,
            h: inb.frameHeight || 0,
          };
          if (pv) {
            var de = (inb.jitterBufferEmittedCount || 0) - (pv.jitterBufferEmittedCount || 0);
            if (de > 0) fb.jb = Math.round((((inb.jitterBufferDelay || 0) - (pv.jitterBufferDelay || 0)) / de) * 1000);
            var df = (inb.framesDecoded || 0) - (pv.framesDecoded || 0);
            if (df > 0) {
              fb.dec = Math.round((((inb.totalDecodeTime || 0) - (pv.totalDecodeTime || 0)) / df) * 1000);
              // packet arrival -> decoded frame, jitter buffer included (Chrome 108+); else estimate
              if (inb.totalProcessingDelay != null && pv.totalProcessingDelay != null) {
                fb.lag = Math.round(((inb.totalProcessingDelay - pv.totalProcessingDelay) / df) * 1000);
              } else {
                fb.lag = fb.jb + fb.dec;
              }
            }
            if (pv.bytesReceived != null) fb.kbps = Math.round(((inb.bytesReceived - pv.bytesReceived) * 8) / ((inb.timestamp - pv.timestamp) || 1));
          }
          fb.codec = (stats.get(inb.codecId) || {}).mimeType || "";
          prevIn = inb;
          trackLag(fb.lag, t);
          fb.behind = !!behindSince;
          fbInfo = fb;
          if (c.dc && c.dc.readyState === "open") c.dc.send(JSON.stringify({ fb: fb }));
        }
      } catch (e) {}
    }
    renderDbg();
  }

  function renderDbg() {
    if (!debug) return;
    var f = fbInfo;
    dbgEl.textContent =
      "ws: " + (sig && sig.ws && sig.ws.readyState === 1 ? "ok" : "–") +
      " | pc: " + (cur ? cur.pc.connectionState : "–") + (nxt ? " (+catch-up)" : "") +
      " | " + (f.w || 0) + "×" + (f.h || 0) + " " + (f.fps || 0) + "fps" +
      " | " + (f.kbps || 0) + " kbps | lag " + Math.round(lagEma) + " ms (jb " + (f.jb || 0) + ", dec " + (f.dec || 0) + ")" +
      " | drop " + (f.dropped || 0) + " | catch-ups " + catchups.length + " | " + (f.codec || "");
  }

  // ---- always fullscreen ----
  // Browsers only allow fullscreen after a user action, so we try right away (some TV browsers
  // allow it), and then on every key press, click or touch. The remote's back keys are left alone,
  // so back still leaves fullscreen; the next key press goes back into it. Installed as an app
  // (manifest display: fullscreen) or in kiosk mode the page starts fullscreen with no key press.
  var BACK_KEYS = { 8: 1, 27: 1, 461: 1, 10009: 1 }; // Backspace, Escape, webOS back, Tizen back
  var fsHint = document.getElementById("fshint");
  var hintTimer = null;

  function isFullscreen() {
    if (document.fullscreenElement || document.webkitFullscreenElement) return true;
    // installed app / kiosk / F11: the window already covers the screen
    if (window.matchMedia && window.matchMedia("(display-mode: fullscreen)").matches) return true;
    return window.innerHeight >= screen.height - 1 && window.innerWidth >= screen.width - 1;
  }

  function goFullscreen() {
    if (document.fullscreenElement || document.webkitFullscreenElement) return;
    var el = document.documentElement;
    var rf = el.requestFullscreen || el.webkitRequestFullscreen;
    if (!rf) return;
    try {
      var r = rf.call(el, { navigationUI: "hide" });
      if (r && r.catch) r.catch(function () {});
    } catch (e) {}
  }

  function showHint() {
    clearTimeout(hintTimer);
    var el = document.documentElement;
    var supported = !!(el.requestFullscreen || el.webkitRequestFullscreen);
    if (!supported || isFullscreen()) { fsHint.className = ""; return; }
    fsHint.className = "on";
    hintTimer = setTimeout(function () { fsHint.className = ""; }, 8000);
  }

  function unlockAudio() {
    if (audioUnlocked) return;
    audioUnlocked = true;
    front.muted = false;
    front.play().catch(function () {});
    soundBtn.hidden = true;
  }

  function onInteract(e) {
    if (e && e.type === "keydown" && BACK_KEYS[e.keyCode]) return;
    goFullscreen();
    unlockAudio();
  }
  document.addEventListener("keydown", onInteract, true);
  document.addEventListener("click", onInteract, true);
  document.addEventListener("pointerdown", onInteract, true);
  document.addEventListener("touchend", onInteract, true);
  document.addEventListener("fullscreenchange", showHint);
  document.addEventListener("webkitfullscreenchange", showHint);
  window.addEventListener("resize", function () { if (isFullscreen()) showHint(); });
  goFullscreen();
  setTimeout(showHint, 300);


  // ?debug: a handle for testing catch-up by hand from the console
  if (debug) {
    window.__vs = {
      catchup: startCatchup,
      state: function () {
        return { gen: cur && cur.gen, mode: cur && cur.mode, catchingUp: !!catchupTimer, next: !!nxt, lagMs: Math.round(lagEma), catchups: catchups.length, caps: myCaps };
      },
      wcFail: function () { if (cur && cur.wc) cur.wc.fallback("debug"); },
    };
  }

  // ---- what this device can decode (one-encode mode), cached per browser ----
  var myCaps = null;
  function getCaps() {
    var none = { webcodecs: false, families: {} };
    if (/[?&]transport=webrtc/.test(location.search) || !root().VSCaps || typeof root().VideoDecoder !== "function") return Promise.resolve(none);
    var key = "vs.caps.v1";
    try {
      var cached = JSON.parse(localStorage.getItem(key) || "null");
      if (cached && cached.ua === navigator.userAgent && Date.now() - cached.at < 86400000) return Promise.resolve(cached.caps);
    } catch (e) {}
    var detect = root().VSCaps.detectDecode(1920, 1080).then(function (caps) {
      try { localStorage.setItem(key, JSON.stringify({ ua: navigator.userAgent, at: Date.now(), caps: caps })); } catch (e) {}
      return caps;
    }, function () { return none; });
    // never hold up the picture for long: classic WebRTC if detection is slow
    return Promise.race([detect, new Promise(function (r) { setTimeout(function () { r(none); }, 5000); })]);
  }
  function root() { return window; }

  Promise.all([VS.getConfig(), getCaps()]).then(function (res) {
    var c = res[0];
    myCaps = res[1];
    renderCaps(myCaps);
    cfg = c;
    sig = new VS.Signal({
      id: myId,
      role: "viewer",
      getHello: function () { return { caps: myCaps }; },
      onState: function () { renderStatus(); },
      onMessage: function (m) {
        // settling: the server just restarted and doesn't know the sharer yet -> keep the current connection
        if (m.t === "welcome") { if (m.broadcaster || !m.settling) setBroadcaster(m.broadcaster); }
        else if (m.t === "broadcaster") setBroadcaster(m.id);
        else if (m.t === "signal") handleSignal(m);
      },
    });
    VS.ticker(1000, tick);
    VS.ticker(500, renderStatus);
  });
})();
