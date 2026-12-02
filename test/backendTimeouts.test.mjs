// Bounded backend calls: a Fulcrum or Core that stops answering must fail the
// query (so the kiosk gets an ERR and the log shows why) instead of hanging it.
//
//   node --test test/backendTimeouts.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import { once } from "node:events";

import { FulcrumClient } from "../src/fulcrum.js";
import { BitcoinRpcClient } from "../src/bitcoinRpc.js";

test("Fulcrum request times out, drops the socket, and the next request reconnects", async () => {
  let answer = false;
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.on("data", (chunk) => {
      if (!answer) return; // simulate a wedged / half-open Fulcrum
      for (const line of chunk.toString().split("\n").filter(Boolean)) {
        const { id } = JSON.parse(line);
        socket.write(JSON.stringify({ id, result: "pong" }) + "\n");
      }
    });
    socket.on("error", () => {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = new FulcrumClient({ host: "127.0.0.1", port: server.address().port, tls: false, requestTimeoutMs: 800 });
  try {
    const t0 = Date.now();
    await assert.rejects(client.request("blockchain.scripthash.get_history", ["ab"]), /timed out after 800ms/);
    assert.ok(Date.now() - t0 < 3000, "rejected promptly");
    answer = true;
    assert.equal(await client.request("blockchain.scripthash.get_history", ["ab"]), "pong");
    assert.equal(connections, 2, "reconnected on a fresh socket after the timeout");
  } finally {
    client.close();
    await new Promise((r) => server.close(r));
  }
});

test("Fulcrum socket errors after connect do not throw out of the process", async () => {
  const server = net.createServer((socket) => {
    socket.on("data", () => socket.destroy()); // peer resets mid-request
    socket.on("error", () => {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = new FulcrumClient({ host: "127.0.0.1", port: server.address().port, tls: false, requestTimeoutMs: 2000 });
  try {
    await assert.rejects(client.request("server.ping"), /closed|ECONNRESET|EPIPE/);
  } finally {
    client.close();
    await new Promise((r) => server.close(r));
  }
});

test("Bitcoin Core RPC call times out instead of hanging", async () => {
  const server = http.createServer(() => {
    // never respond
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = new BitcoinRpcClient({ host: "127.0.0.1", port: server.address().port, user: "u", password: "p", requestTimeoutMs: 500 });
  try {
    const t0 = Date.now();
    await assert.rejects(client.getMempoolInfo(), /timed out after 500ms/);
    assert.ok(Date.now() - t0 < 3000);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});
