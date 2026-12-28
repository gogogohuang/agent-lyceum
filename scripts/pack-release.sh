#!/usr/bin/env bash
# Run after the build. Export only the exact bytes accepted by the installed check.
set -euo pipefail
dir=$(mktemp -d "$RUNNER_TEMP/lyceum-pack.XXXXXXXX")
name=$(npm pack --ignore-scripts --pack-destination "$dir" --silent)
[[ "$name" =~ ^agent-lyceum-[0-9][0-9A-Za-z.+-]*\.tgz$ ]] || { echo "Invalid npm pack filename" >&2; exit 1; }
if [[ -n "${VERSION:-}" && "$name" != "agent-lyceum-$VERSION.tgz" ]]; then
  echo "Unexpected package version for $name" >&2
  exit 1
fi
tarball="$dir/$name"
[[ -f "$tarball" && ! -L "$tarball" ]] || { echo "Missing tarball $name" >&2; exit 1; }
digest=$(shasum -a 256 < "$tarball")
node scripts/check-pack.mjs --installed --tarball "$tarball"
after=$(shasum -a 256 < "$tarball")
[[ "$after" == "$digest" && ! -L "$tarball" ]] || { echo "Installed check changed $name" >&2; exit 1; }
printf 'tarball=%s\nsha256=%s\n' "$tarball" "${digest%% *}" >> "$GITHUB_OUTPUT"
