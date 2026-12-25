#!/usr/bin/env bash
# Checks the release scripts against stubbed gh/npm and a local origin, so nothing can reach GitHub or npm.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
scripts="$PWD/scripts"
fail() { echo "✗ $*" >&2; exit 1; }
box=$(mktemp -d)
trap 'rm -rf "$box"' EXIT
export box
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.invalid GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.invalid

# 1. What main CI already checked
sha=$(git rev-parse HEAD)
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
export -f gh
gate() { [[ "$(bash "$scripts/release-gate.sh" | tr '\n' ' ')" == "linux=$1 macos=$2 " ]] || fail "gate: $scenario must give linux=$1 macos=$2"; }
for scenario in missing pending retry wrong; do gate run run; done
for scenario in skipped partial; do gate run reuse; done
scenario=no-mac; gate reuse run
for scenario in failed mac-failed unavailable; do
  if bash "$scripts/release-gate.sh" > /dev/null 2>&1; then fail "gate: $scenario must stop the release"; fi
done
scenario=success; gate reuse reuse

# 2. Next version
git init -q --bare -b main "$box/origin"
git clone -q "$box/origin" "$box/work" 2> /dev/null
cd "$box/work"
git checkout -q -B main
echo '{"name":"agent-lyceum","version":"1.9.0"}' > package.json
git add . && git commit -qm first && git tag v1.9.0 && git tag v1.10.0 && git tag ctx-v9.0.0 && git push -q origin main --tags
next() { bash "$scripts/next-version.sh" "$1" 2> /dev/null; }
[[ "$(next patch) $(next minor) $(next major) $(next 1.10.1) $(next 1.11.0-beta.1)" == "1.10.1 1.11.0 2.0.0 1.10.1 1.11.0-beta.1" ]] || fail "next version"
for bad in "" 1.10.0 1.9.5 1.10.0-beta.1 v2.0.0 '1.11.0;x'; do
  if next "$bad" > /dev/null; then fail "next version accepted '$bad'"; fi
done
[[ "$(bash "$scripts/next-version.sh" minor ctx-v)" == 9.1.0 ]] || fail "next version: ctx-v counts its own tags"

# 3. Publish: only after everything passed, and safe to rerun
gh() {
  case "$1 $2" in
    "release view") grep -qx "$3" "$box/releases" 2> /dev/null ;;
    "release create") echo "$3" >> "$box/releases"; echo "$*" >> "$box/log" ;;
    *) return 1 ;;
  esac
}
npm() {
  case "$1" in
    view) grep -qx "$2" "$box/npm" 2> /dev/null && echo published ;;
    publish)
      [[ "$scenario" != npm-down ]] || return 1
      echo "$PACKAGE@$VERSION" >> "$box/npm"; echo "$*" >> "$box/log" ;;
    *) command npm "$@" ;;
  esac
}
export -f gh npm
verified=$(git rev-parse HEAD)
export PACKAGE=agent-lyceum
publish() { export VERSION=$1; git checkout -q --detach "$verified"; git tag -d "v$1" > /dev/null 2>&1 || true; bash "$scripts/publish-release.sh" "$PACKAGE" "$1" pkg.tgz > "$box/out" 2>&1; }

scenario=npm-down
if publish 1.11.0; then fail "publish: npm failure must fail"; fi
[[ ! -e "$box/releases" ]] || fail "publish: no Release before npm has the version"
scenario=ok
publish 1.11.0 || { cat "$box/out"; fail "publish: rerun must continue"; }
[[ "$(git ls-remote origin refs/heads/main | cut -f1)" == "$(git rev-parse v1.11.0)" ]] || fail "publish: main must be the version commit"
[[ "$(git rev-parse v1.11.0^)" == "$verified" && "$(git show v1.11.0:package.json | jq -r .version)" == 1.11.0 ]] || fail "publish: version commit"
[[ "$(git diff --name-only "$verified" v1.11.0)" == package.json ]] || fail "publish: version commit must only touch package.json"
publish 1.11.0 || fail "publish: a finished release must be a no-op"
[[ "$(wc -l < "$box/npm") $(wc -l < "$box/releases")" =~ ^\ *1\ +1$ ]] || fail "publish: published twice"
if publish 1.12.0; then fail "publish: main moved, must stop"; fi
[[ -z "$(git ls-remote origin refs/tags/v1.12.0)" ]] || fail "publish: main moved, must not tag"
verified=$(git ls-remote origin refs/heads/main | cut -f1)
publish 1.12.0-beta.1 || { cat "$box/out"; fail "publish: prerelease"; }
grep -q -- '--tag next' "$box/log" && grep -q -- '--prerelease' "$box/log" || fail "publish: prerelease must use next"
grep -q -- '--generate-notes --notes-start-tag v1.10.0$' "$box/log" || fail "publish: notes must start at the previous version"

# lyceum-ctx-tool: a tag on the verified commit, and main stays as it is even when it moved
PACKAGE=lyceum-ctx-tool
mkdir -p packages/lyceum-ctx-tool && echo x > packages/lyceum-ctx-tool/a && git add packages && git commit -qm "ctx change" && git push -q origin HEAD:main
verified=$(git rev-parse HEAD)
git commit -q --allow-empty -m "later work" && git push -q origin HEAD:main
main=$(git rev-parse HEAD)
scenario=npm-down
if publish 9.1.0; then fail "ctx: npm failure must fail"; fi
if grep -qx ctx-v9.1.0 "$box/releases"; then fail "ctx: no Release before npm has the version"; fi
scenario=ok
publish 9.1.0 || { cat "$box/out"; fail "ctx: rerun must continue"; }
publish 9.1.0 || fail "ctx: a finished release must be a no-op"
[[ "$(git rev-parse ctx-v9.1.0)" == "$verified" && "$(git ls-remote origin refs/heads/main | cut -f1)" == "$main" ]] || fail "ctx: tag the verified commit, leave main"
[[ "$(grep -c '^release create ctx-v9.1.0 .*--latest=false' "$box/log")" == 1 ]] && grep -qx -- '- ctx change' "$box/log" || fail "ctx: Release"
if grep -q 'later work' "$box/log"; then fail "ctx: notes list only the package"; fi
verified=$main
if publish 9.1.0; then fail "ctx: a tag of another commit must stop"; fi

# 4. Flaky list
gh() {
  case "$1 $2" in
    "issue list") cat "$box/issue" 2> /dev/null || true ;;
    "issue create") echo 7 > "$box/issue"; echo https://example.invalid/issues/7 ;;
    "issue comment") echo "$3 $5" >> "$box/comments" ;;
    *) return 1 ;;
  esac
}
export -f gh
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
