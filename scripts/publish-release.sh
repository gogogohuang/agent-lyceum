#!/usr/bin/env bash
# Last step of npm-publish.yml, after every check has passed: version commit and tag, npm, GitHub Release.
# Each part is skipped when it is already done, so "Re-run failed jobs" continues where it stopped.
# Usage: publish-release.sh <version> <tarball>   (run on the verified commit)
set -euo pipefail
die() { echo "❌ $*" >&2; exit 1; }
version=$1 tarball=$2 tag="v$1"
verified=$(git rev-parse HEAD)
pre=0
[[ "$version" != *-* ]] || pre=1

if [[ -n "$(git ls-remote --tags origin "refs/tags/$tag")" ]]; then
  git fetch -q origin "refs/tags/$tag:refs/tags/$tag"
  [[ "$(git rev-parse "$tag^{commit}^")" == "$verified" ]] || die "$tag 已存在，但不是從 $verified 發的版"
else
  git fetch -q origin main
  [[ "$(git rev-parse FETCH_HEAD)" == "$verified" ]] || die "驗證期間 main 有新的 commit。什麼都沒發布，請重新發版"
  npm pkg set version="$version"
  git commit -q --allow-empty -m "$version" -- package.json
  git tag "$tag"
  git push --atomic origin "HEAD:refs/heads/main" "refs/tags/$tag"
fi

if [[ -n "$(npm view "agent-lyceum@$version" version 2> /dev/null || true)" ]]; then
  echo "agent-lyceum@$version 已在 npm"
else
  dist_tag=latest
  [[ $pre == 0 ]] || dist_tag=next
  npm publish "$tarball" --provenance --access public --tag "$dist_tag"
fi

if gh release view "$tag" > /dev/null 2>&1; then
  echo "Release $tag 已存在"
else
  args=(--verify-tag --generate-notes --title "$tag")
  [[ $pre == 0 ]] || args+=(--prerelease)
  gh release create "$tag" "${args[@]}"
fi
echo "✅ 已發布 $tag"
