import WebSocket from "ws";
import { Relay } from "nostr-tools/relay";
import { finalizeEvent } from "nostr-tools/pure";
import { nip44 } from "nostr-tools";

import { methods } from "./methods/index.js";
import { logIncoming, logDropped, logResult, logConnectionChange } from "./log.js";

const PROTOCOL_VERSION = 1;

// Budget for the *plaintext* reply envelope, well under NIP-44's 65,535-byte
// ceiling to leave headroom for NIP-44 padding/base64 inflation (~1.4x) plus
// the outer signed event's own tags/sig/pubkey overhead — a relay rejecting
// an oversized published event ("event too large") is a silent failure from
// the requester's point of view (no reply is possible once that happens), so
// this has to be enforced before publishing, not just under NIP-44's own cap.
const REPLY_PLAINTEXT_BUDGET = 35000;

// How far event.created_at may drift from "now" (either direction, to allow
// for clock skew) before a query is rejected as stale — the actual replay
// defense; see handleQueryEvent. Well under the 15-minute NIP-40 expiration
// tag both sides set, so this never rejects a legitimately fresh query.
const FRESHNESS_WINDOW_SECONDS = 300;

// ---------------------------------------------------------------------------
// Relay connectivity. The bridge owns each relay connection's whole lifecycle
// itself (one nostr-tools Relay per URL, re-created from scratch on any
// failure) rather than leaning on SimplePool's built-in reconnect. That
// decision comes out of a real production incident: after an ISP outage the
// process sat "connected" to every relay for hours, answering nothing, with
// no reconnect attempt and nothing in the log. What happened:
//
//  * Nothing probed the connection. nostr-tools only sends WebSocket pings if
//    enablePing is on (it wasn't), and an idle subscription never sends
//    anything, so when the router/CGNAT dropped its connection state the
//    socket became half-open: the kernel still considered it established,
//    relay.connected stayed true, no close event ever fired — and the
//    library's reconnect only runs on a close. Pings are on now (29s period,
//    20s pong timeout → a dead path is detected in well under two minutes),
//    with kernel TCP keepalive and a no-traffic watchdog as backstops.
//  * SimplePool's own reconnect calls connect() with no timeout, and `ws`
//    has no handshake timeout by default, so a relay (or middlebox) that
//    accepts TCP but never completes the upgrade pins the connection in
//    "connecting" forever. Every connect here is bounded, at both layers.
//  * SimplePool's bookkeeping races under failure (a publish during backoff
//    opens a parallel connect; a dead relay's 20s idle timer deletes whatever
//    relay object currently sits in the pool map), leaving "ghost" relays
//    that work but that the pool no longer knows about. Owning the state
//    directly removes that whole class of problem: for each URL there is
//    exactly one relay object, or a pending reconnect timer, never both.
// ---------------------------------------------------------------------------

// Bound on TCP + TLS + WebSocket upgrade, enforced by nostr-tools' connect().
const CONNECT_TIMEOUT_MS = 15000;
// Same bound enforced by `ws` itself, slightly tighter: when ws times out it
// destroys the socket, whereas nostr-tools' own timeout path only detaches
// its handlers and would otherwise leak a socket that completes later.
const HANDSHAKE_TIMEOUT_MS = 12000;
// How long `ws` waits for the peer to answer our close frame before it
// destroys the socket outright. This is on the half-open detection path
// (ping → no pong → close → wait → destroy → reconnect), and a peer that
// hasn't acknowledged a close in 10s isn't going to. ws defaults to 30s.
const CLOSE_TIMEOUT_MS = 10000;
// Kernel-level keepalive on the relay socket: detects a dead peer even if
// nothing above it is sending, and keeps NAT mappings warm on quiet links.
const TCP_KEEPALIVE_IDLE_MS = 30000;
// Reconnect schedule after any failure. Capped at 60s so a relay that comes
// back is picked up within a minute, indefinitely.
const RECONNECT_BACKOFF_MS = [5000, 10000, 30000, 60000];
// A healthy connection sees at least a pong every ~29s. A socket still
// reported open with no frame of any kind for this long is half-open in a
// way the ping/pong path somehow missed — tear it down regardless.
// (config relayHealth.inactivityResetSeconds overrides.)
const DEFAULT_INACTIVITY_RESET_MS = 180000;
const HEALTH_CHECK_MS = 10000;

