#!/usr/bin/env bash
# Last step of npm-publish.yml and npm-publish-ctx.yml, after every check has passed: tag, npm, GitHub Release.
# agent-lyceum also gets a version commit on main; the version of lyceum-ctx-tool only exists in its tag.
# Each part is skipped when it is already done, so "Re-run failed jobs" continues where it stopped.
# Usage: publish-release.sh <agent-lyceum|lyceum-ctx-tool> <version> <tarball>   (run on the verified commit)
set -euo pipefail
die() { echo "❌ $*" >&2; exit 1; }
package=$1 version=$2 tarball=$3
case "$package" in
  agent-lyceum) prefix=v ;;
  lyceum-ctx-tool) prefix=ctx-v ;;
  *) die "不認得的套件：$package" ;;
esac
tag="$prefix$version"
verified=$(git rev-parse HEAD)
pre=0
[[ "$version" != *-* ]] || pre=1
previous=$(git tag --list "$prefix*" --sort=-v:refname | grep -E "^${prefix}[0-9]+\.[0-9]+\.[0-9]+$" | grep -vxF "$tag" | head -1 || true)

if [[ -n "$(git ls-remote --tags origin "refs/tags/$tag")" ]]; then
  git fetch -q origin "refs/tags/$tag:refs/tags/$tag"
  released="$tag^{commit}"
  [[ "$package" != agent-lyceum ]] || released="$tag^{commit}^"
  [[ "$(git rev-parse "$released")" == "$verified" ]] || die "$tag 已存在，但不是從 $verified 發的版"
elif [[ "$package" == agent-lyceum ]]; then
  git fetch -q origin main
  [[ "$(git rev-parse FETCH_HEAD)" == "$verified" ]] || die "驗證期間 main 有新的 commit。什麼都沒發布，請重新發版"
  npm pkg set version="$version"
  git commit -q --allow-empty -m "$version" -- package.json
  git tag "$tag"
  git push --atomic origin "HEAD:refs/heads/main" "refs/tags/$tag"
else
  git tag "$tag"
  git push origin "refs/tags/$tag"
fi

if [[ -n "$(npm view "$package@$version" version 2> /dev/null || true)" ]]; then
  echo "$package@$version 已在 npm"
else
  dist_tag=latest
  [[ $pre == 0 ]] || dist_tag=next
  npm publish "$tarball" --provenance --access public --tag "$dist_tag"
fi

if gh release view "$tag" > /dev/null 2>&1; then
  echo "Release $tag 已存在"
else
  args=(--verify-tag --title "$tag")
  [[ $pre == 0 ]] || args+=(--prerelease)
  if [[ "$package" == agent-lyceum ]]; then
    args+=(--generate-notes)
    [[ -z "$previous" ]] || args+=(--notes-start-tag "$previous")
  else
    # Generated notes would list every pull request of the repository. "Latest" stays with agent-lyceum.
    args+=(--latest=false --notes "## $package $version

$(git log --format='- %s' "${previous:+$previous..}$verified" -- "packages/$package")")
  fi
  gh release create "$tag" "${args[@]}"
fi
echo "✅ 已發布 $tag"
