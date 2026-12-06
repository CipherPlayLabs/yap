#!/usr/bin/env bash
# Run the staked DAO suite on a live HyperBEAM ~lua@5.3a node.
# No wallet, no signing, no cost.  Usage: scripts/run-dao-test.sh <node-url>
#
# It bundles the same contract the browser spawns, so any construct Luerl
# rejects — goto, string.pack, gmatch("[^,%s]+") — fails here before it reaches
# a deployed process.
set -euo pipefail

NODE="${1:-${LUA_TEST_NODE:?no node: pass one or set LUA_TEST_NODE. There is no default, so nothing is sent to a node you did not name}}"
HERE="$(cd "$(dirname "$0")/../contracts" && pwd)"
AOS="${HYPER_AOS:-$HERE/json.lua}"

if [ ! -f "$AOS" ]; then
  echo "json.lua not found at $AOS" >&2
  exit 1
fi

BUNDLE="$(mktemp)"
trap 'rm -f "$BUNDLE"' EXIT
{
  cat "$AOS"
  echo "local jsonx = (function()";  cat "$HERE/jsonenc.lua";   echo "end)()"
  echo "local encode, jsonObject = jsonx.encode, jsonx.object"
  echo "local Chat = (function()"; cat "$HERE/chat.lua"; echo "end)()"
  cat "$HERE/dao.lua"
  cat "$HERE/target-door-test-shim.lua"
  cat "$HERE/dao_test.lua"
} > "$BUNDLE"

echo "node:   $NODE"
echo "bundle: $(wc -c < "$BUNDLE") bytes"
echo
# Two requests: the node cuts one off at ~25 s (see dao_test.lua).
for ENTRY in daotest daochattest; do
  RESULT="$(curl --fail-with-body -sS -m "${LUA_TEST_TIMEOUT:-600}" -X POST "$NODE/~lua@5.3a/$ENTRY" \
    -H 'content-type: application/lua' --data-binary @"$BUNDLE")"
  printf '%s\n' "$RESULT"
  if ! grep -Eq '(^|[^0-9])0 failed([^0-9]|$)' <<<"$RESULT"; then
    echo "DAO suite ($ENTRY) did not report zero failures" >&2
    exit 1
  fi
done
echo
