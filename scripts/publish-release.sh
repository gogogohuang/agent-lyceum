#!/usr/bin/env bash
# Last step of npm-publish.yml and npm-publish-ctx.yml, after every check has passed: tag, npm, GitHub Release.
# agent-lyceum also gets a version commit on main; the version of lyceum-ctx-tool only exists in its tag.
# Each part is skipped when it is already done, so "Re-run failed jobs" continues where it stopped.
# Usage: publish-release.sh <agent-lyceum|lyceum-ctx-tool> <version> <tarball>   (run on the verified commit)
set -euo pipefail
die() { echo "❌ $*" >&2; exit 1; }
package=$1 version=$2 tarball=$3
verify_artifact() {
  local digest
  [[ -f "$tarball" && ! -L "$tarball" && "${SHA256:-}" =~ ^[0-9a-f]{64}$ ]] || die "Missing artifact or SHA256"
  digest=$(shasum -a 256 < "$tarball")
  [[ "${digest%% *}" == "$SHA256" ]] || die "Artifact SHA256 mismatch"
}
case "$package" in
  agent-lyceum)
    prefix=v
    node scripts/skill-release.mjs --version "$version"
    skill="API 1 (independently distributed as agent-lyceum-skill)"
    [[ "${tarball##*/}" == "agent-lyceum-$version.tgz" ]] || die "Unexpected artifact for $version"
    verify_artifact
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

# Even --prefer-online can fall back to stale data on a timeout.
npm_view() (
  cache=$(mktemp -d) || exit 1
  trap 'rm -rf -- "$cache" || exit 1' EXIT
  npm view "$@" --cache="$cache" --json --prefer-online --fetch-retries=0 --fetch-timeout=15000
)

. scripts/npm-object.sh

