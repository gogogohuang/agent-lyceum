#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
sha=$(git rev-parse HEAD)
export sha
gh() {
  case "$2" in
    list)
      case "$scenario" in
        missing) echo '[]'; return ;;
        unavailable) return 1 ;;
      esac
      jq -nc --arg sha "$sha" --arg s "$scenario" '
        [{databaseId:1,headSha:$sha,status:"completed",attempt:1,conclusion:"success"}]
        | if $s=="pending" then .[0].status="queued"
          elif $s=="failed" then .[0].conclusion="failure"
          elif $s=="retry" then .[0].attempt=2
          elif $s=="wrong" then .[0].headSha="other"
          else . end' ;;
    view)
      jq -nc --arg s "$scenario" '
        {attempt:1,conclusion:"success",jobs:(["macos","test (22)","test (24)"] | map({name:.,conclusion:"success"}))}
        | if $s=="skipped" then .jobs[0].conclusion="skipped"
          elif $s=="partial" then del(.jobs[1])
          else . end' ;;
    *) return 1 ;;
  esac
}
export -f gh
export scenario
for scenario in missing unavailable pending failed retry wrong skipped partial; do
  if bash scripts/check-release-ci.sh 2>/dev/null; then
    echo "Unexpected success: $scenario" >&2
    exit 1
  fi
done
scenario=success
bash scripts/check-release-ci.sh

# Use a local origin so an accidental push cannot reach GitHub.
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
git init -q -b main "$fixture"
mkdir "$fixture/scripts"
cp scripts/{release,check-release-ci}.sh "$fixture/scripts/"
cd "$fixture"
git add scripts
git -c user.name=test -c user.email=test@example.invalid commit -qm fixture
git remote add origin "$fixture"
sha=$(git rev-parse HEAD)
gh() {
  case "$1 $2" in
    "auth status") return 0 ;;
    "run list") printf '[{"databaseId":1,"headSha":"%s","attempt":1,"status":"completed","conclusion":"success"}]' "$sha" ;;
    "run view") echo '{"attempt":1,"conclusion":"success","jobs":[{"name":"macos","conclusion":"success"},{"name":"test (22)","conclusion":"success"},{"name":"test (24)","conclusion":"success"}]}' ;;
    *) return 1 ;;
  esac
}
pnpm() { [[ "$1" != test || "$scenario" != failed ]]; }
export -f gh pnpm
scenario=failed
if bash scripts/release.sh patch --dry-run >.git/log1 2>&1; then exit 1; fi
grep 'test 失敗' .git/log1
scenario=success
if bash scripts/release.sh patch --dry-run >.git/log2 2>&1; then exit 1; fi
grep '曾驗證失敗' .git/log2
