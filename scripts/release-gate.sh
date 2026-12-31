#!/usr/bin/env bash
# Decides what the release still has to check for the current commit, one line each for linux and macos:
#   reuse  the first main CI run of this commit already passed it
#   run    no such result (missing, unfinished, no machine, or only a rerun passed): check it in the release
# Fails when a check of this commit failed in main CI.
set -euo pipefail
sha=$(git rev-parse HEAD)
runs=$(gh run list --workflow ci.yml --branch main --event push --commit "$sha" \
  --json databaseId,headSha,status,attempt)
run=$(jq -c --arg sha "$sha" '[.[] | select(.headSha == $sha)][0] // empty' <<< "$runs")
if [[ -z "$run" ]] || ! jq -e '.status == "completed"' <<< "$run" > /dev/null; then
  printf 'linux=run\nmacos=run\n'
  exit 0
fi
# Look at each job: a macOS job that never got a machine is "cancelled" and turns the whole run red.
jobs=$(gh run view "$(jq -r .databaseId <<< "$run")" --json jobs)
failed=$(jq -r '[.jobs[] | select(.name | test("^(test|macos)\\b")) | select(.conclusion == "failure" or .conclusion == "timed_out") | .name] | join(", ")' <<< "$jobs")
if [[ -n "$failed" ]]; then
  echo "❌ $sha 的 main CI 沒有通過（${failed}），停止發版。請修正，或確認是機器問題後重跑該 CI" >&2
  exit 1
fi
jq -r --argjson attempt "$(jq .attempt <<< "$run")" '
  [.jobs[] | select(.conclusion == "success") | .name] as $passed
  | def gate($names): if $attempt == 1 and $names - $passed == [] then "reuse" else "run" end;
  "linux=" + gate(["test (22)", "test (24)", "test (26)"]), "macos=" + gate(["macos / macos"])' <<< "$jobs"
