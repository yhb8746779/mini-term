#!/bin/bash
set -eu
cd "$(dirname "$0")/../.."
export MINITERM_LAB_BUILD=1
export CARGO_TARGET_DIR="$PWD/.cache/remote-target" CARGO_NET_OFFLINE=true VITE_MINITERM_REMOTE=1
exec node_modules/.bin/tauri build --debug --bundles app --config src-tauri/tauri.remote.conf.json
