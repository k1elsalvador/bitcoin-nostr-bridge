#!/usr/bin/env bash
# Updates a systemd deployment of bitcoin-nostr-bridge to the latest upstream
# commit, restarts the service, and verifies it with tools/diagnose.js.
#
# Usage: sudo ./deploy/linux/update-bridge.sh
#
# Everything is auto-detected from this checkout and the installed unit;
# override with environment variables only if your setup differs:
#   BRIDGE_SERVICE  systemd unit name            (default: bitcoin-nostr-bridge)
#   BRIDGE_USER     user that owns the checkout  (default: owner of the repo dir)
#   BRIDGE_NODE     node binary                  (default: the unit's ExecStart, else PATH)
#   BRIDGE_REF      what to update to            (default: origin/main)
# e.g. sudo BRIDGE_REF=origin/stable ./deploy/linux/update-bridge.sh
set -euo pipefail

# The whole script lives in main() so bash has parsed all of it before git
# replaces this very file mid-run.
main() {
  local app_dir service app_user node node_dir ref remote before target after since

  app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
  service="${BRIDGE_SERVICE:-bitcoin-nostr-bridge}"
  app_user="${BRIDGE_USER:-$(stat -c %U "$app_dir")}"
  ref="${BRIDGE_REF:-origin/main}"
  remote="${ref%%/*}"

  if [[ $EUID -ne 0 ]]; then
    echo "Run with sudo: sudo $0" >&2
    exit 1
  fi
  if ! command -v systemctl >/dev/null || ! systemctl cat "$service" >/dev/null 2>&1; then
    echo "systemd unit '$service' not found. Install it first with" \
      "deploy/linux/install-service.sh, or set BRIDGE_SERVICE." >&2
    exit 1
  fi

  # Prefer the exact node binary the service runs, so the update and the
  # health check use the same runtime as production.
  node="${BRIDGE_NODE:-$(systemctl show -p ExecStart --value "$service" | sed -n 's/^{ path=\([^ ;]*\) ;.*/\1/p')}"
  [[ -x "$node" ]] || node="$(command -v node || true)"
  if [[ -z "$node" ]]; then
    echo "node not found. Set BRIDGE_NODE=/path/to/node." >&2
    exit 1
  fi
  node_dir="$(dirname "$node")"

  # git and npm run as the checkout's owner: root would trip git's
  # "dubious ownership" check and leave root-owned files in the tree.
  as_app() {
    if [[ "$(id -un)" == "$app_user" ]]; then
      env PATH="$node_dir:$PATH" "$@"
    else
      sudo -u "$app_user" env PATH="$node_dir:$PATH" "$@"
    fi
  }
  cd "$app_dir"

  if [[ -n "$(as_app git status --short)" ]]; then
    echo "Working tree has local changes — refusing to update:" >&2
    as_app git status --short >&2
    exit 1
  fi

  before=$(as_app git rev-parse HEAD)
  echo "==> current: $(as_app git log -1 --oneline)"
  as_app git fetch --quiet "$remote"
  target=$(as_app git rev-parse --verify --quiet "$ref^{commit}") || {
    echo "!! '$ref' does not exist after fetching '$remote'. Set BRIDGE_REF." >&2
    exit 1
  }

  if [[ "$before" == "$target" ]]; then
    echo "==> already at $ref, nothing to update"
  elif as_app git merge-base --is-ancestor "$target" "$before"; then
    echo "==> checkout is ahead of $ref, nothing to update"
  else
    echo "==> incoming commits:"
    as_app git log --oneline "$before..$target"
    # Fast-forward only: works on a branch or a detached HEAD, and refuses
    # (rather than merging) if this checkout has diverged from upstream.
    as_app git merge --quiet --ff-only "$target"
    echo "==> now: $(as_app git log -1 --oneline)"
  fi
  after=$(as_app git rev-parse HEAD)

  if [[ ! -d node_modules ]] ||
    ! as_app git diff --quiet "$before" "$after" -- package.json package-lock.json; then
    echo "==> dependencies changed, running npm ci"
    as_app npm ci --omit=dev
  fi

  echo "==> restarting $service"
  since=$(date '+%Y-%m-%d %H:%M:%S')
  systemctl restart "$service"
  sleep 5
  if ! systemctl is-active --quiet "$service"; then
    echo "!! $service is not active" >&2
    systemctl status "$service" --no-pager -l >&2 || true
    exit 1
  fi
  journalctl -u "$service" --since "$since" --no-pager

  # As root (not $app_user) so its failure dump can read the service journal.
  echo "==> running diagnose"
  "$node" tools/diagnose.js check --service "$service"
}

main "$@"
exit