// The WebSocket class handed to nostr-tools: a plain `ws` client with the
// connect-time safety net and the activity bookkeeping the watchdog reads.
class BridgeWebSocket extends WebSocket {
  constructor(url) {
    super(url, { handshakeTimeout: HANDSHAKE_TIMEOUT_MS, closeTimeout: CLOSE_TIMEOUT_MS });
    this.lastActivityAt = Date.now();
    const touch = () => {
      this.lastActivityAt = Date.now();
    };
    this.on("open", touch);
    this.on("message", touch);
    this.on("ping", touch);
    this.on("pong", touch);
    this.on("upgrade", (res) => {
      res.socket?.setKeepAlive?.(true, TCP_KEEPALIVE_IDLE_MS);
    });
    // Two jobs. nostr-tools detaches its own onerror handler the moment it
    // gives up on a socket; if that socket then errors anyway (e.g. we abort
    // a handshake still in flight during teardown), an 'error' with no
    // listener would be thrown and take the process down. And the library
    // reports every connect failure as the bare string "connection failed",
    // so the actual cause (ECONNREFUSED, ENOTFOUND, handshake timeout, HTTP
    // 503...) is only available here, for the DOWN log line.
    this.lastError = null;
    this.on("error", (err) => {
      this.lastError = err;
    });
  }
}

