#!/usr/bin/env bash
# Fully local. Commands that could contact a service are replaced before invoking the publisher.
set -euo pipefail
cd "$(dirname "$0")/.."
bash test/skill-bin.sh
box=$(mktemp -d)
trap 'rm -rf "$box"' EXIT
export NPM_WAIT_TRIES=5 NPM_WAIT_DELAY=0
export box TMPDIR="$box" HOME="$box" GITHUB_REF=refs/heads/main GITHUB_REPOSITORY=fixture/repo
export GITHUB_SHA
for key in $(compgen -A variable GIT_); do unset "$key"; done
version=0.1.0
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
  if [[ ! -f "$box/sri" && -n ${LISTING:-} ]]; then
    printf '%s\n' "$LISTING"
    exit 0
  fi
  # npm accepts a version minutes before it can be viewed.
  echo view >> "$box/views"
  (( $(wc -l < "$box/views") > ${LAG:-0} )) || { echo "npm error code E404" >&2; exit 1; }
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
original_path=$PATH
export PATH="$box/bin:$PATH"
# First-release fixture, even in a checkout with earlier release tags.
mkdir "$box/source"
cp -R scripts "$box/source/"
cp -R skills LICENSE package.json "$box/source/"
cd "$box/source"
echo "$version" > skills/lyceum/VERSION
PATH="$original_path" node scripts/pack-skill.mjs --fixture "$box/skill.tgz"
git init -q
git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm fixture --allow-empty
GITHUB_SHA=$(git rev-parse HEAD)
publish() { bash scripts/publish-skill.sh "$version" "$box/skill.tgz"; }
export HTTP=503; publish && exit 1; unset HTTP
export MAIN=moved; publish && exit 1; unset MAIN
[[ ! -e "$box/events" ]] || exit 1
# The first stage creates a placeholder. No other registry state gets this exception.
export HTTP=200
stage='[{"name":"agent-lyceum-skill","versions":["0.0.0-stage"],"dist-tags":{"latest":"0.0.0-stage"}}]'
export LISTING
for filter in '.[0].name="other"' '.[0].versions+=["0.0.1"]' '.[0]["dist-tags"].beta="0.0.0-stage"' '.[0]["dist-tags"].latest="0.0.0-rc"'; do
  LISTING=$(jq -c "$filter" <<<"$stage")
  publish && exit 1
done
LISTING=$stage
git tag skill-v0.0.1
publish && exit 1
[[ ! -e "$box/events" ]] || exit 1
git tag -d skill-v0.0.1 >/dev/null
publish
[[ "$(cat "$box/events")" == $'npm\nrelease' ]] || exit 1
mv "$box/events" "$box/stage-events"
mv "$box/sri" "$box/stage-sri"
unset LISTING HTTP
export INTERRUPT=yes; publish && exit 1; unset INTERRUPT
[[ "$(cat "$box/events")" == npm ]] || exit 1
publish
[[ "$(cat "$box/events")" == $'npm\nrelease' ]] || exit 1
rm "$box/events" "$box/sri" "$box/views"
LAG=3 publish
[[ "$(cat "$box/events")" == $'npm\nrelease' ]] || exit 1
echo mismatch > "$box/sri"
publish && exit 1
[[ "$(cat "$box/events")" == $'npm\nrelease' ]] || exit 1
# Exercise the release entry point in this isolated Git repository.
git tag "skill-v$version"
for pair in major:1.0.0 minor:0.2.0 patch:0.1.1; do
  [[ "$(bash scripts/release-skill.sh "${pair%:*}" --dry-run)" == "Local preflight only: skill-v${pair#*:}" ]]
done
PATH="$original_path" node scripts/pack-skill.mjs major
[[ "$(tar -xOzf skill.tgz package/skills/lyceum/VERSION)" == 1.0.0 ]]
[[ "$(tar -xOzf skill.tgz package/package.json | jq -r .version)" == 1.0.0 ]]
[[ "$(cat skills/lyceum/VERSION)" == "$version" ]]
echo "Skill publish simulation passed"
