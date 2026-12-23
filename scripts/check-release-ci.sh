#!/usr/bin/env bash
# Only the first successful main push CI for this exact checkout qualifies.
set -euo pipefail
sha=$(git rev-parse HEAD)
runs=$(gh run list --workflow ci.yml --branch main --event push --commit "$sha" \
  --json databaseId,headSha,status,conclusion,attempt)
id=$(jq -er --arg sha "$sha" '
  select(length == 1) | .[0] |
  select(.headSha == $sha and .attempt == 1 and .status == "completed" and .conclusion == "success") |
  .databaseId' <<< "$runs") || {
  echo "❌ $sha 的 main CI 尚未首次全數通過，停止發版。請檢查 gh run list --commit $sha" >&2
  exit 1
}
# A skipped job can still leave a workflow green.
gh run view "$id" --json jobs,attempt,conclusion | jq -e '
  .attempt == 1 and .conclusion == "success" and
  ([.jobs[].name] | sort == ["macos", "test (22)", "test (24)"]) and
  all(.jobs[]; .conclusion == "success")' >/dev/null || {
  echo "❌ CI $id 未完整通過 Linux Node 22、24 和 macOS，停止發版" >&2
  exit 1
}
