#!/usr/bin/env bash
# Runs tools/diagnose.js against a systemd deployment, as the user that owns
# the checkout (so it can read config.json) and with the same node binary the
# service uses. Arguments are passed straight through.
#
# Usage: ./deploy/linux/diagnose-bridge.sh [check|watch] [diagnose.js options]
#   e.g. ./deploy/linux/diagnose-bridge.sh watch --verbose
#
# Overrides (same as update-bridge.sh): BRIDGE_SERVICE, BRIDGE_USER, BRIDGE_NODE.
# For the systemd/journal dump that `--debug` and failed checks print, the
# journal must be readable: run `sudo node tools/diagnose.js --debug` instead,
# or add the service user to the systemd-journal group.
set -euo pipefail

app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
service="${BRIDGE_SERVICE:-bitcoin-nostr-bridge}"
app_user="${BRIDGE_USER:-$(stat -c %U "$app_dir")}"

node="${BRIDGE_NODE:-}"
if [[ -z "$node" ]] && command -v systemctl >/dev/null; then
  node="$(systemctl show -p ExecStart --value "$service" 2>/dev/null | sed -n 's/^{ path=\([^ ;]*\) ;.*/\1/p')"
fi
[[ -x "$node" ]] || node="$(command -v node || true)"
if [[ -z "$node" ]]; then
  echo "node not found. Set BRIDGE_NODE=/path/to/node." >&2
  exit 1
fi

cd "$app_dir"
if [[ "$(id -un)" == "$app_user" ]]; then
  exec "$node" tools/diagnose.js "$@"
else
  exec sudo -u "$app_user" "$node" tools/diagnose.js "$@"
fi
