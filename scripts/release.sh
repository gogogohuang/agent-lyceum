#!/usr/bin/env bash
# 觸發 GitHub Actions 發版（npm-publish.yml）並等待結果。發布的是 origin/main，和本機檔案無關。
# 用法：npm run release -- <patch|minor|major|x.y.z> [--dry-run]
set -euo pipefail
die() { echo "❌ $*" >&2; exit 1; }
bump="" dry_run=false
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=true ;;
    -*) die "不認得的參數：$arg" ;;
    *) [[ -z "$bump" ]] || die "只能指定一個版本"; bump="$arg" ;;
  esac
done
[[ -n "$bump" ]] || die "用法：npm run release -- <patch|minor|major|x.y.z> [--dry-run]"
cd "$(git rev-parse --show-toplevel)"
git fetch -q origin main --tags
next=$(bash scripts/next-version.sh "$bump")
echo "將以 origin/main 發布 v$next：$(git log -1 --format='%h %s' origin/main)"
if [[ "$dry_run" == false ]]; then
  read -r -p "確定要發布嗎？(y/N) " answer
  [[ "$answer" == [yY] ]] || die "已取消"
fi
latest() { gh run list --workflow npm-publish.yml --event workflow_dispatch -L 1 --json databaseId --jq '.[0].databaseId // empty'; }
before=$(latest)
gh workflow run npm-publish.yml --ref main -f version="$next" -f dry_run="$dry_run"
for _ in {1..20}; do
  sleep 3
  id=$(latest)
  [[ -z "$id" || "$id" == "$before" ]] || break
done
[[ -n "$id" && "$id" != "$before" ]] || die "已觸發，但找不到執行紀錄。請到 GitHub Actions 查看 npm publish"
gh run watch "$id" --interval 30 --exit-status
