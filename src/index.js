import { loadConfig } from "./config.js";
import { FulcrumClient } from "./fulcrum.js";
import { BitcoinRpcClient } from "./bitcoinRpc.js";
import { startBridge } from "./bridge.js";

const config = loadConfig();

console.log(`[index] identity: ${config.identity.npub} (${config.identity.pubkeyHex})`);
console.log(`[index] trust mode: ${config.trust.mode}`);

const fulcrum = new FulcrumClient(config.fulcrum);
const bitcoinRpc = new BitcoinRpcClient(config.bitcoinCore);

const deps = {
  fulcrum,
  bitcoinRpc,
  network: config.network,
  maxPerResponse: config.utxo.maxPerResponse,
  maxHistoryTxs: config.history.maxTxs,
  xpubGapLimit: config.xpub.gapLimit,
  xpubMaxGapLimit: config.xpub.maxGapLimit,
  maxAddresses: config.xpub.maxAddresses,
  maxBatchAddresses: config.batch.maxAddresses,
  confTargets: config.fee.confTargets,
  estimateMode: config.fee.estimateMode,
  floorSatVb: config.fee.floorSatVb,
};

const bridge = startBridge(config, deps, {
  // Last-resort self-heal. Every reconnect path in bridge.js is bounded and
  // retries forever, so this should never fire — but a process that *has*
  // wedged in some way nobody anticipated is better off restarted by
  // systemd/NSSM/Docker from a clean state than left sitting there deaf.
  onAllRelaysDown(downMs) {
    console.error(
      `[index] no relay connection for ${Math.round(downMs / 60000)} min despite continuous reconnect attempts — ` +
        "exiting so the service supervisor restarts the process from a clean state",
    );
    bridge.stop();
    fulcrum.close();
    process.exit(1);
  },
});

function shutdown() {
  console.log("\n[index] shutting down...");
  bridge.stop();
  fulcrum.close();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
