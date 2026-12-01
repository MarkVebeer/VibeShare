import type { ServerWebSocket, WebSocketHandler } from "bun";
import { config } from "./config";

/**
 * Signaling: the server only relays messages, never media.
 * One global "room": one broadcaster (sharer) and any number of viewers.
 * A new sharer's claim takes over the feed immediately.
 */

/** signedIn: the upgrade request carried a valid session (always true when login is off). */
export type WsData = { id: string | null; ip: string; signedIn: boolean };
type Role = "viewer" | "sharer";
type Client = {
  id: string;
  role: Role;
  ws: ServerWebSocket<WsData> | null;
  ip: string;
  /** A viewer's video decoding capabilities (one-encode mode); relayed to the sharer as is. */
  caps?: unknown;
  leaveTimer?: ReturnType<typeof setTimeout>;
};

/** Accepts a small caps object from a viewer; anything big or odd is dropped. */
function sanitizeCaps(caps: unknown): unknown {
  if (!caps || typeof caps !== "object") return undefined;
  try {
    return JSON.stringify(caps).length <= 4096 ? caps : undefined;
  } catch {
    return undefined;
  }
}

const clients = new Map<string, Client>();
let broadcaster: string | null = null;

/**
 * Right after a start (restart or deploy) we don't know who is sharing yet: the sharer reconnects
 * within a few hundred ms and reclaims the slot. Until then viewers are not told "nothing is on",
 * or they would drop P2P links that are still alive. The state is settled when the grace period ends.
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
    console.log(`[sig] broadcaster -> ${id}${prev ? ` (took over from ${prev})` : ""}`);
    toViewers({ t: "broadcaster", id });
  }
  // Always send the viewer list; the sharer reconciles its peer connections against it.
  send(clients.get(id), { t: "viewers", list: viewers().map((v) => ({ id: v.id, ip: v.ip, caps: v.caps })) });
}

function release(id: string) {
  if (broadcaster !== id) return;
  broadcaster = null;
  console.log(`[sig] broadcaster -> none`);
  toViewers({ t: "broadcaster", id: null });
}

function onHello(ws: ServerWebSocket<WsData>, msg: any) {
  const id = String(msg.id || "").slice(0, 64);
  const role: Role = msg.role === "sharer" ? "sharer" : "viewer";
  if (!id) return ws.close(1008, "no id");
  // Only a signed-in client may share (matters when login protects the share page only).
  if (role === "sharer" && !ws.data.signedIn) return ws.close(4401, "login required");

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
  if (role === "viewer" && msg.caps !== undefined) c.caps = sanitizeCaps(msg.caps);

  if (role === "viewer") {
    send(c, { t: "welcome", id, broadcaster, settling: settling() });
    if (broadcaster) send(clients.get(broadcaster), { t: "viewer-joined", id, ip: c.ip, caps: c.caps });
  } else {
    send(c, { t: "welcome", id, broadcaster, settling: settling() });
    // A fresh claim that couldn't be sent (the socket wasn't open when the user pressed start) takes over.
    // A reconnecting sharer that is still sharing resumes if the slot is still its own, or free.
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
  idleTimeout: 15, // Bun pings on its own and drops a dead socket after 15 s
  sendPings: true,
  perMessageDeflate: false, // latency over compression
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
        // ip: the sender's address as the server sees it, used to resolve mDNS (.local) candidates
        send(to, { t: "signal", from: id, ip: me.ip, data: msg.data });
        break;
      }
      case "request-offer":
        if (broadcaster) send(clients.get(broadcaster), { t: "request-offer", from: id, ip: me.ip, caps: me.caps, catchup: !!msg.catchup });
        break;
    }
  },
  close(ws) {
    const id = ws.data.id;
    if (!id) return;
    const c = clients.get(id);
    if (!c || c.ws !== ws) return;
    c.ws = null;
    // Grace period: P2P media keeps flowing without the socket, so don't tear anything down early.
    const grace = c.role === "sharer" ? config.sharerGraceMs : config.viewerGraceMs;
    c.leaveTimer = setTimeout(() => onLeave(c), grace);
  },
};

export function status() {
  return { broadcaster, viewers: viewers().length, clients: clients.size };
}
