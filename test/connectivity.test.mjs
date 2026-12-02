// Relay connectivity / reconnection behaviour of the bridge, end to end
// against an in-process fake relay (test/helpers/fakeRelay.mjs). Slow by
// nature — the half-open test has to wait out the real ping/pong/close
// timers — so it's not part of any default `npm test`; run it on purpose:
//
//   node --test test/connectivity.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { nip19, nip44 } from "nostr-tools";

import { startBridge } from "../src/bridge.js";
import { deriveIdentity } from "../src/identity.js";
import { FakeRelay, HangingServer } from "./helpers/fakeRelay.mjs";

const KINDS = { query: 3920, reply: 3921 };

function makeConfig(relayUrls, relayHealth = {}) {
  return {
    relays: relayUrls,
    identity: deriveIdentity(nip19.nsecEncode(generateSecretKey())),
    trust: { mode: "open", trustedPubkeys: new Set() },
    kinds: KINDS,
    expirationSeconds: 900,
    relayHealth: { restartIfAllDownMinutes: 0, inactivityResetSeconds: 180, ...relayHealth },
  };
}

// Just enough backend for chain.fee.recommended to succeed.
const deps = {
  bitcoinRpc: {
    busyTimer: { totalBusyMs: 0 },
    estimateSmartFee: async () => ({ feerate: 0.00002 }),
    getMempoolInfo: async () => ({ mempoolminfee: 0.00001 }),
  },
  fulcrum: { busyTimer: { totalBusyMs: 0 } },
  confTargets: { fastestFee: 2, halfHourFee: 3, hourFee: 6, economyFee: 144 },
  estimateMode: "ECONOMICAL",
  floorSatVb: 1,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(200);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for: ${what}`);
}

const isUp = (bridge, url) => bridge.connectionStatus().get(url) === true;

/** Act as a kiosk: send a query via the relay, return the decrypted reply. */
async function roundTrip(relayUrl, bridgeIdentity, timeoutMs = 8000) {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  const convKey = nip44.getConversationKey(sk, bridgeIdentity.pubkeyHex);
  const queryId = `q-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const now = Math.floor(Date.now() / 1000);
  const query = finalizeEvent(
    {
      kind: KINDS.query,
      created_at: now,
      tags: [["p", bridgeIdentity.pubkeyHex], ["expiration", String(now + 900)]],
      content: nip44.encrypt(JSON.stringify({ v: 1, id: queryId, method: "chain.fee.recommended", params: {} }), convKey),
    },
    sk,
  );

  const ws = new WebSocket(relayUrl);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no reply to ${queryId} within ${timeoutMs}ms`)), timeoutMs);
      ws.on("error", reject);
      ws.on("open", () => {
        ws.send(JSON.stringify(["REQ", "replies", { kinds: [KINDS.reply], "#p": [pk], since: now - 5 }]));
        ws.send(JSON.stringify(["EVENT", query]));
      });
      ws.on("message", (data) => {
        const msg = JSON.parse(data.toString());
        if (msg[0] !== "EVENT") return;
        const reply = JSON.parse(nip44.decrypt(msg[2].content, convKey));
        if (reply.id !== queryId) return;
        clearTimeout(timer);
        resolve(reply);
      });
    });
  } finally {
    ws.close();
  }
}

// Capture the bridge's UP/DOWN lines so tests can assert on reasons.
const logLines = [];
const realLog = console.log;
before(() => {
  console.log = (...args) => {
    logLines.push(args.join(" "));
    realLog(...args);
  };
});
after(() => {
  console.log = realLog;
});
const downLinesSince = (n) => logLines.slice(n).filter((l) => l.includes("DOWN"));

const relay = new FakeRelay();
let config;
let bridge;

before(async () => {
  await relay.start();
  config = makeConfig([relay.url]);
  bridge = startBridge(config, deps);
});
after(async () => {
  bridge?.stop();
  await relay.stop();
});

test("connects, subscribes and answers a query over a healthy relay", async () => {
  await waitFor(() => isUp(bridge, relay.url), 5000, "initial connect");
  const reply = await roundTrip(relay.url, config.identity);
  assert.equal(reply.ok, true);
  assert.equal(typeof reply.result.fastestFee, "number");
});

test("detects a half-open connection (dead network path) via ping/pong and reconnects", { timeout: 120_000 }, async () => {
  // The relay stops reading: no pongs, no close handshake, TCP still "up".
  // Expected path: 29s ping period + 20s pong timeout + 10s close timeout,
  // then a 5s reconnect — comfortably inside 90s.
  const mark = logLines.length;
  relay.freeze();
  await waitFor(() => !isUp(bridge, relay.url), 75_000, "half-open socket to be torn down");
  relay.thaw();
  await waitFor(() => isUp(bridge, relay.url), 15_000, "reconnect after half-open");
  assert.ok(downLinesSince(mark).some((l) => /connection closed/.test(l)), "logged the close");
  const reply = await roundTrip(relay.url, config.identity);
  assert.equal(reply.ok, true);
});

test("reconnects after the relay drops the socket", { timeout: 30_000 }, async () => {
  relay.kick();
  await waitFor(() => !isUp(bridge, relay.url), 3000, "kick noticed");
  await waitFor(() => isUp(bridge, relay.url), 12_000, "reconnect after kick");
  const reply = await roundTrip(relay.url, config.identity);
  assert.equal(reply.ok, true);
});

test("resubscribes when the relay CLOSEs the subscription", { timeout: 30_000 }, async () => {
  const mark = logLines.length;
  relay.closeSubscriptions();
  await waitFor(() => !isUp(bridge, relay.url), 3000, "CLOSED noticed");
  await waitFor(() => isUp(bridge, relay.url), 12_000, "resubscribe after CLOSED");
  assert.ok(downLinesSince(mark).some((l) => /subscription closed by relay/.test(l)));
  const reply = await roundTrip(relay.url, config.identity);
  assert.equal(reply.ok, true);
});

test("keeps retrying while the relay is unreachable and recovers when it returns", { timeout: 60_000 }, async () => {
  const r = new FakeRelay();
  await r.start();
  const cfg = makeConfig([r.url]);
  const b = startBridge(cfg, deps);
  try {
    await waitFor(() => isUp(b, r.url), 5000, "initial connect");
    const port = r.port;
    const mark = logLines.length;
    await r.stop();
    await waitFor(() => !isUp(b, r.url), 3000, "outage noticed");
    await sleep(12_000); // through at least two refused attempts (5s, 10s)
    const failed = downLinesSince(mark).filter((l) => /connect failed \(connect ECONNREFUSED/.test(l));
    assert.ok(failed.length >= 1, `logged refused attempts with the real error, got: ${downLinesSince(mark).join(" | ")}`);
    assert.equal(isUp(b, r.url), false);
    await r.start(port);
    await waitFor(() => isUp(b, r.url), 35_000, "reconnect after outage");
    const reply = await roundTrip(r.url, cfg.identity);
    assert.equal(reply.ok, true);
  } finally {
    b.stop();
    await r.stop();
  }
});

test("abandons a handshake that never completes instead of hanging on it", { timeout: 90_000 }, async () => {
  const r = new FakeRelay();
  await r.start();
  const cfg = makeConfig([r.url]);
  const b = startBridge(cfg, deps);
  const hang = new HangingServer();
  try {
    await waitFor(() => isUp(b, r.url), 5000, "initial connect");
    const port = r.port;
    await r.stop();
    await waitFor(() => !isUp(b, r.url), 3000, "outage noticed");
    await hang.start(port);
    const mark = logLines.length;
    await waitFor(() => hang.accepted >= 1, 10_000, "bridge to attempt a connect (5s backoff)");
    // 12s ws handshake timeout, then the attempt must be abandoned AND the
    // socket actually closed (not leaked).
    const t0 = Date.now();
    await waitFor(() => hang.closedByPeer >= 1, 20_000, "hung connect to be abandoned and its socket closed");
    assert.ok(Date.now() - t0 < 16_000, "abandoned on the 12s handshake timeout");
    await waitFor(() => downLinesSince(mark).some((l) => /connect failed \(Opening handshake has timed out\)/.test(l)), 2000, "DOWN line with the handshake timeout reason");
    await hang.stop();
    await r.start(port);
    await waitFor(() => isUp(b, r.url), 35_000, "reconnect after hung handshake");
    const reply = await roundTrip(r.url, cfg.identity);
    assert.equal(reply.ok, true);
  } finally {
    b.stop();
    await hang.stop().catch(() => {});
    await r.stop();
  }
});

test("inactivity watchdog resets a silent socket even if ping/pong were to miss it", { timeout: 60_000 }, async () => {
  const r2 = new FakeRelay();
  await r2.start();
  const cfg2 = makeConfig([r2.url], { inactivityResetSeconds: 12 });
  const b2 = startBridge(cfg2, deps);
  try {
    await waitFor(() => isUp(b2, r2.url), 5000, "b2 initial connect");
    const mark = logLines.length;
    r2.freeze();
    // Ping path alone would need ~59s; the 12s inactivity guard (checked
    // every 10s) must get there first.
    await waitFor(() => downLinesSince(mark).some((l) => /no traffic for/.test(l)), 30_000, "inactivity reset");
    r2.thaw();
    await waitFor(() => isUp(b2, r2.url), 15_000, "reconnect after inactivity reset");
  } finally {
    b2.stop();
    await r2.stop();
  }
});

test("reports a prolonged all-relays-down condition to the caller", { timeout: 60_000 }, async () => {
  const r3 = new FakeRelay();
  await r3.start();
  let reported = null;
  const b3 = startBridge(makeConfig([r3.url], { restartIfAllDownMinutes: 0.25 }), deps, {
    onAllRelaysDown: (ms) => {
      reported = ms;
    },
  });
  try {
    await waitFor(() => isUp(b3, r3.url), 5000, "b3 initial connect");
    await r3.stop();
    await waitFor(() => reported !== null, 40_000, "all-down callback (15s limit + 10s check granularity)");
    assert.ok(reported >= 15_000);
  } finally {
    b3.stop();
  }
});

test("stop() releases every connection and timer", async () => {
  bridge.stop();
  await waitFor(() => relay.connectionCount === 0, 5000, "bridge connection closed on the relay side");
  bridge = null;
  // If anything were still scheduled, node --test would hang here instead of exiting.
});
