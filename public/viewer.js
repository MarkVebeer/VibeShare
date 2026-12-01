/* Viewer (TV) page. Classic script, ES2017 syntax, so it runs on old smart TV browsers too.
 * Always the answerer: the sharer sends offers, we answer. Self-healing: heartbeat watchdog,
 * re-offer requests, and as a last resort a page reload. */
(function () {
  "use strict";
  var VS = window.VS;
  var myId = VS.makeId();
  var debug = /[?&]debug/.test(location.search);

  // Double-buffered video: on a feed switch the new stream only comes to the front once it plays -> no black flash
  var front = document.getElementById("va");
  var back = document.getElementById("vb");
  var waitEl = document.getElementById("wait");
  var soundBtn = document.getElementById("sound");
  var dbgEl = document.getElementById("dbg");
  if (debug) dbgEl.hidden = false;

  var cfg = null;
  var sig = null;
  var broadcaster; // undefined: not known yet, null: nobody is sharing
  var pc = null, dc = null, pcGen = null, pcFrom = null, pending = [];
  var lastAlive = performance.now(), lastReq = 0, prevIn = null;
  var audioUnlocked = false;
  var fbInfo = {};

  function now() { return performance.now(); }

  function showWaiting(on) {
    waitEl.classList.toggle("on", on);
  }

  function setBroadcaster(id) {
    if (id === broadcaster) return;
    broadcaster = id;
    lastAlive = now();
    if (!id) {
      closePc();
      clearVideo();
      showWaiting(true);
    } else if (pcFrom !== id) {
      // new sharer: drop the old connection; the last frame stays up until the new stream arrives
      closePc();
    }
  }

  function clearVideo() {
    front.srcObject = null;
    back.srcObject = null;
    soundBtn.hidden = true;
  }

  function closePc() {
    if (pc) { try { pc.close(); } catch (e) {} }
    pc = dc = pcGen = pcFrom = null;
    pending = [];
    prevIn = null;
  }

  function newPc(from, gen) {
    closePc();
    pcFrom = from;
    pcGen = gen;
    var p = (pc = new RTCPeerConnection({ iceServers: cfg.iceServers, bundlePolicy: "max-bundle", rtcpMuxPolicy: "require" }));
    try {
      dc = p.createDataChannel("ctl", { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 });
      dc.onmessage = function () { if (p === pc) lastAlive = now(); };
    } catch (e) {}
    p.ontrack = function (e) {
      // minimal jitter buffer = minimal latency
      try { e.receiver.jitterBufferTarget = 0; } catch (err) {}
      try { e.receiver.playoutDelayHint = 0; } catch (err) {}
      attach(e.streams && e.streams[0] ? e.streams[0] : new MediaStream([e.track]));
    };
    p.onicecandidate = function (e) {
      if (e.candidate && p === pc) sig.send({ t: "signal", to: from, data: { gen: gen, cand: e.candidate.toJSON() } });
    };
    p.onconnectionstatechange = function () {
      if (p !== pc) return;
      if (p.connectionState === "connected") lastAlive = now();
      if (p.connectionState === "failed") requestOffer();
    };
  }

  function attach(stream) {
    if (front.srcObject === stream) return updateSound(stream);
    if (back.srcObject !== stream) {
      back.srcObject = stream;
      back.muted = !audioUnlocked;
      var b = back;
      var swap = function () {
        b.removeEventListener("playing", swap);
        if (b !== back) return;
        b.classList.add("front");
        front.classList.remove("front");
        var old = front;
        front = b;
        back = old;
        setTimeout(function () { if (old !== front) old.srcObject = null; }, 300);
        showWaiting(false);
      };
      b.addEventListener("playing", swap);
      var pr = b.play();
      if (pr && pr.catch) pr.catch(function () {
        // autoplay refused because of audio -> retry muted
        b.muted = true;
        b.play().catch(function () {});
      });
    }
    updateSound(stream);
  }

  function updateSound(stream) {
    soundBtn.hidden = audioUnlocked || stream.getAudioTracks().length === 0;
  }

  async function handleSignal(m) {
    var d = m.data || {};
    if (m.from !== broadcaster) return;
    try {
      if (d.sdp && d.sdp.type === "offer") {
        if (!pc || pcGen !== d.gen || pcFrom !== m.from) newPc(m.from, d.gen);
        var p = pc;
        await p.setRemoteDescription(d.sdp);
        var answer = await p.createAnswer();
        await p.setLocalDescription(answer);
        if (p !== pc) return;
        sig.send({ t: "signal", to: m.from, data: { gen: d.gen, sdp: { type: "answer", sdp: p.localDescription.sdp } } });
        var q = pending;
        pending = [];
        for (var i = 0; i < q.length; i++) await VS.addRemoteCandidate(p, q[i], m.ip);
        lastAlive = now();
      } else if (d.cand) {
        if (pc && pcGen === d.gen && pc.remoteDescription) await VS.addRemoteCandidate(pc, d.cand, m.ip);
        else if (pc && pcGen === d.gen) pending.push(d.cand);
      }
    } catch (e) {
      console.warn("signal error", e);
      requestOffer();
    }
  }

  function requestOffer() {
    if (now() - lastReq < 3000) return;
    lastReq = now();
    lastAlive = now();
    sig.send({ t: "request-offer" });
  }

  // ---- watchdog + feedback to the sharer (over the P2P data channel) ----
  async function tick() {
    if (!sig) return;
    var t = now();
    if (!broadcaster) { lastAlive = t; return renderDbg(); }
    var silent = t - lastAlive;
    if (silent > 4000) requestOffer();
    // last resort: no picture for 30 s while the server is reachable -> full reload
    if (silent > 30000 && sig.ws && sig.ws.readyState === 1) location.reload();

    if (pc && pc.connectionState === "connected") {
      try {
        var stats = await pc.getStats();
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
            w: inb.frameWidth || 0,
            h: inb.frameHeight || 0,
          };
          if (pv) {
            var de = (inb.jitterBufferEmittedCount || 0) - (pv.jitterBufferEmittedCount || 0);
            if (de > 0) fb.jb = Math.round((((inb.jitterBufferDelay || 0) - (pv.jitterBufferDelay || 0)) / de) * 1000);
            var df = (inb.framesDecoded || 0) - (pv.framesDecoded || 0);
            if (df > 0) fb.dec = Math.round((((inb.totalDecodeTime || 0) - (pv.totalDecodeTime || 0)) / df) * 1000);
            if (pv.bytesReceived != null) fb.kbps = Math.round(((inb.bytesReceived - pv.bytesReceived) * 8) / ((inb.timestamp - pv.timestamp) || 1));
          }
          fb.codec = (stats.get(inb.codecId) || {}).mimeType || "";
          prevIn = inb;
          fbInfo = fb;
          if (dc && dc.readyState === "open") dc.send(JSON.stringify({ fb: fb }));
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
      " | pc: " + (pc ? pc.connectionState : "–") +
      " | " + (f.w || 0) + "×" + (f.h || 0) + " " + (f.fps || 0) + "fps" +
      " | " + (f.kbps || 0) + " kbps | jb " + (f.jb || 0) + " ms | dec " + (f.dec || 0) + " ms" +
      " | drop " + (f.dropped || 0) + " | " + (f.codec || "");
  }

  // ---- unmute / fullscreen on first interaction (the TV remote's OK is a click) ----
  function unlock() {
    audioUnlocked = true;
    front.muted = false;
    back.muted = false;
    front.play().catch(function () {});
    soundBtn.hidden = true;
    var el = document.documentElement;
    var rf = el.requestFullscreen || el.webkitRequestFullscreen;
    if (rf && !document.fullscreenElement) { try { var r = rf.call(el); if (r && r.catch) r.catch(function () {}); } catch (e) {} }
  }
  document.addEventListener("click", unlock);
  document.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.keyCode === 13) unlock(); });

  document.getElementById("share-url").textContent = location.host + "/share";

  VS.getConfig().then(function (c) {
    cfg = c;
    sig = new VS.Signal({
      id: myId,
      role: "viewer",
      onMessage: function (m) {
        // settling: the server just restarted and doesn't know the sharer yet -> keep the current connection
        if (m.t === "welcome") { if (m.broadcaster || !m.settling) setBroadcaster(m.broadcaster); }
        else if (m.t === "broadcaster") setBroadcaster(m.id);
        else if (m.t === "signal") handleSignal(m);
      },
    });
    VS.ticker(1000, tick);
  });
})();
