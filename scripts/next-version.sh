#!/usr/bin/env bash
# Prints the next version, counted from the newest vX.Y.Z tag.
# Usage: next-version.sh <patch|minor|major|x.y.z[-pre.1]>
set -euo pipefail
die() { echo "❌ $*" >&2; exit 1; }
bump="${1:-}"
current=$(git tag --list 'v*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -1 || true)
current=${current#v}
current=${current:-0.0.0}
IFS=. read -r major minor patch <<< "$current"
case "$bump" in
  major) next="$((major + 1)).0.0" ;;
  minor) next="$major.$((minor + 1)).0" ;;
  patch) next="$major.$minor.$((patch + 1))" ;;
  *)
    [[ "$bump" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || die "版本要是 patch、minor、major 或 x.y.z：$bump"
    next="$bump"
    core=${next%%-*}
    [[ "$core" != "$current" && "$(printf '%s\n%s\n' "$current" "$core" | sort -V | tail -1)" == "$core" ]] \
      || die "指定的版本 $next 必須大於目前最新版 $current"
    ;;
esac
[[ -z "$(git ls-remote --tags origin "refs/tags/v$next")" ]] || die "tag v$next 已存在"
echo "$next"
