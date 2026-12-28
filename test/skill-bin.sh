#!/usr/bin/env bash
# Exercise the actual npm bin link in a disposable home, without a CLI or network.
set -euo pipefail
cd "$(dirname "$0")/.."
box=$(mktemp -d)
trap 'rm -rf "$box"' EXIT
export HOME="$box" npm_config_cache="$box/cache"
node scripts/pack-skill.mjs --fixture "$box/skill.tgz"
version=$(cat skills/lyceum/VERSION)
cd "$box"
echo '{"private":true}' >package.json
npm install --ignore-scripts --offline --no-audit --no-fund ./skill.tgz
bin="$box/node_modules/.bin/agent-lyceum-skill"
mkdir hosts
for host in codex claude; do
  printf '#!/bin/sh\ntouch "$HOME/invoked"\n' > "hosts/$host"
  chmod +x "hosts/$host"
done
[[ "$("$bin" --version)" == "$version" ]]
if "$bin" install --force || "$bin" remove --host unknown; then exit 1; fi
PATH="$box/hosts:$PATH" "$bin" install
[[ ! -e invoked ]]
codex=.agents/skills/lyceum
claude=.claude/skills/lyceum
for folder in "$codex" "$claude"; do
  [[ "$(cat "$folder/VERSION")" == "$version" ]]
  cp "$folder/SKILL.md" "$box/original"
  echo user >> "$folder/SKILL.md"
  if "$bin" update; then exit 1; fi
  grep -q '^user$' "$folder/SKILL.md"
  cp "$box/original" "$folder/SKILL.md"
done
"$bin" update
"$bin" remove --host codex
[[ ! -e "$codex" && -f "$claude/SKILL.md" ]]
"$bin" remove
[[ ! -e "$claude" ]]
