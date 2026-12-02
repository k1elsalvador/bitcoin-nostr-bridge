import net from "node:net";
import tls from "node:tls";
import crypto from "node:crypto";
import * as btc from "bitcoinjs-lib";
import ecc from "@bitcoinerlab/secp256k1";
import { BusyTimer } from "./busyTimer.js";

btc.initEccLib(ecc);

const NETWORKS = {
  bitcoin: btc.networks.bitcoin,
  testnet: btc.networks.testnet,
  regtest: btc.networks.regtest,
};

/** Electrum protocol scripthash: byte-reversed sha256(scriptPubKey), hex. */
export function addressToScripthash(address, networkName = "bitcoin") {
  const network = NETWORKS[networkName];
  if (!network) throw new Error(`Unknown network: ${networkName}`);
  const script = btc.address.toOutputScript(address, network);
  return scriptToScripthash(script);
}

/** Same scripthash definition, from a raw scriptPubKey (Buffer or hex string). */
export function scriptToScripthash(script) {
  const buf = Buffer.isBuffer(script) ? script : Buffer.from(script, "hex");
  const hash = crypto.createHash("sha256").update(buf).digest();
  hash.reverse();
  return hash.toString("hex");
}

// Kernel keepalive probes start after this much idle time on the Fulcrum
// socket, so a dead peer is noticed even between requests.
const TCP_KEEPALIVE_IDLE_MS = 30000;

/**
 * Minimal Electrum protocol client (newline-delimited JSON-RPC over TCP/TLS).
 * Persistent connection with lazy reconnect: a dropped socket rejects all
 * in-flight requests, and the next request re-establishes the connection.
 * Connect and every request are bounded by requestTimeoutMs; a request that
 * times out also drops the socket, on the assumption that a Fulcrum which
 * has stopped answering is more likely unreachable (half-open connection
 * after a network event) than merely slow, so the next request reconnects.
 */
export class FulcrumClient {
  constructor({ host, port, tls: useTls = true, tlsRejectUnauthorized = true, requestTimeoutMs = 30000 }) {
    this.host = host;
    this.port = port;
    this.useTls = useTls;
    this.tlsRejectUnauthorized = tlsRejectUnauthorized;
    this.requestTimeoutMs = requestTimeoutMs;
    if (useTls && !tlsRejectUnauthorized) {
      console.warn(
        "[fulcrum] TLS certificate verification is DISABLED (fulcrum.tlsRejectUnauthorized: false) " +
          "— the connection to Fulcrum is vulnerable to on-path tampering. Only use this for a " +
          "self-signed cert you've verified out-of-band, on a network you trust.",
      );
    }
    this.socket = null;
    this.buffer = "";
    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer }
    this.connectPromise = null;
    this.busyTimer = new BusyTimer(); // wall-clock time waiting on Fulcrum, for per-request timing logs
  }

  connect() {
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = new Promise((resolve, reject) => {
      const opts = { host: this.host, port: this.port };
      let settled = false;
      const settle = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };
      const onConnect = () => {
        socket.setTimeout(0); // the connect bound; requests have their own
        settle();
        this.request("server.version", ["bitcoin-nostr-bridge/0.1.0", "1.4"]).catch(() => {
          // best-effort handshake; not fatal if the server skips it
        });
      };
      const socket = this.useTls
        ? tls.connect({ ...opts, rejectUnauthorized: this.tlsRejectUnauthorized }, onConnect)
        : net.connect(opts, onConnect);
      socket.setEncoding("utf8");
      socket.setKeepAlive(true, TCP_KEEPALIVE_IDLE_MS);
      socket.setTimeout(this.requestTimeoutMs, () => {
        socket.destroy(new Error(`Fulcrum connect to ${this.host}:${this.port} timed out after ${this.requestTimeoutMs}ms`));
      });
      // Permanent listener, not a once(): an 'error' with no listener after
      // connect (ECONNRESET, EPIPE...) would be thrown and take the whole
      // process down.
      socket.on("error", (err) => {
        this._teardown(err, socket);
        settle(err);
      });
      socket.on("data", (chunk) => this._onData(chunk));
      socket.on("close", () => {
        this._teardown(new Error("Fulcrum connection closed"), socket);
        settle(new Error("Fulcrum connection closed before it was established"));
      });
      this.socket = socket;
    });
    return this.connectPromise;
  }

  // Only the socket currently in use may reset the client — a late 'close'
  // from a socket already replaced must not clobber its successor.
  _teardown(err, socket = this.socket) {
    if (socket && socket !== this.socket) return;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
    this.buffer = "";
    this.socket = null;
    this.connectPromise = null;
  }

  _onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const pending = this.pending.get(msg.id);
      if (!pending) continue;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(
          new Error(typeof msg.error === "string" ? msg.error : JSON.stringify(msg.error)),
        );
      } else {
        pending.resolve(msg.result);
      }
    }
  }

  async request(method, params = []) {
    this.busyTimer.start();
    try {
      // A socket destroyed by the kernel/peer whose 'close' hasn't been
      // delivered yet must not be reused; reset now so connect() goes fresh.
      if (this.socket?.destroyed) this._teardown(new Error("Fulcrum connection lost"), this.socket);
      await this.connect();
      const id = this.nextId++;
      const payload = JSON.stringify({ id, method, params }) + "\n";
      const socket = this.socket;
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          reject(new Error(`Fulcrum ${method} timed out after ${this.requestTimeoutMs}ms`));
          // Drop the stalled socket so the next request starts clean. Reset
          // state synchronously (rejecting anything else pending on it)
          // rather than waiting for the destroyed socket's asynchronous
          // 'close' — a request issued right after must reconnect, not
          // race onto the dead socket.
          this._teardown(new Error("Fulcrum connection dropped after a request timeout"), socket);
          socket.destroy();
        }, this.requestTimeoutMs);
        this.pending.set(id, { resolve, reject, timer });
        socket.write(payload, (err) => {
          if (err && this.pending.has(id)) {
            clearTimeout(timer);
            this.pending.delete(id);
            reject(err);
          }
        });
      });
    } finally {
      this.busyTimer.end();
    }
  }

  /** [{tx_hash, height}], height <=0 means unconfirmed. */
  getHistory(scripthash) {
    return this.request("blockchain.scripthash.get_history", [scripthash]);
  }

  /** [{tx_hash, tx_pos, height, value}] */
  listUnspent(scripthash) {
    return this.request("blockchain.scripthash.listunspent", [scripthash]);
  }

  getTransaction(txid, verbose = true) {
    return this.request("blockchain.transaction.get", [txid, verbose]);
  }

  close() {
    if (this.socket) this.socket.destroy();
    this._teardown(new Error("Fulcrum client closed"));
  }
}