export function startBridge(config, deps, { onAllRelaysDown } = {}) {
  const { relays, identity, trust, kinds, expirationSeconds, relayHealth } = config;
  const seenEventIds = new Set();

  function isTrusted(pubkey) {
    return trust.mode === "open" || trust.trustedPubkeys.has(pubkey);
  }

  async function buildReply(query, envelopeBody) {
    const envelope = { v: PROTOCOL_VERSION, id: query.id, ...envelopeBody };
    const content = JSON.stringify(envelope);
    if (Buffer.byteLength(content, "utf8") <= REPLY_PLAINTEXT_BUDGET) {
      return content;
    }

    // A result too large to fit gets an honest error, never a silently
    // truncated ok:true — a caller summing e.g. UTXO values for a balance
    // has no way to tell a truncated array from a complete one, so shrinking
    // it and still reporting success risks silently under-reporting funds.
    return JSON.stringify({
      v: PROTOCOL_VERSION,
      id: query.id,
      ok: false,
      error: "Result too large to deliver over Nostr in one reply",
    });
  }

  // Per-relay connection state. Invariant: for each URL, at most one of
  // `relay` (a live or connecting Relay) and `timer` (a pending reconnect)
  // is set, and `teardown` is set exactly when `relay` is.
  const states = new Map();
  for (const url of relays) {
    states.set(url, { relay: null, sub: null, teardown: null, timer: null, attempt: 0, everConnected: false });
  }
  let stopping = false;
  let lastAnyConnectedAt = Date.now();
  let allDownReported = false;

  // Publish only to relays we currently hold an open connection to. A relay
  // we can't reach is one the requester can't reach through us either, and
  // trying to connect on demand here is exactly what used to open parallel
  // connections behind the reconnect loop's back. Each publish is bounded by
  // nostr-tools' own publishTimeout (4.4s) waiting for the relay's OK.
  function publishToConnected(event) {
    return Promise.allSettled(
      relays.map((url) => {
        const relay = states.get(url).relay;
        if (!relay?.connected) return Promise.reject(new Error(`${url}: not connected`));
        return relay.publish(event);
      }),
    );
  }

  async function handleQueryEvent(event) {
    // Real replay defense: reject anything outside a tight freshness window,
    // regardless of the dedup cache below. Matters most in "allowlist" mode —
    // without this, a relay that doesn't honor the NIP-40 expiration tag (or
    // one an attacker controls) could replay an old *trusted* client's signed
    // event well after the dedup cache below has cycled and forgotten it,
    // getting a privileged command reprocessed without the trusted party's
    // key. event.created_at is available unencrypted, so this is checked
    // before spending any time on decryption.
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - event.created_at) > FRESHNESS_WINDOW_SECONDS) {
      logDropped({ pubkey: event.pubkey, reason: "stale event (outside freshness window)" });
      return;
    }

    if (seenEventIds.has(event.id)) return;
    seenEventIds.add(event.id);
    if (seenEventIds.size > 10000) {
      // cheap de-dup for normal relay-reconnect redelivery within the
      // freshness window above; not itself the replay-security boundary
      seenEventIds.clear();
    }

    if (!isTrusted(event.pubkey)) {
      logDropped({ pubkey: event.pubkey, reason: "untrusted pubkey" });
      return; // silent drop (no reply), matches the config protocol
    }

    const conversationKey = nip44.getConversationKey(identity.secretKey, event.pubkey);

    let plaintext;
    try {
      plaintext = nip44.decrypt(event.content, conversationKey);
    } catch {
      logDropped({ pubkey: event.pubkey, reason: "undecryptable content" });
      return;
    }

    let query;
    try {
      query = JSON.parse(plaintext);
    } catch {
      logDropped({ pubkey: event.pubkey, reason: "content is not valid JSON" });
      return;
    }

    if (typeof query.method !== "string" || typeof query.id !== "string") {
      logDropped({ pubkey: event.pubkey, reason: "not a valid query envelope" });
      return;
    }

    logIncoming({ id: query.id, method: query.method, pubkey: event.pubkey });
    const t0 = Date.now();
    const fulcrumMsBefore = deps.fulcrum?.busyTimer?.totalBusyMs ?? 0;
    const coreMsBefore = deps.bitcoinRpc?.busyTimer?.totalBusyMs ?? 0;

    let ok = false;
    let errorMessage;
    let replyContent;

    const queryVersion = query.v ?? PROTOCOL_VERSION;
    if (queryVersion !== PROTOCOL_VERSION) {
      errorMessage = `Unsupported protocol version: ${queryVersion}`;
      replyContent = await buildReply(query, { ok: false, error: errorMessage });
    } else {
      const handler = methods[query.method];
      if (!handler) {
        errorMessage = "Unknown method";
        replyContent = await buildReply(query, { ok: false, error: errorMessage });
      } else {
        try {
          const result = await handler(deps, query.params ?? {});
          ok = true;
          replyContent = await buildReply(query, { ok: true, result });
        } catch (err) {
          errorMessage = err.message;
          replyContent = await buildReply(query, { ok: false, error: errorMessage });
        }
      }
    }
    const backendMs = Date.now() - t0;
    const fulcrumMs = (deps.fulcrum?.busyTimer?.totalBusyMs ?? 0) - fulcrumMsBefore;
    const coreMs = (deps.bitcoinRpc?.busyTimer?.totalBusyMs ?? 0) - coreMsBefore;

    let encryptedContent;
    try {
      encryptedContent = nip44.encrypt(replyContent, conversationKey);
    } catch (err) {
      ok = false;
      errorMessage = `Response too large to encrypt (${err.message})`;
      const fallback = await buildReply(query, { ok: false, error: errorMessage });
      encryptedContent = nip44.encrypt(fallback, conversationKey);
    }

    const now = Math.floor(Date.now() / 1000);
    const replyTemplate = {
      kind: kinds.reply,
      created_at: now,
      tags: [
        ["p", event.pubkey],
        ["e", event.id],
        ["expiration", String(now + expirationSeconds)],
      ],
      content: encryptedContent,
    };
    const signedReply = finalizeEvent(replyTemplate, identity.secretKey);

    const publishStart = Date.now();
    const results = await publishToConnected(signedReply);
    const publishMs = Date.now() - publishStart;
    const failures = results.filter((r) => r.status === "rejected");
    if (failures.length === results.length) {
      ok = false;
      errorMessage = errorMessage ?? "failed to publish reply to any relay";
      console.error(
        `[bridge] failed to publish reply for query ${query.id} to any relay:`,
        failures.map((f) => f.reason?.message ?? String(f.reason)),
      );
    }

    logResult({
      id: query.id,
      method: query.method,
      pubkey: event.pubkey,
      ok,
      fulcrumMs,
      coreMs,
      backendMs,
      publishMs,
      totalMs: Date.now() - t0,
      error: errorMessage,
    });
  }

  function scheduleReconnect(url, reason) {
    const st = states.get(url);
    if (stopping || st.timer) return;
    const delay = RECONNECT_BACKOFF_MS[Math.min(st.attempt, RECONNECT_BACKOFF_MS.length - 1)];
    st.attempt += 1;
    logConnectionChange({
      url,
      connected: false,
      note: `${reason} — reconnecting in ${delay / 1000}s (attempt ${st.attempt})`,
    });
    st.timer = setTimeout(() => {
      st.timer = null;
      connectRelay(url);
    }, delay);
  }

  function connectRelay(url) {
    const st = states.get(url);
    const relay = new Relay(url, { websocketImplementation: BridgeWebSocket, enablePing: true });
    let sub = null;

    // Idempotent: every failure path (connect rejected, socket closed, relay
    // sent CLOSED, watchdog reset) funnels here, and several of them fire
    // together for one underlying event. Only the first one for this relay
    // object does anything; it also detaches the library's callbacks before
    // closing so the close itself can't re-enter.
    const teardown = (reason) => {
      if (st.relay !== relay) return;
      st.relay = null;
      st.sub = null;
      st.teardown = null;
      relay.onclose = null;
      if (sub) sub.onclose = null;
      try {
        relay.close();
      } catch {
        // already closed
      }
      scheduleReconnect(url, reason);
    };

    st.relay = relay;
    st.teardown = teardown;
    // The library fires relay.onclose for a failed connect too (before the
    // connect promise rejects), so distinguish the two here.
    let connectedOnce = false;
    const connectFailure = (fallback) =>
      `connect failed (${relay.ws?.lastError?.message ?? fallback ?? "no response"})`;
    relay.onclose = () => teardown(connectedOnce ? "connection closed" : connectFailure());

    // On the very first connect, only queries from now on; on every
    // reconnect, look back over the freshness window so queries sent while
    // we were deaf still get answered if they're within it (seenEventIds
    // keeps anything already handled from being answered twice).
    const since = Math.floor(Date.now() / 1000) - (st.everConnected ? FRESHNESS_WINDOW_SECONDS : 0);

    relay
      .connect({ timeout: CONNECT_TIMEOUT_MS })
      .then(() => {
        if (st.relay !== relay) return; // closed between resolve and here
        connectedOnce = true;
        sub = relay.subscribe([{ kinds: [kinds.query], "#p": [identity.pubkeyHex], since }], {
          onevent: (event) => {
            handleQueryEvent(event).catch((err) => {
              console.error("[bridge] unhandled error processing query event:", err);
            });
          },
          oneose: () => {
            // The relay acknowledged the REQ on a live connection: the
            // backoff ladder starts over for this relay.
            if (st.relay === relay && relay.connected) st.attempt = 0;
          },
          onclose: (reason) => teardown(`subscription closed by relay (${reason})`),
        });
        st.sub = sub;
        st.everConnected = true;
        lastAnyConnectedAt = Date.now();
        logConnectionChange({ url, connected: true, note: "connected, subscribed" });
      })
      .catch((err) => teardown(connectFailure(err?.message ?? String(err))));
  }

  for (const url of relays) connectRelay(url);

  // Backstops behind the library's ping/pong: catch a socket that is still
  // reported open but has gone silent, and — as a last resort against any
  // stuck state this code hasn't anticipated — hand off to the caller once
  // no relay has been reachable for a long time, so the service supervisor
  // can restart the process from scratch.
  const allDownLimitMs = (relayHealth?.restartIfAllDownMinutes ?? 0) * 60000;
  const inactivityResetMs = relayHealth?.inactivityResetSeconds
    ? relayHealth.inactivityResetSeconds * 1000
    : DEFAULT_INACTIVITY_RESET_MS;
  const healthTimer = setInterval(() => {
    const now = Date.now();
    let anyConnected = false;
    for (const [, st] of states) {
      const relay = st.relay;
      if (!relay?.connected) continue;
      anyConnected = true;
      const last = relay.ws?.lastActivityAt;
      if (last && now - last > inactivityResetMs) {
        st.teardown?.(`no traffic for ${Math.round((now - last) / 1000)}s on a socket still reported open`);
      }
    }
    if (anyConnected) {
      lastAnyConnectedAt = now;
    } else if (allDownLimitMs > 0 && !allDownReported && now - lastAnyConnectedAt > allDownLimitMs) {
      allDownReported = true;
      onAllRelaysDown?.(now - lastAnyConnectedAt);
    }
  }, HEALTH_CHECK_MS);

  console.log(
    `[bridge] listening as ${identity.npub} on kind ${kinds.query} across ${relays.length} relay(s): ${relays.join(", ")}`,
  );

  return {
    /** url -> true if a live subscription is currently held on that relay. */
    connectionStatus() {
      const status = new Map();
      for (const [url, st] of states) status.set(url, Boolean(st.relay?.connected && st.sub));
      return status;
    },
    stop() {
      stopping = true;
      clearInterval(healthTimer);
      for (const st of states.values()) {
        if (st.timer) clearTimeout(st.timer);
        st.timer = null;
        const relay = st.relay;
        if (!relay) continue;
        relay.onclose = null;
        if (st.sub) st.sub.onclose = null;
        st.relay = null;
        st.sub = null;
        st.teardown = null;
        try {
          relay.close();
        } catch {
          // already closed
        }
      }
    },
  };
}
