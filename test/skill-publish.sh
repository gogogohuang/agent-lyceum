#!/usr/bin/env bash
# Fully local. Commands that could contact a service are replaced before invoking the publisher.
set -euo pipefail
cd "$(dirname "$0")/.."
box=$(mktemp -d)
trap 'rm -rf "$box"' EXIT
export box TMPDIR="$box" HOME="$box" GITHUB_REF=refs/heads/main GITHUB_REPOSITORY=fixture/repo
export GITHUB_SHA
for key in $(compgen -A variable GIT_); do unset "$key"; done
node scripts/pack-skill.mjs --fixture "$box/skill.tgz"
version=$(cat skills/lyceum/VERSION)
export version
mkdir "$box/bin"
cat > "$box/bin/curl" <<'SH'
#!/bin/bash
set -eu
while [[ $1 != -o ]]; do shift; done
echo '{"error":"Not found"}' > "$2"
if [[ -f "$box/sri" ]]; then echo 200; else echo "${HTTP:-404}"; fi
SH
cat > "$box/bin/npm" <<'SH'
#!/bin/bash
set -eu
if [[ $1 == publish ]]; then
  echo "npm" >> "$box/events"
  openssl dgst -sha512 -binary < "$2" | openssl base64 -A > "$box/sri"
elif [[ $1 == view ]]; then
  jq -nc --arg v "$version" --arg sri "sha512-$(cat "$box/sri")" \
    '[{name:"agent-lyceum-skill",version:$v,versions:[$v],"dist-tags":{latest:$v},dist:{integrity:$sri}}]'
else exit 98; fi
SH
cat > "$box/bin/gh" <<'SH'
#!/bin/bash
set -eu
case "$1 $2" in
  'api repos/fixture/repo/commits/main') echo "${MAIN:-$GITHUB_SHA}" ;;
  'api --paginate') exit 0 ;;
  'release create')
    [[ $3 == "skill-v$version" && $4 == --target && $5 == "$GITHUB_SHA" && $6 == --latest=false ]] || exit 97
    [[ -z ${INTERRUPT:-} ]] || exit 1
    echo release >> "$box/events" ;;
  'release view') echo "skill-v$version" ;;
  *) exit 98 ;;
esac
SH
chmod +x "$box/bin/"*
export PATH="$box/bin:$PATH"
# First-release fixture, even in a checkout with earlier release tags.
mkdir "$box/source"
cp -R scripts "$box/source/"
mkdir -p "$box/source/skills/lyceum"
cp skills/lyceum/VERSION "$box/source/skills/lyceum/"
cd "$box/source"
git init -q
git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm fixture --allow-empty
GITHUB_SHA=$(git rev-parse HEAD)
publish() { bash scripts/publish-skill.sh "$version" "$box/skill.tgz"; }
export HTTP=503; publish && exit 1; unset HTTP
export MAIN=moved; publish && exit 1; unset MAIN
[[ ! -e "$box/events" ]] || exit 1
export INTERRUPT=yes; publish && exit 1; unset INTERRUPT
[[ "$(cat "$box/events")" == npm ]] || exit 1
publish
[[ "$(cat "$box/events")" == $'npm\nrelease' ]] || exit 1
echo mismatch > "$box/sri"
publish && exit 1
[[ "$(cat "$box/events")" == $'npm\nrelease' ]] || exit 1
echo "Skill publish simulation passed"
