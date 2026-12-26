#!/usr/bin/env bash
set -euo pipefail

# Build the labelling copy and install it over /Applications/Toki.app.
#
# This build is for one machine and is never published. It carries the tools
# that record a judgement about an answer -- which candidate should have won,
# or that the right control was never offered -- and those compile out of a
# release bundle entirely. Confirm that by grepping a released app for
# `shouldHaveChosen` and finding nothing.
#
# It refuses to update itself, so a published release cannot quietly replace
# it. See appUpdates.ts: that already happened once, and the labelled examples
# stopped dead the same week.
#
# The updater signing key is required even here. tauri.conf.json carries a
# public key, and the build refuses to produce artifacts it cannot sign rather
# than emitting ones the updater would later reject. So this needs the same key
# a release does.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KEY_PATH="${TOKI_UPDATER_KEY_PATH:-$HOME/.toki/updater.key}"
KEYCHAIN_ITEM="${TOKI_UPDATER_KEYCHAIN_ITEM:-toki-updater-key}"

if [[ ! -f "$KEY_PATH" ]]; then
  echo "No updater key at $KEY_PATH" >&2
  echo "It lives outside the repository on purpose; see CLAUDE.md." >&2
  exit 1
fi

# Read straight into the variable. Never echoed, never written to a file, and
# never passed as an argument where it would show up in the process list.
if ! password="$(security find-generic-password -s "$KEYCHAIN_ITEM" -w 2>/dev/null)"; then
  echo "No updater passphrase in the Keychain under \"$KEYCHAIN_ITEM\"." >&2
  echo "Store it once, in a real terminal:" >&2
  echo "  security add-generic-password -a \"\$USER\" -s $KEYCHAIN_ITEM -w" >&2
  exit 1
fi

cd "$ROOT_DIR"

VITE_TOKI_LABELLING=1 \
TAURI_SIGNING_PRIVATE_KEY="$(cat "$KEY_PATH")" \
TAURI_SIGNING_PRIVATE_KEY_PASSWORD="$password" \
  npm --workspace @toki/desktop run tauri -- build --bundles app

bash "$ROOT_DIR/scripts/macos-sign-app.sh" --install

echo
echo "Installed the labelling build over /Applications/Toki.app."
echo "It will not offer or accept updates. Rebuild without the flag to leave it."
