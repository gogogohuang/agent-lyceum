#!/usr/bin/env bash
# Decides what the release still has to check on Linux for the current commit:
#   reuse  the first main CI run of this commit already passed every Node version
#   run    no such result (missing, unfinished, incomplete, or only a rerun passed): check it in the release
# Fails when main CI of this commit failed.
set -euo pipefail
sha=$(git rev-parse HEAD)
runs=$(gh run list --workflow ci.yml --branch main --event push --commit "$sha" \
  --json databaseId,headSha,status,conclusion,attempt)
run=$(jq -c --arg sha "$sha" '[.[] | select(.headSha == $sha)][0] // empty' <<< "$runs")
[[ -n "$run" ]] || { echo run; exit 0; }
if jq -e '.status == "completed" and .conclusion != "success"' <<< "$run" > /dev/null; then
  echo "❌ $sha 的 main CI 沒有通過，停止發版。請修正，或確認是機器問題後重跑該 CI" >&2
  exit 1
fi
jq -e '.status == "completed" and .attempt == 1' <<< "$run" > /dev/null || { echo run; exit 0; }
# A skipped job can still leave a workflow green.
gh run view "$(jq -r .databaseId <<< "$run")" --json jobs | jq -r '
  [.jobs[] | select(.conclusion == "success") | .name] as $passed
  | if ["test (22)", "test (24)", "test (26)"] - $passed == [] then "reuse" else "run" end'
