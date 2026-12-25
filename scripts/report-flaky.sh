#!/usr/bin/env bash
# Adds the flaky test files of this workflow run to the open "Flaky tests" issue.
# Usage: report-flaky.sh <dir with the downloaded flaky-* artifacts>
set -euo pipefail
mkdir -p "$1" # absent when no job uploaded a list
# Each file is named after its job: download-artifact makes no directory when only one artifact matches.
list=$(find "$1" -name 'flaky-*.txt' -print0 | while IFS= read -r -d '' file; do
  job=$(basename "$file" .txt)
  sed "s|.*|- \`&\` (${job#flaky-})|" "$file"
done | sort -u)
[[ -n "$list" ]] || { echo "No flaky tests in this run"; exit 0; }

title="Flaky tests"
number=$(gh issue list --state open --search "\"$title\" in:title" --json number,title \
  --jq "[.[] | select(.title == \"$title\")][0].number // empty")
if [[ -z "$number" ]]; then
  url=$(gh issue create --title "$title" --body "Test files that failed in a full CI run and passed when rerun alone. CI adds a comment per run. Fix the cause and close this issue; CI opens a new one if it happens again.")
  number=${url##*/}
fi
gh issue comment "$number" --body "$list

Commit ${GITHUB_SHA}: ${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
