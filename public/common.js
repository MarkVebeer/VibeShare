/* Shared client code (classic script, ES2017 syntax, so it also runs on old smart TV browsers).
 * window.VS: t (translations), Signal (WebSocket signaling with auto-reconnect), ticker, config,
 * mDNS candidate fix. */
(function () {
  "use strict";
  var VS = {};

  /** Translated UI string. The server injects the dictionary (window.VS_I18N) into every page. */
  VS.lang = window.VS_LANG || "en";
  VS.t = function (key, vars) {
    var dict = window.VS_I18N || {};
    var s = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key;
    return String(s).replace(/\{(\w+)\}/g, function (m, k) {
      return vars && Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m;
    });
  };

  VS.makeId = function () {
    return Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
  };

  /** Sends the browser to the login page and back here afterwards. */
  VS.toLogin = function () {
    location.href = "/login?next=" + encodeURIComponent(location.pathname + location.search);
  };

  var cfgCache = null;
  VS.getConfig = async function () {
    if (cfgCache) return cfgCache;
    for (;;) {
      try {
        var r = await fetch("/config", { cache: "no-store" });
        if (r.status === 401) {
          VS.toLogin();
          return new Promise(function () {}); // the page is leaving
        }
        cfgCache = await r.json();
        return cfgCache;
      } catch (e) {
        await new Promise(function (res) { setTimeout(res, 1000); });
      }
    }
  };

  /**
   * Worker-based ticker: in a background tab a plain setInterval is throttled, worker messages are not.
   * The share page is almost always in the background while another window is being shared.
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

  /** Signaling client: never gives up, backoff capped at 2 s, app-level ping to catch half-dead sockets. */
  function Signal(opts) {
    this.id = opts.id;
    this.role = opts.role;
    this.getHello = opts.getHello || function () { return {}; };
    this.onMessage = opts.onMessage;
    this.onState = opts.onState || function () {};
    this.ws = null;
    this.backoff = 100;
    this.lastRx = 0;
    this.failures = 0; // connection attempts in a row that never opened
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
      self.failures = 0;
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
    ws.onclose = function (e) {
      if (e && e.code === 4401) return VS.toLogin(); // the session is gone
      if (self.ws !== ws) return;
      self.ws = null;
      self.onState(false);
      self.retry();
    };
    ws.onerror = function () {};
  };
  Signal.prototype.retry = function () {
    var self = this;
    // A rejected upgrade (expired session) looks like any other failure; ask /config now and then.
    if (++this.failures % 5 === 0) {
      fetch("/config", { cache: "no-store" }).then(function (r) { if (r.status === 401) VS.toLogin(); }, function () {});
    }
    setTimeout(function () { self.connect(); }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, 2000);
  };
  Signal.prototype.tick = function () {
    var ws = this.ws;
    if (!ws || ws.readyState !== 1) return;
    if (performance.now() - this.lastRx > 6000) {
      // half-dead connection -> reconnect right away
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
   * Adds a remote ICE candidate. Browsers hide local IPs behind mDNS names (xyz.local); if the
   * school network blocks multicast these never resolve -> no direct LAN connection.
   * So we also synthesize a host candidate with the LAN IP the server saw for that peer.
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
