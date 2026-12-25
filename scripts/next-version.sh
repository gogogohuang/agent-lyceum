#!/usr/bin/env bash
# Prints the next version, counted from the newest vX.Y.Z tag (ctx-vX.Y.Z with prefix ctx-v).
# Usage: next-version.sh <patch|minor|major|x.y.z[-pre.1]> [tag prefix]
set -euo pipefail
die() { echo "❌ $*" >&2; exit 1; }
bump="${1:-}" prefix="${2:-v}"
current=$(git tag --list "$prefix*" --sort=-v:refname | grep -E "^${prefix}[0-9]+\.[0-9]+\.[0-9]+\$" | head -1 || true)
current=${current#"$prefix"}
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
[[ -z "$(git ls-remote --tags origin "refs/tags/$prefix$next")" ]] || die "tag $prefix$next 已存在"
echo "$next"
