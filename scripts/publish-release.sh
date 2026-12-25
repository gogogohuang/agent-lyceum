#!/usr/bin/env bash
# Last step of npm-publish.yml and npm-publish-ctx.yml, after every check has passed: tag, npm, GitHub Release.
# agent-lyceum also gets a version commit on main; the version of lyceum-ctx-tool only exists in its tag.
# Each part is skipped when it is already done, so "Re-run failed jobs" continues where it stopped.
# Usage: publish-release.sh <agent-lyceum|lyceum-ctx-tool> <version> <tarball>   (run on the verified commit)
set -euo pipefail
die() { echo "❌ $*" >&2; exit 1; }
package=$1 version=$2 tarball=$3
case "$package" in
  agent-lyceum)
    prefix=v
    node scripts/skill-release.mjs --version "$version"
    skill=$(<skills/lyceum/VERSION)
    [[ "${tarball##*/}" == "agent-lyceum-$version.tgz" ]] || die "Unexpected artifact for $version"
    [[ -f "$tarball" && ! -L "$tarball" && "${SHA256:-}" =~ ^[0-9a-f]{64}$ ]] || die "Missing artifact or SHA256"
    digest=$(shasum -a 256 < "$tarball")
    [[ "${digest%% *}" == "$SHA256" ]] || die "Artifact SHA256 mismatch"
    ;;
  lyceum-ctx-tool) prefix=ctx-v ;;
  *) die "不認得的套件：$package" ;;
esac
tag="$prefix$version"
verified=$(git rev-parse HEAD)
pre=0
[[ "$version" != *-* ]] || pre=1
previous=$(git tag --list "$prefix*" --sort=-v:refname | grep -E "^${prefix}[0-9]+\.[0-9]+\.[0-9]+$" | grep -vxF "$tag" | head -1 || true)

dist_tag=latest
[[ $pre == 0 ]] || dist_tag=next

# Only a successful package listing can establish absence. An npm error
# (including 404) is not permission to create a tag or publish.
check_registry() {
  local listing metadata
  local options=(--json --prefer-online --fetch-retries=0 --fetch-timeout=15000)
  listing=$(npm view "$package" name versions dist-tags "${options[@]}") || die "Cannot query npm versions for $package"
  registry=$(jq -ser --arg v "$version" --arg channel "$dist_tag" '
    select(length == 1) | .[0]
    | select(.name == "agent-lyceum")
    | .versions as $versions | .["dist-tags"] as $tags
    | select(($versions | type) == "array" and ($versions | length) > 0
      and all($versions[]; type == "string" and test("^[0-9]+[.][0-9]+[.][0-9]+([-+][0-9A-Za-z.+-]+)?$"))
      and ($tags | type) == "object" and ($tags | has("latest"))
      and all($tags[]; . as $target | type == "string" and ($versions | index($target)) != null))
    | if ($versions | index($v)) == null then
        select(all($tags[]; . != $v)) | "missing"
      else
        select($tags[$channel] == $v and ($channel != "next" or $tags.latest != $v)) | "present"
      end
  ' <<< "$listing") || die "Invalid npm listing or wrong $dist_tag channel for $package@$version"
  if [[ "$registry" == present ]]; then
    metadata=$(npm view "$package@$version" name version dist "${options[@]}") || die "Cannot query npm integrity for $version"
    jq -se --arg v "$version" --arg sri "$sri" '
      length == 1 and (.[0] | .name == "agent-lyceum" and .version == $v and .dist.integrity == $sri)
    ' <<< "$metadata" > /dev/null || die "npm version or SHA512 integrity mismatch for $package@$version"
  fi
}

remote=$(git ls-remote --tags origin "refs/tags/$tag")
registry=missing
if [[ "$package" == agent-lyceum ]]; then
  sri="sha512-$(openssl dgst -sha512 -binary < "$tarball" | openssl base64 -A)"
  check_registry
  [[ "$registry" == missing || -n "$remote" ]] || die "Existing npm version without remote $tag"
fi
if [[ -n "$remote" ]]; then
  git fetch -q origin "refs/tags/$tag:refs/tags/$tag"
  # A tag may have appeared since checkout. Validate its release tree too.
  if [[ "$package" == agent-lyceum ]]; then
    node scripts/skill-release.mjs --version "$version"
  fi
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

if [[ "$package" == lyceum-ctx-tool && -n "$(npm view "$package@$version" version 2> /dev/null || true)" ]]; then
  registry=present
fi
if [[ "$registry" == present ]]; then
  echo "$package@$version 已在 npm"
else
  npm publish "$tarball" --provenance --access public --tag "$dist_tag"
  if [[ "$package" == agent-lyceum ]]; then
    check_registry
    [[ "$registry" == present ]] || die "Cannot confirm published $package@$version on npm"
  fi
fi

if gh release view "$tag" > /dev/null 2>&1; then
  echo "Release $tag 已存在"
else
  args=(--verify-tag --title "$tag")
  [[ $pre == 0 ]] || args+=(--prerelease)
  if [[ "$package" == agent-lyceum ]]; then
    args+=(--generate-notes --notes "## Breaking migration — npm agent-lyceum@$version · Skill $skill
Verified source commit: $verified

The public CLI retains help, version and Skill management. Use the Lyceum Skill in Codex or Claude Code for former commands including init, project, run, resume, status, review, call, eval and tidy. Update external settings, scripts and automation that invoke those commands.

- Install: npx agent-lyceum@$version skill install
- Update: npx agent-lyceum@$version skill update
- Recover: npx agent-lyceum@$version skill remove then npx agent-lyceum@$version skill install. Keep the same Lyceum Home, projects and Run IDs. Do not delete configuration or history.")
    [[ -z "$previous" ]] || args+=(--notes-start-tag "$previous")
  else
    # Generated notes would list every pull request of the repository. "Latest" stays with agent-lyceum.
    args+=(--latest=false --notes "## $package $version

$(git log --format='- %s' "${previous:+$previous..}$verified" -- "packages/$package")")
  fi
  gh release create "$tag" "${args[@]}"
fi
echo "✅ 已發布 $tag"
