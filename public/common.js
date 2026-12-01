/* Közös kliens kód (klasszikus script, ES2017 szintaxis – régi smart TV böngészőkön is fusson).
 * window.VS: Signal (WS signaling auto-reconnecttel), ticker, config, mDNS candidate fix. */
(function () {
  "use strict";
  var VS = {};

  VS.makeId = function () {
    return Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
  };

  var cfgCache = null;
  VS.getConfig = async function () {
    if (cfgCache) return cfgCache;
    for (;;) {
      try {
        var r = await fetch("/config", { cache: "no-store" });
        cfgCache = await r.json();
        return cfgCache;
      } catch (e) {
        await new Promise(function (res) { setTimeout(res, 1000); });
      }
    }
  };

  /**
   * Worker alapú ticker: háttérbe tett fülön a sima setInterval lelassul, a worker üzenet nem.
   * A megosztó oldal szinte mindig háttérben van, miközben másik ablakot oszt meg.
   */
  VS.ticker = function (ms, fn) {
    try {
      var src = "setInterval(function(){postMessage(0)}," + ms + ")";
      var w = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
      w.onmessage = fn;
      return function () { w.terminate(); };
    } catch (e) {
      var h = setInterval(fn, ms);
      return function () { clearInterval(h); };
    }
  };

  /** Signaling kliens: soha nem adja fel, backoff max 2 s, app-szintű ping a félhalott socketekre. */
  function Signal(opts) {
    this.id = opts.id;
    this.role = opts.role;
    this.getHello = opts.getHello || function () { return {}; };
    this.onMessage = opts.onMessage;
    this.onState = opts.onState || function () {};
    this.ws = null;
    this.backoff = 100;
    this.lastRx = 0;
    var self = this;
    this.connect();
    VS.ticker(1000, function () { self.tick(); });
  }
  Signal.prototype.connect = function () {
    var self = this;
    var proto = location.protocol === "https:" ? "wss" : "ws";
    var ws;
    try {
      ws = new WebSocket(proto + "://" + location.host + "/ws");
    } catch (e) {
      return this.retry();
    }
    this.ws = ws;
    ws.onopen = function () {
      self.backoff = 100;
      self.lastRx = performance.now();
      var hello = Object.assign({ t: "hello", id: self.id, role: self.role }, self.getHello());
      ws.send(JSON.stringify(hello));
      self.onState(true);
    };
    ws.onmessage = function (e) {
      self.lastRx = performance.now();
      var msg;
      try { msg = JSON.parse(e.data); } catch (err) { return; }
      if (msg.t !== "pong") self.onMessage(msg);
    };
    ws.onclose = function () {
      if (self.ws !== ws) return;
      self.ws = null;
      self.onState(false);
      self.retry();
    };
    ws.onerror = function () {};
  };
  Signal.prototype.retry = function () {
    var self = this;
    setTimeout(function () { self.connect(); }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, 2000);
  };
  Signal.prototype.tick = function () {
    var ws = this.ws;
    if (!ws || ws.readyState !== 1) return;
    if (performance.now() - this.lastRx > 6000) {
      // félhalott kapcsolat -> azonnali újracsatlakozás
      this.ws = null;
      try { ws.close(); } catch (e) {}
      this.onState(false);
      this.connect();
      return;
    }
    ws.send(JSON.stringify({ t: "ping" }));
  };
  Signal.prototype.send = function (obj) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  };
  VS.Signal = Signal;

  var PRIVATE_V4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/;
  var MDNS = / [0-9a-f-]+\.local /i;

  /**
   * Remote ICE candidate hozzáadása. A böngészők a helyi IP-t mDNS névvel (xyz.local) rejtik;
   * ha az iskolai háló blokkolja a multicastot, ez nem oldódik fel -> nincs direkt LAN kapcsolat.
   * Ezért a szerver által látott LAN IP-vel szintetizálunk egy extra host candidate-et.
   */
  VS.addRemoteCandidate = async function (pc, cand, ip) {
    if (!cand) return;
    try { await pc.addIceCandidate(cand); } catch (e) {}
    if (ip && PRIVATE_V4.test(ip) && cand.candidate && MDNS.test(cand.candidate)) {
      var c2 = Object.assign({}, cand, { candidate: cand.candidate.replace(MDNS, " " + ip + " ") });
      try { await pc.addIceCandidate(c2); } catch (e) {}
    }
  };

  VS.fmtBps = function (b) {
    if (!b && b !== 0) return "–";
    return b >= 1e6 ? (b / 1e6).toFixed(1) + " Mbps" : (b / 1e3).toFixed(0) + " kbps";
  };

  window.VS = VS;
})();