# Only a successful package listing can establish absence. An npm error
# (including 404) is not permission to create a tag or publish.
check_registry() {
  local listing metadata
  listing=$(npm_view "$package" name versions dist-tags | norm_one) || die "Cannot query npm versions for $package"
  registry=$(jq -ser --arg v "$version" --arg channel "$dist_tag" '
    select(length == 1) | .[0]
    | select(.name == "agent-lyceum")
    | .versions as $versions | .["dist-tags"] as $tags
    | select(($versions | type) == "array" and ($versions | length) > 0
      and all($versions[]; type == "string" and test("^[0-9]+[.][0-9]+[.][0-9]+([-+][0-9A-Za-z.+-]+)?\\z"))
      and ($tags | type) == "object" and ($tags | has("latest"))
      and all($tags[]; . as $target | type == "string" and ($versions | index($target)) != null))
    | if ($versions | index($v)) == null then
        "missing:" + ($tags[$channel] // "")
      else
        select($tags[$channel] == $v and ($channel != "next" or $tags.latest != $v)) | "present"
      end
  ' <<< "$listing") || die "Invalid npm listing or wrong $dist_tag channel for $package@$version"
  if [[ "$registry" == missing:* ]]; then
    target=${registry#missing:}
    registry=missing
    if [[ -n "$target" ]]; then
      CURRENT="$target" CANDIDATE="$version" node --input-type=module -e '
        import { increases } from "./scripts/skill-release.mjs";
        if (!increases(process.env.CURRENT, process.env.CANDIDATE)) process.exitCode = 1;
      ' || die "Cannot advance npm $dist_tag from $target to $version"
    fi
  else
    metadata=$(npm_view "$package@$version" name version dist | norm_one) || die "Cannot query npm integrity for $version"
    jq -se --arg v "$version" --arg sri "$sri" '
      length == 1 and (.[0] | .name == "agent-lyceum" and .version == $v and .dist.integrity == $sri)
    ' <<< "$metadata" > /dev/null || die "npm version or SHA512 integrity mismatch for $package@$version"
  fi
}

confirm_published() {
  check_registry && [[ "$registry" == present ]]
}

verify_release() {
  local record
  record=$(gh release view "$tag" --json tagName,isDraft,isPrerelease,body) || die "Cannot read Release $tag"
  jq -se --arg tag "$tag" --argjson pre "$pre" --arg notes "$notes" '
    length == 1 and (.[0] | .tagName == $tag and .isDraft == false and .isPrerelease == ($pre == 1)
      and (.body | gsub("\r\n"; "\n") | . == $notes or startswith($notes + "\n")))
  ' <<< "$record" > /dev/null || die "Conflicting Release metadata or release notes for $tag"
}

# A failed view is ambiguous. Only a complete listing can prove absence.
check_release() {
  local releases
  releases=$(gh release list --limit 1000 --json tagName) || die "Cannot list Releases for $tag"
  release=$(jq -ser --arg tag "$tag" '
    select(length == 1) | .[0]
    | select(type == "array" and all(.[]; .tagName | type == "string" and length > 0))
    | if length < 1000 then map(select(.tagName == $tag)) | select(length <= 1) | length else empty end
  ' <<< "$releases") || die "Incomplete or ambiguous Release list for $tag"
  if [[ "$release" == 1 ]]; then verify_release; fi
}

remote=$(git ls-remote --tags origin "refs/tags/$tag")
registry=missing
if [[ "$package" == agent-lyceum ]]; then
  sri="sha512-$(openssl dgst -sha512 -binary < "$tarball" | openssl base64 -A)"
  check_registry
  [[ "$registry" == missing || -n "$remote" ]] || die "Existing npm version without remote $tag"
  notes="## Breaking changes — npm agent-lyceum@$version · Skill $skill
Verified source commit: $verified

Start with a fresh v1 workspace. Optional settings and custom personas belong in ~/.config/agent-lyceum/ (AGENT_LYCEUM_CONFIG_HOME). Runs, Eval and Memory persist in ~/.local/share/agent-lyceum/ (AGENT_LYCEUM_DATA_HOME). These roots must not overlap. History, search and resume use v1 records only. Leave older directories untouched.

The public CLI retains help, version and Skill management. Use the Lyceum Skill in Codex or Claude Code for former commands including init, project, run, resume, status, review, call, eval and tidy. Update external settings, scripts and automation that invoke those commands.

- Install: npx agent-lyceum@$version skill install
- Update: npx agent-lyceum@$version skill update
- Recover: npx agent-lyceum@$version skill remove then npx agent-lyceum@$version skill install. Keep the same v1 Data Home, projects and Run IDs. Do not delete configuration or history."
  check_release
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
  if [[ "$package" == agent-lyceum ]]; then
    initial=$target
    check_registry
    [[ "$registry" == missing && "$initial" == "$target" ]] || die "npm $dist_tag changed before publishing $version"
    verify_artifact
  fi
  npm publish "$tarball" --provenance --access public --tag "$dist_tag"
  if [[ "$package" == agent-lyceum ]]; then
    wait_npm confirm_published || die "Cannot confirm published $package@$version on npm"
  fi
fi

if [[ "$package" == agent-lyceum ]]; then
  check_release
elif gh release view "$tag" > /dev/null 2>&1; then
  release=1
else
  release=0
fi
if [[ "$release" == 1 ]]; then
  echo "Release $tag 已存在"
else
  args=(--verify-tag --title "$tag")
  [[ $pre == 0 ]] || args+=(--prerelease)
  if [[ "$package" == agent-lyceum ]]; then
    args+=(--generate-notes --notes "$notes")
    [[ -z "$previous" ]] || args+=(--notes-start-tag "$previous")
  else
    # Generated notes would list every pull request of the repository. "Latest" stays with agent-lyceum.
    args+=(--latest=false --notes "## $package $version

$(git log --format='- %s' "${previous:+$previous..}$verified" -- "packages/$package")")
  fi
  gh release create "$tag" "${args[@]}"
  if [[ "$package" == agent-lyceum ]]; then verify_release; fi
fi
echo "✅ 已發布 $tag"
