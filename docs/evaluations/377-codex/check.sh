#!/bin/sh
set -eu
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export PATH="$PWD/node_modules/.bin:$PATH"
(cd packages/lyceum-ctx-tool && npm pack --silent --pack-destination "$scratch" >&2)
npm install --prefix "$scratch" --ignore-scripts --no-audit --no-fund "$scratch"/*.tgz >&2
test ! -e "$scratch/node_modules/agent-lyceum"
node docs/evaluations/377-codex/run.mjs "$scratch/node_modules/.bin/lyceum-ctx"
