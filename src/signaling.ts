import type { ServerWebSocket, WebSocketHandler } from "bun";
import { config } from "./config";

/**
 * Signaling: a szerver csak üzeneteket továbbít, médiát soha.
 * Egyetlen globális "szoba": egy broadcaster (megosztó), akárhány néző.
 * Új megosztó claim-je azonnal átveszi a feedet ("stealing").
 */

export type WsData = { id: string | null; ip: string };
type Role = "viewer" | "sharer";
type Client = {
  id: string;
  role: Role;
  ws: ServerWebSocket<WsData> | null;
  ip: string;
  leaveTimer?: ReturnType<typeof setTimeout>;
};

const clients = new Map<string, Client>();
let broadcaster: string | null = null;

/**
 * Induláskor (újraindítás / deploy után) még nem tudjuk, ki oszt meg: a megosztó pár száz ms-on
 * belül visszacsatlakozik és visszaveszi a slotot. Addig a nézőknek nem mondjuk, hogy "nincs adás",
 * különben eldobnák a még élő P2P kapcsolatot. A türelmi idő végén tisztázzuk az állapotot.
 */
const startedAt = Date.now();
const settling = () => Date.now() - startedAt < config.sharerGraceMs;
setTimeout(() => {
  if (!broadcaster) toViewers({ t: "broadcaster", id: null });
}, config.sharerGraceMs);

const send = (c: Client | undefined, msg: unknown) => {
  if (c?.ws) c.ws.send(JSON.stringify(msg));
};
const viewers = () => [...clients.values()].filter((c) => c.role === "viewer");
const toViewers = (msg: unknown) => {
  const s = JSON.stringify(msg);
  for (const v of viewers()) v.ws?.send(s);
};

function claim(id: string) {
  const prev = broadcaster;
  if (prev && prev !== id) send(clients.get(prev), { t: "replaced", by: id });
  broadcaster = id;
  if (prev !== id) {
    console.log(`[sig] broadcaster -> ${id}${prev ? ` (átvette ${prev}-tól)` : ""}`);
    toViewers({ t: "broadcaster", id });
  }
  // Mindig elküldjük a nézőlistát, a sharer ez alapján egyezteti a PeerConnection-jeit.
  send(clients.get(id), { t: "viewers", list: viewers().map((v) => ({ id: v.id, ip: v.ip })) });
}

function release(id: string) {
  if (broadcaster !== id) return;
  broadcaster = null;
  console.log(`[sig] broadcaster -> nincs`);
  toViewers({ t: "broadcaster", id: null });
}

function onHello(ws: ServerWebSocket<WsData>, msg: any) {
  const id = String(msg.id || "").slice(0, 64);
  const role: Role = msg.role === "sharer" ? "sharer" : "viewer";
  if (!id) return ws.close(1008, "no id");

  let c = clients.get(id);
  if (c) {
    clearTimeout(c.leaveTimer);
    c.leaveTimer = undefined;
    if (c.ws && c.ws !== ws) {
      c.ws.data.id = null;
      c.ws.close(4000, "superseded");
    }
    c.ws = ws;
    c.role = role;
    c.ip = ws.data.ip;
  } else {
    c = { id, role, ws, ip: ws.data.ip };
    clients.set(id, c);
  }
  ws.data.id = id;

  if (role === "viewer") {
    send(c, { t: "welcome", id, broadcaster, settling: settling() });
    if (broadcaster) send(clients.get(broadcaster), { t: "viewer-joined", id, ip: c.ip });
  } else {
    send(c, { t: "welcome", id, broadcaster, settling: settling() });
    // Újracsatlakozó, épp megosztó sharer: ha még övé a slot (vagy szabad), folytatja.
    // Friss, el nem küldött claim (a WS még nem élt, amikor a user megnyomta) -> átveszi.
    if (msg.claim) claim(id);
    else if (msg.active) {
      if (broadcaster === id || broadcaster === null) claim(id);
      else send(c, { t: "replaced", by: broadcaster });
    }
  }
}

function onLeave(c: Client) {
  clients.delete(c.id);
  if (c.role === "viewer") {
    if (broadcaster) send(clients.get(broadcaster), { t: "viewer-left", id: c.id });
  } else {
    release(c.id);
  }
}

export const websocket: WebSocketHandler<WsData> = {
  idleTimeout: 15, // Bun magától pingel; halott socketet 15 s után eldob
  sendPings: true,
  perMessageDeflate: false, // latency > tömörítés
  message(ws, raw) {
    let msg: any;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg.t === "ping") return void ws.send('{"t":"pong"}');
    if (msg.t === "hello") return onHello(ws, msg);

    const id = ws.data.id;
    if (!id) return;
    const me = clients.get(id);
    if (!me) return;

    switch (msg.t) {
      case "claim":
        if (me.role === "sharer") claim(id);
        break;
      case "release":
        release(id);
        break;
      case "signal": {
        const to = clients.get(String(msg.to));
        // ip: a küldő szerver által látott címe – mDNS (.local) candidate-ek feloldásához
        send(to, { t: "signal", from: id, ip: me.ip, data: msg.data });
        break;
      }
      case "request-offer":
        if (broadcaster) send(clients.get(broadcaster), { t: "request-offer", from: id, ip: me.ip });
        break;
    }
  },
  close(ws) {
    const id = ws.data.id;
    if (!id) return;
    const c = clients.get(id);
    if (!c || c.ws !== ws) return;
    c.ws = null;
    // Grace: a P2P média megy tovább WS nélkül is, ne bontsunk feleslegesen.
    const grace = c.role === "sharer" ? config.sharerGraceMs : config.viewerGraceMs;
    c.leaveTimer = setTimeout(() => onLeave(c), grace);
  },
};

export function status() {
  return { broadcaster, viewers: viewers().length, clients: clients.size };
}
