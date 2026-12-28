#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
[[ $# -eq 1 || ( $# -eq 2 && $2 == --dry-run ) ]] || { echo "Usage: pnpm release:skill <major|minor|patch|X.Y.Z> [--dry-run]" >&2; exit 1; }
if [[ ${2:-} == --dry-run ]]; then
  echo "Local preflight only: skill-v$(node scripts/skill-version.mjs "$1")"
  exit 0
fi
git fetch -q origin main --tags
[[ "$(git rev-parse HEAD)" == "$(git rev-parse origin/main)" && -z "$(git status --porcelain -- skills/lyceum scripts .github/workflows package.json)" ]] || {
  echo "Run from the clean release sources at origin/main" >&2; exit 1;
}
version=$(node scripts/skill-version.mjs "$1")
read -r -p "Publish agent-lyceum-skill@$version from $(git rev-parse HEAD)? (y/N) " answer
[[ $answer == [yY] ]] || exit 1
gh workflow run npm-publish-skill.yml --ref main -f version="$version" -f source="$(git rev-parse HEAD)"
