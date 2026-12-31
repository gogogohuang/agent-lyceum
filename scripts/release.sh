#!/usr/bin/env bash
# 觸發 GitHub Actions 發版並等待結果：預設 agent-lyceum（npm-publish.yml），--ctx 為 lyceum-ctx-tool（npm-publish-ctx.yml）。
# 發布的是 origin/main，和本機檔案無關。
# 用法：npm run release -- <patch|minor|major|x.y.z> [--ctx] [--dry-run]
set -euo pipefail
die() { echo "❌ $*" >&2; exit 1; }
bump="" dry_run=false prefix=v workflow=npm-publish.yml
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=true ;;
    --ctx) prefix=ctx-v workflow=npm-publish-ctx.yml ;;
    -*) die "不認得的參數：$arg" ;;
    *) [[ -z "$bump" ]] || die "只能指定一個版本"; bump="$arg" ;;
  esac
done
[[ -n "$bump" ]] || die "用法：npm run release -- <patch|minor|major|x.y.z> [--ctx] [--dry-run]"
cd "$(git rev-parse --show-toplevel)"
if [[ "$dry_run" == true && "$prefix" == v ]]; then
  next=$(bash scripts/next-version.sh "$bump" "$prefix" --local)
  node scripts/skill-release.mjs --version "$next" --dry-run
  echo "Local preflight only: $prefix$next (local tags, no workflow dispatched)"
  exit 0
fi
git fetch -q origin main --tags
next=$(bash scripts/next-version.sh "$bump" "$prefix")
echo "將以 origin/main 發布 $prefix${next}：$(git log -1 --format='%h %s' origin/main)"
if [[ "$dry_run" == false ]]; then
  read -r -p "確定要發布嗎？(y/N) " answer
  [[ "$answer" == [yY] ]] || die "已取消"
fi
latest() { gh run list --workflow "$workflow" --event workflow_dispatch -L 1 --json databaseId --jq '.[0].databaseId // empty'; }
before=$(latest)
gh workflow run "$workflow" --ref main -f version="$next" -f dry_run="$dry_run"
for _ in {1..20}; do
  sleep 3
  id=$(latest)
  [[ -z "$id" || "$id" == "$before" ]] || break
done
[[ -n "$id" && "$id" != "$before" ]] || die "已觸發，但找不到執行紀錄。請到 GitHub Actions 查看 $workflow"
gh run watch "$id" --interval 30 --exit-status
