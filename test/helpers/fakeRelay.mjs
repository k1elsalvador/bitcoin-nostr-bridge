// A minimal in-process Nostr relay with failure modes the real network
// produces, for exercising the bridge's reconnect logic without any external
// dependency. Speaks just enough of NIP-01: REQ/EOSE/EVENT/OK/CLOSE/CLOSED.
import net from "node:net";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { matchFilters } from "nostr-tools/filter";

export class FakeRelay {
  constructor() {
    this.wss = null;
    this.port = 0;
    this.clients = new Set();
    this.events = [];
    this.frozen = false;
    this.connectionsAccepted = 0;
  }

  get url() {
    return `ws://127.0.0.1:${this.port}`;
  }

  async start(port = 0) {
    this.wss = new WebSocketServer({ port, host: "127.0.0.1" });
    await once(this.wss, "listening");
    this.port = this.wss.address().port;
    this.wss.on("connection", (ws, req) => {
      this.connectionsAccepted += 1;
      const client = { ws, socket: req.socket, subs: new Map() };
      this.clients.add(client);
      ws.on("message", (data) => this._handle(client, data));
      ws.on("close", () => this.clients.delete(client));
      ws.on("error", () => {});
    });
  }

  _handle(client, data) {
    if (this.frozen) return;
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    switch (msg[0]) {
      case "REQ": {
        const [, id, ...filters] = msg;
        client.subs.set(id, filters);
        for (const ev of this.events) {
          if (matchFilters(filters, ev)) client.ws.send(JSON.stringify(["EVENT", id, ev]));
        }
        client.ws.send(JSON.stringify(["EOSE", id]));
        break;
      }
      case "CLOSE":
        client.subs.delete(msg[1]);
        break;
      case "EVENT": {
        const ev = msg[1];
        this.events.push(ev);
        client.ws.send(JSON.stringify(["OK", ev.id, true, ""]));
        for (const c of this.clients) {
          for (const [id, filters] of c.subs) {
            if (matchFilters(filters, ev)) c.ws.send(JSON.stringify(["EVENT", id, ev]));
          }
        }
        break;
      }
      default:
        break;
    }
  }

  /** Number of currently open client connections. */
  get connectionCount() {
    return this.clients.size;
  }

  /**
   * Simulate the network path dying under every current connection: the
   * relay stops reading from each socket (so no pong, no close handshake,
   * nothing) while the TCP connection itself stays established from the
   * client's point of view. This is what an ISP outage / NAT state loss
   * looks like to the bridge.
   */
  freeze() {
    this.frozen = true;
    for (const c of this.clients) c.socket.pause();
  }

  /** Back to normal for new connections (frozen sockets stay dead). */
  thaw() {
    this.frozen = false;
  }

  /** Relay restarts: every connection is torn down abruptly. */
  kick() {
    for (const c of this.clients) c.ws.terminate();
  }

  /** Relay drops every subscription but keeps the connections (NIP-01 CLOSED). */
  closeSubscriptions(reason = "error: too many subscriptions") {
    for (const c of this.clients) {
      for (const id of [...c.subs.keys()]) {
        c.subs.delete(id);
        c.ws.send(JSON.stringify(["CLOSED", id, reason]));
      }
    }
  }

  /** Relay goes away entirely: connections refused until start() again. */
  async stop() {
    for (const c of this.clients) c.socket.destroy();
    this.clients.clear();
    if (this.wss) {
      await new Promise((resolve) => this.wss.close(resolve));
      this.wss = null;
    }
  }
}

/**
 * A TCP listener that accepts connections and never says anything — a relay
 * (or middlebox) that completes TCP but never finishes the WebSocket
 * handshake. Tracks whether each accepted socket is later closed by the
 * client, i.e. whether the connect attempt was actually abandoned rather
 * than leaked.
 */
export class HangingServer {
  constructor() {
    this.server = null;
    this.port = 0;
    this.accepted = 0;
    this.closedByPeer = 0;
  }

  async start(port) {
    this.server = net.createServer((socket) => {
      this.accepted += 1;
      // Never answer, but do read: a Node socket with no reader never
      // consumes the peer's FIN, so it would never emit 'close' and this
      // helper couldn't tell an abandoned connect from a leaked one.
      socket.resume();
      socket.on("close", () => {
        this.closedByPeer += 1;
      });
      socket.on("error", () => {});
    });
    this.server.listen(port, "127.0.0.1");
    await once(this.server, "listening");
    this.port = this.server.address().port;
  }

  async stop() {
    await new Promise((resolve) => this.server.close(resolve));
  }
}
