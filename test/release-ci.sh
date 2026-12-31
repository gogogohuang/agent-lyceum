#!/usr/bin/env bash
# Stub every external release operation in a private workspace.
set -euo pipefail
cd "$(dirname "$0")/.."
scripts="$PWD/scripts"
fail() { echo "✗ $*" >&2; exit 1; }
box=$(mktemp -d)
trap 'rm -rf "$box"' EXIT
for key in $(compgen -A variable GIT_); do unset "$key"; done
export box HOME="$box" TMPDIR="$box" RUNNER_TEMP="$box" GITHUB_OUTPUT="$box/output"
export PATH="$box/bin:$PATH"
mkdir "$box/bin" "$box/work"
# macOS bash 3.2 in a UTF-8 locale reads bytes of a full-width character as part of the variable name.
if LC_ALL=C grep -nE '\$[A-Za-z_][A-Za-z0-9_]*[^[:print:][:space:]]' "$scripts"/*.sh >&2; then
  fail 'write ${name} before a non-ASCII character'
fi
cp -R scripts "$box/work/"
cd "$box/work"
mkdir -p skills/lyceum
echo 1.0.0 > skills/lyceum/VERSION
stub() {
  { echo '#!/usr/bin/env bash'; declare -f "$1"; echo "$1" '"$@"'; } > "$box/bin/$1"
  chmod +x "$box/bin/$1"
}
git() {
  echo "git $*" >> "$box/log"
  case "$1 $2" in
    "rev-parse --show-toplevel") pwd ;;
    "rev-parse FETCH_HEAD") echo "${MAIN:-verified}" ;;
    "rev-parse HEAD") echo verified ;;
    "rev-parse "*) echo "${PARENT:-verified}" ;;
    "tag --list") printf '%s\n' v1.10.0 v1.9.0 ctx-v9.0.0 ;;
    "ls-remote "*) echo "${REMOTE:-}" ;;
    "log "*) echo 'ctx change' ;;
    "fetch "*|"commit "*|"tag "*|"push "*) : ;;
    *) return 99 ;;
  esac
}
stub git
# 1. What main CI already checked
sha=verified
export sha scenario
gh() {
  case "$2" in
    list)
      case "$scenario" in
        missing) echo '[]'; return ;;
        unavailable) return 1 ;;
      esac
      jq -nc --arg sha "$sha" --arg s "$scenario" '
        [{databaseId:1,headSha:$sha,status:"completed",attempt:1}]
        | if $s=="pending" then .[0] += {status:"queued"}
          elif $s=="retry" then .[0].attempt=2
          elif $s=="wrong" then .[0].headSha="other"
          else . end' ;;
    view)
      jq -nc --arg s "$scenario" '
        {jobs:(["test (22)","test (24)","test (26)","macos / macos","flaky / report"] | map({name:.,conclusion:"success"}))}
        | if $s=="skipped" then .jobs[0].conclusion="skipped"
          elif $s=="partial" then del(.jobs[1])
          elif $s=="failed" then .jobs[2].conclusion="failure"
          elif $s=="mac-failed" then .jobs[3].conclusion="failure"
          elif $s=="no-mac" then .jobs[3].conclusion="cancelled"
          else . end' ;;
    *) return 1 ;;
  esac
}
stub gh
gate() { [[ "$(bash "$scripts/release-gate.sh" | tr '\n' ' ')" == "linux=$1 macos=$2 " ]] || fail "gate: $scenario must give linux=$1 macos=$2"; }
for scenario in missing pending retry wrong; do gate run run; done
for scenario in skipped partial; do gate run reuse; done
scenario=no-mac; gate reuse run
for scenario in failed mac-failed unavailable; do
  if bash "$scripts/release-gate.sh" > /dev/null 2>&1; then fail "gate: $scenario must stop the release"; fi
done
scenario=success; gate reuse reuse

# 2. Next version
# git tag --list is synthetic.
next() { bash "$scripts/next-version.sh" "$1" 2> /dev/null; }
[[ "$(next patch) $(next minor) $(next major) $(next 1.10.1) $(next 1.11.0-beta.1)" == "1.10.1 1.11.0 2.0.0 1.10.1 1.11.0-beta.1" ]] || fail "next version"
for bad in "" 1.10.0 1.9.5 1.10.0-beta.1 v2.0.0 '1.11.0;x'; do
  if next "$bad" > /dev/null; then fail "next version accepted '$bad'"; fi
done
[[ "$(bash "$scripts/next-version.sh" minor ctx-v)" == 9.1.0 ]] || fail "next version: ctx-v counts its own tags"

# 3. Release preflight and exact artifact handoff
export npm_config_dry_run=true
export REAL_NODE="$(command -v node)"
node() {
  echo "node $*" >> "$box/log"
  case "$1" in
    --input-type=module) "$REAL_NODE" "$@" ;;
    scripts/skill-release.mjs) [[ -z "${BLOCK:-}" ]] ;;
    scripts/check-pack.mjs)
      [[ "$2 $3" == "--installed --tarball" && -f "$4" ]] || return 90
      [[ -z "${TAMPER:-}" ]] || echo changed >> "$4"
      [[ -z "${BAD_PACK:-}" ]] ;;
    *) return 99 ;;
  esac
}
npm() {
  echo "npm $*" >> "$box/log"
  case "$1" in
    pack)
      [[ "$2 $3" == "--ignore-scripts --pack-destination" ]] || return 91
      echo bytes > "$4/agent-lyceum-$VERSION.tgz"
      echo "agent-lyceum-$VERSION.tgz" ;;
    pkg) : ;;
    view)
      [[ "$2" != lyceum-ctx-tool@* ]] || return 0
      local state=${REGISTRY:-missing} channel=latest cache="$HOME/.npm" arg target=${TARGET:-}
      for arg in "$@"; do
        [[ "$arg" != --cache=* ]] || cache=${arg#*=}
      done
      # A warm cache can silently supply stale data on timeout.
      if [[ -d "$cache" && -z "$(ls -A "$cache")" && $(LC_ALL=C ls -ld "$cache") == drwx------* ]]; then
        echo "$cache" >> "$box/caches"
        touch "$cache/warm"
        case "${OFFLINE:-}:$2" in
          all:*|metadata:agent-lyceum@*) return 124 ;;
          post:*) [[ ! -f "$box/published" ]] || return 124 ;;
        esac
      fi
      if [[ -f "$box/listed" ]]; then
        target=${DRIFT:-$target}
        [[ -z "${LATE_TAMPER:-}" ]] || echo changed >> "$LATE_TAMPER"
      fi
      touch "$box/listed"
      if [[ -f "$box/published" ]]; then
        state=${AFTER:-match}
        # npm accepts a version minutes before it can be viewed.
        echo view >> "$box/published-views"
        (( $(wc -l < "$box/published-views") > ${LAG:-0} )) || state=missing
      fi
      [[ "$VERSION" != *-* ]] || channel=next
      if [[ "$state" == missing && -n "$target" ]]; then
        [[ "$target" != timeout ]] || return 124
        jq -nc --arg t "$target" --arg c "$channel" \
          '{name:"agent-lyceum",versions:["1.10.0",$t],"dist-tags":{latest:"1.10.0",($c):$t}}'
        return
      fi
      case "$state" in
        timeout) return 124 ;;
        empty) return 0 ;;
        malformed) echo '{'; return ;;
        unknown) echo '{"error":"unknown"}'; return ;;
        bad-tags) echo '{"name":"agent-lyceum","versions":["1.10.0"],"dist-tags":{"latest":"1.10.0","next":42}}'; return ;;
        missing) echo '{"name":"agent-lyceum","versions":["1.10.0"],"dist-tags":{"latest":"1.10.0"}}'; return ;;
      esac
      # Legacy version-only lookup cannot distinguish a different tarball.
      if [[ "$*" == "view agent-lyceum@$VERSION version" ]]; then echo "$VERSION"; return; fi
      if [[ "$2" == agent-lyceum ]]; then
        [[ "$state" != wrong-channel ]] || channel=other
        if [[ "$state" == also-latest ]]; then
          jq -nc --arg v "$VERSION" '{name:"agent-lyceum",versions:[$v],"dist-tags":{latest:$v,next:$v}}'
          return
        fi
        jq -nc --arg v "$VERSION" --arg tag "$channel" \
          '{name:"agent-lyceum",versions:["1.10.0",$v],"dist-tags":{latest:"1.10.0",($tag):$v}}'
      else
        [[ "$2" == "agent-lyceum@$VERSION" ]] || return 91
        jq -nc --arg v "$VERSION" --arg sri "$SRI" --arg state "$state" '
          {name:"agent-lyceum",version:$v,dist:{integrity:$sri}}
          | if $state=="different" then .dist.integrity="sha512-other"
            elif $state=="no-sri" then del(.dist.integrity)
            elif $state=="wrong-version" then .version="1.10.0"
            else . end'
      fi ;;
    publish)
      [[ -z "${FAIL_NPM:-}" ]] || return 1
      touch "$box/published" ;;
    *) return 99 ;;
  esac
}
gh() {
  echo "gh $*" >> "$box/log"
  case "$1 $2" in
    "release list")
      [[ "${EXISTS:-}" != unavailable ]] || return 1
      if [[ "${EXISTS:-}" == malformed ]]; then echo '{}'; return; fi
      if [[ -n "${EXISTS:-}" || -f "$box/created" ]]; then
        jq -nc --arg t "v$VERSION" '[{tagName:$t}]'
      else echo '[]'; fi ;;
    "release view")
      [[ "$3" != ctx-* && ( -n "${EXISTS:-}" || -f "$box/created" ) ]] || return 1
      local kind=${EXISTS:-${CREATED:-yes}}
      [[ "$kind" != unreadable ]] || return 1
      jq -nc --arg tag "$3" --arg k "$kind" --rawfile notes "$box/notes" '
        {tagName:$tag,isDraft:false,isPrerelease:($tag|contains("-")),body:($notes+"\n\nGenerated additions")}
        | if $k=="draft" then .isDraft=true
          elif $k=="wrong-tag" then .tagName="other"
          elif $k=="flag" then .isPrerelease=(.isPrerelease|not)
          elif $k=="empty" then .body=""
          elif $k=="source" then .body |= sub("verified";"wrong")
          elif $k=="skill" then .body |= sub("Skill API 1";"Skill API 2")
          else . end' ;;
    "release create")
      [[ "$3" != ctx-* ]] || return 0
      while [[ $# -gt 0 && "$1" != --notes ]]; do shift; done
      printf '%s' "$2" > "$box/notes"
      touch "$box/created" ;;
    *) return 99 ;;
  esac
}
stub gh
stub node
stub npm
export VERSION=1.11.0
workflow="$scripts/../.github/workflows/npm-publish.yml"
ci="$scripts/../.github/workflows/ci.yml"
for file in "$workflow" "$ci"; do
  grep -q 'bash scripts/pack-release.sh' "$file" || fail "missing installed tarball check in $file"
  grep -q 'node scripts/skill-release.mjs' "$file" || fail "missing gate"
done
grep -q '!inputs.dry_run' "$workflow" || fail "dry-run publishes"
grep -Fq 'needs.package.outputs.sha256' "$workflow" || fail "missing digest"
grep -Fq 'path: ${{ steps.pack.outputs.tarball }}' "$workflow" || fail "wildcard upload"
mkdir "$HOME/.npm"
touch "$HOME/.npm/warm" "$box/notes" "$box/caches"
clear_log() {
  while IFS= read -r cache; do
    [[ ! -e "$cache" ]] || fail "cache leaked: $cache"
  done < "$box/caches"
  [[ -z "$(sort "$box/caches" | uniq -d)" ]] || fail "cache reused"
  : > "$box/caches"
  : > "$box/log"
  rm -f "$box/published" "$box/listed" "$box/created"
}
has() { grep -Fq -- "$1" "$box/log" || fail "missing $1"; }
no_writes() {
  if grep -E '^(git (push|commit|tag v|fetch)|gh |npm (publish|pkg))' "$box/log"; then fail "unexpected mutation"; fi
}
reject() { if "$@" > "$box/out" 2>&1; then fail "unexpected success $*"; fi; }
clear_log
bash scripts/release.sh minor --dry-run
has 'node scripts/skill-release.mjs --version 1.11.0 --dry-run'
no_writes
BLOCK=1 reject bash scripts/release.sh minor --dry-run
no_writes
BAD_PACK=1 reject bash scripts/pack-release.sh
TAMPER=1 reject bash scripts/pack-release.sh
[[ ! -s "$GITHUB_OUTPUT" ]] || fail "bad package exported"
clear_log
bash scripts/pack-release.sh
file=$(awk -F= '/^tarball=/{print $2}' "$GITHUB_OUTPUT")
export SHA256=$(awk -F= '/^sha256=/{print $2}' "$GITHUB_OUTPUT")
[[ -f "$file" && $(wc -l < "$box/log") -eq 2 ]] || fail "pack once"
head -1 "$box/log" | grep -q '^npm pack --ignore-scripts' || fail "pack order"
has "node scripts/check-pack.mjs --installed --tarball $file"
echo "Mock release commands only (no network or publication)"
export NPM_WAIT_TRIES=4 NPM_WAIT_DELAY=0
publish() { bash scripts/publish-release.sh agent-lyceum "$VERSION" "$file"; }
clear_log
BLOCK=1 reject publish
no_writes
mv "$file" "$file.save"
reject publish
echo altered > "$file"
reject publish
no_writes
mv "$file.save" "$file"
MAIN=moved reject publish
REMOTE=yes PARENT=foreign reject publish
if grep -Eq '^(git push|npm publish)' "$box/log"; then fail "foreign tag or moved main"; fi
clear_log
export SRI="sha512-$(openssl dgst -sha512 -binary < "$file" | openssl base64 -A)"
# Collect independent failures before stopping.
failures=0
unsafe() {
  clear_log
  if publish > "$box/out" 2>&1 || grep -Eq '^(git push|npm publish|gh release create)' "$box/log"; then
    echo "unsafe $1: $(grep -E '^(git push|npm publish|gh release create)' "$box/log" | cut -d' ' -f1-2 | tr '\n' ' ') $(tail -1 "$box/out")"
    failures=$((failures+1))
  fi
}
OFFLINE=all unsafe warm
REMOTE=yes REGISTRY=match OFFLINE=metadata unsafe metadata
for target in 1.12.0 1.11.0+alias 1.010.0; do TARGET=$target unsafe "latest=$target"; done
for kind in draft wrong-tag flag empty source skill malformed unavailable unreadable; do EXISTS=$kind unsafe "release=$kind"; done
[[ $failures == 0 ]] || fail "$failures unsafe retries"

for drift in 1.10.2 1.12.0 timeout; do
  clear_log
  TARGET=1.10.1 DRIFT=$drift reject publish
  has 'git push --atomic'
  if grep -Eq 'npm publish|gh release create' "$box/log"; then fail "channel drift $drift"; fi
done
clear_log
cp "$file" "$file.save"
LATE_TAMPER="$file" reject publish
has 'git push --atomic'
grep -Fq 'Artifact SHA256 mismatch' "$box/out" || fail "late mutation missed"
if grep -Eq '^(npm publish|gh release create)' "$box/log"; then fail "published altered tarball"; fi
mv "$file.save" "$file"
clear_log
OFFLINE=post reject publish
has "npm publish $file"
if grep -q 'gh release create' "$box/log"; then fail "offline postpublish"; fi
clear_log
rm -f "$box/published-views"
LAG=2 publish
[[ $(grep -c '^npm publish' "$box/log") -eq 1 ]] || fail "delayed npm version published again"
has 'gh release create'
clear_log
CREATED=source reject publish
has 'gh release create'
for state in different no-sri wrong-version wrong-channel timeout malformed empty unknown; do
  clear_log
  if REMOTE=yes REGISTRY=$state publish > "$box/out" 2>&1; then
    grep '^gh release create' "$box/log" | head -1
    fail "registry $state allowed release"
  fi
  if grep -Eq '^(git (tag v|push|commit)|npm (pkg|publish)|gh )' "$box/log"; then fail "registry $state wrote"; fi
done
for state in match timeout malformed empty unknown bad-tags; do
  clear_log
  REGISTRY=$state reject publish
  no_writes
done
for state in different no-sri wrong-version wrong-channel timeout malformed empty unknown missing; do
  clear_log
  AFTER=$state reject publish
  has "npm publish $file"
  if grep -q '^gh release create' "$box/log"; then fail "notes after $state"; fi
done
clear_log
REMOTE=yes REGISTRY=match publish
has 'gh release create'
if grep -Eq 'npm publish|git push' "$box/log"; then fail "matching retry wrote again"; fi
clear_log
FAIL_NPM=1 reject publish
has 'git push --atomic'
if grep -q 'gh release create' "$box/log"; then fail "release before npm"; fi
clear_log
REMOTE=yes publish
has "npm publish $file --provenance --access public --tag latest"
for term in 'Breaking' 'Skill API 1' 'agent-lyceum-skill' 'verified' 'external' 'Home' 'projects' 'IDs' 'help' 'version' 'run' 'status' 'Skill'; do has "$term"; done
for op in install update remove; do has "npx agent-lyceum@$VERSION skill $op"; done
for term in 'fresh v1' '~/.config/agent-lyceum/' 'AGENT_LYCEUM_CONFIG_HOME' '~/.local/share/agent-lyceum/' 'AGENT_LYCEUM_DATA_HOME' 'must not overlap' 'v1 records only'; do
  grep -Fq -- "$term" "$box/notes" || fail "release notes missing $term"
done
if grep -q 'git push' "$box/log"; then fail "retry pushed"; fi
clear_log
REMOTE=yes REGISTRY=match EXISTS=yes publish
has 'gh release view'
if grep -Eq 'npm publish|gh release create|git push' "$box/log"; then fail "duplicate"; fi
for kind in draft wrong-tag flag empty source skill unavailable unreadable; do
  REMOTE=yes REGISTRY=match EXISTS=$kind unsafe "retry=$kind"
done
[[ $failures == 0 ]] || fail "release collision"
clear_log
VERSION=1.11.0-beta.1
reject publish
no_writes
: > "$GITHUB_OUTPUT"
bash scripts/pack-release.sh
file=$(awk -F= '/^tarball=/{print $2}' "$GITHUB_OUTPUT")
SHA256=$(awk -F= '/^sha256=/{print $2}' "$GITHUB_OUTPUT")
publish
has '--tag next'
has '--prerelease'
VERSION=1.11.0-rc.11
: > "$GITHUB_OUTPUT"
bash scripts/pack-release.sh
file=$(awk -F= '/^tarball=/{print $2}' "$GITHUB_OUTPUT")
SHA256=$(awk -F= '/^sha256=/{print $2}' "$GITHUB_OUTPUT")
REMOTE=yes REGISTRY=also-latest unsafe prerelease-latest
TARGET=1.11.0-rc.12 unsafe next
[[ $failures == 0 ]] || fail "next regression"
clear_log
TARGET=1.11.0-rc.9 publish
has '--tag next'
has 'gh release view'
[[ $(grep -c '^npm view ' "$box/log") -eq 4 && $(wc -l < "$box/caches") -eq 4 ]] || fail "private registry refresh"
clear_log
BLOCK=1 bash scripts/publish-release.sh lyceum-ctx-tool 9.1.0 "$file"
has 'git tag ctx-v9.1.0'
has '--latest=false'
has 'ctx change'
if grep -Eq 'skill-release|npm pkg|refs/heads/main' "$box/log"; then fail "ctx isolation"; fi

# 4. Flaky list
gh() {
  case "$1 $2" in
    "issue list") cat "$box/issue" 2> /dev/null || true ;;
    "issue create") echo 7 > "$box/issue"; echo https://example.invalid/issues/7 ;;
    "issue comment") echo "$3 $5" >> "$box/comments" ;;
    *) return 1 ;;
  esac
}
stub gh
export GITHUB_SHA=abc GITHUB_SERVER_URL=https://example.invalid GITHUB_REPOSITORY=o/r GITHUB_RUN_ID=1
mkdir "$box/flaky"
bash "$scripts/report-flaky.sh" "$box/flaky" > /dev/null
bash "$scripts/report-flaky.sh" "$box/absent" > /dev/null
[[ ! -e "$box/comments" ]] || fail "flaky: nothing to report"
mkdir "$box/flaky/flaky-Linux-node22-attempt1"
echo test/a.test.ts > "$box/flaky/flaky-Linux-node22-attempt1/flaky-Linux-node22-attempt1.txt"
bash "$scripts/report-flaky.sh" "$box/flaky" > /dev/null
bash "$scripts/report-flaky.sh" "$box/flaky" > /dev/null
[[ "$(grep -c '^7 - `test/a.test.ts` (Linux-node22-attempt1)$' "$box/comments")" == 2 ]] || fail "flaky: comment"
# A single artifact is unpacked without its own directory.
mkdir "$box/one" && echo test/b.test.ts > "$box/one/flaky-macOS-node22-attempt1.txt"
bash "$scripts/report-flaky.sh" "$box/one" > /dev/null
grep -q '^7 - `test/b.test.ts` (macOS-node22-attempt1)$' "$box/comments" || fail "flaky: one artifact"
echo "release scripts ok"
