#!/usr/bin/env bash
# Prints the next version, counted from the newest vX.Y.Z tag (ctx-vX.Y.Z with prefix ctx-v).
# Usage: next-version.sh <patch|minor|major|x.y.z[-pre.1]> [tag prefix]
set -euo pipefail
die() { echo "❌ $*" >&2; exit 1; }
bump="${1:-}" prefix="${2:-v}"
tags=$(git tag --list "$prefix*" --sort=-v:refname)
# Only core and stability affect automatic bumps. The gate compares full
# prerelease identifiers for explicit candidates. ctx retains stable-only bumps.
number='(0|[1-9][0-9]*)'
identifier="($number|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)"
pattern="^$number[.]$number[.]$number(-$identifier([.]$identifier)*)?([+][0-9A-Za-z-]+([.][0-9A-Za-z-]+)*)?$"
bases=$(
  while IFS= read -r tag; do
    [[ "$tag" == "$prefix"* ]] || continue
    version=${tag#"$prefix"}
    [[ "$version" =~ $pattern ]] || continue
    if [[ "$prefix" != v && "$version" == *[-+]* ]]; then continue; fi
    version=${version%%+*}
    if [[ "$version" == *-* ]]; then
      echo "${version%%-*} 0"
    else
      echo "$version 1"
    fi
  done <<< "$tags" | sort -V
)
read -r current stable <<< "$(tail -1 <<< "${bases:-0.0.0 1}")"
IFS=. read -r major minor patch <<< "$current"
case "$bump" in
  major)
    if (( !stable && minor == 0 && patch == 0 )); then next=$current; else next="$((major + 1)).0.0"; fi ;;
  minor)
    if (( !stable && patch == 0 )); then next=$current; else next="$major.$((minor + 1)).0"; fi ;;
  patch) next="$major.$minor.$((patch + stable))" ;;
  *)
    [[ "$bump" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || die "版本要是 patch、minor、major 或 x.y.z：$bump"
    next="$bump"
    core=${next%%-*}
    [[ ( "$core" == "$current" && "$stable" == 0 ) || ( "$core" != "$current" && "$(printf '%s\n%s\n' "$current" "$core" | sort -V | tail -1)" == "$core" ) ]] \
      || die "指定的版本 $next 必須大於目前最新版 $current"
    ;;
esac
if [[ "${3:-}" != --local ]]; then
  remote=$(git ls-remote --tags origin "refs/tags/$prefix$next")
  [[ -z "$remote" ]] || die "tag $prefix$next 已存在"
fi
echo "$next"
