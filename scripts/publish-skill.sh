#!/usr/bin/env bash
set -euo pipefail
. scripts/npm-object.sh
version=$1
file=$2
name=agent-lyceum-skill
tag=skill-v$version
[[ $GITHUB_REF == refs/heads/main && "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]] || exit 1
[[ "$(node scripts/skill-version.mjs "$version")" == "$version" ]] || exit 1
[[ -f $file && ! -L $file ]] || exit 1
tar -xOzf "$file" package/package.json | jq -e --arg v "$version" --arg n "$name" '.name==$n and .version==$v and .lyceumApi==1' >/dev/null
[[ "$(tar -xOzf "$file" package/skills/lyceum/VERSION)" == "$version" ]] || exit 1
sri="sha512-$(openssl dgst -sha512 -binary < "$file" | openssl base64 -A)"
# A new package staged through npm has one public placeholder before its first release.
placeholder_only() {
  [ "$#" -eq 2 ] && [ -n "$1" ] && [ "$2" = "0.1.0" ] || return 1
  jq -e -s --arg name "$1" '
    length == 1
    and (.[0] | type == "object"
      and .name == $name
      and (.versions == "0.0.0-stage" or .versions == ["0.0.0-stage"])
      and .["dist-tags"] == {"latest": "0.0.0-stage"})
  ' >/dev/null 2>&1
}

# stdin: raw view JSON; args: name version
check_before() {
  local doc
  doc=$(norm_one) || return 1
  printf '%s' "$doc" | jq -e --arg n "$1" --arg v "$2" '
    def stable: type == "string" and
      test("\\A(0|[1-9][0-9]{0,14})(\\.(0|[1-9][0-9]{0,14})){2}\\z");
    def core: split(".") | map(tonumber);
    (.versions | if type == "string" then [.] else . end) as $vs
    | .["dist-tags"].latest as $l
    | ($v | stable) and .name == $n
      and ($vs | type == "array" and length > 0)
      and all($vs[]; type == "string" and . != $v)
      and ($l | stable) and any($vs[]; . == $l)
      and all($vs[] | select(stable); core < ($v | core))
  ' >/dev/null
}

# stdin: raw view JSON; args: name version integrity
check_after() {
  local doc
  doc=$(norm_one) || return 1
  printf '%s' "$doc" | jq -e --arg n "$1" --arg v "$2" --arg i "$3" '
    ($i | test("\\Asha512-[A-Za-z0-9+/]{86}==\\z"))
    and .name == $n and .version == $v
    and (.["dist.integrity"] // .dist.integrity) == $i
  ' >/dev/null
}

registry=https://registry.npmjs.org
view() (
  cache=$(mktemp -d)
  trap 'rm -rf -- "$cache"' EXIT
  npm view "$@" --registry="$registry" --prefer-online --fetch-retries=0 --cache="$cache" --json
)
verify() {
  view "$name@$version" name version dist | check_after "$name" "$version" "$sri" &&
  view "$name" name dist-tags | norm_one | jq -e --arg n "$name" --arg v "$version" \
    '.name==$n and .["dist-tags"].latest==$v' >/dev/null
}
# A missing package is allowed only on the first release, with a public registry 404.
response=$(mktemp)
trap 'rm -f "$response"' EXIT
code=$(curl --silent --show-error --max-time 20 -o "$response" -w '%{http_code}' "$registry/$name")
present=false
case "$code" in
  200)
    listing=$(view "$name" name versions dist-tags | norm_one)
    if jq -e --arg v "$version" '.versions | arrays | index($v) != null' <<<"$listing" >/dev/null; then
      verify
      present=true
    elif placeholder_only "$name" "$version" <<<"$listing"; then
      [[ -z "$(git tag --list 'skill-v*')" ]] || exit 1
    else
      check_before "$name" "$version" <<<"$listing"
    fi ;;
  404)
    [[ -z "$(git tag --list 'skill-v*')" && $version == 0.1.0 ]] || exit 1
    jq -e '.error=="Not found"' "$response" >/dev/null ;;
  *) echo "Cannot establish registry state" >&2; exit 1 ;;
esac
[[ "$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha)" == "$GITHUB_SHA" ]] || exit 1
tags=$(gh api --paginate "repos/$GITHUB_REPOSITORY/tags?per_page=100" --jq '.[].name')
if grep -Fxq "$tag" <<<"$tags"; then echo "Tag already exists" >&2; exit 1; fi
if [[ $present == false ]]; then
  npm publish "$(realpath "$file")" --provenance --access public --tag latest --registry="$registry"
fi
wait_npm verify
gh release create "$tag" --target "$GITHUB_SHA" --latest=false --title "$tag" \
  --notes "$name@$version · CLI API 1 · $GITHUB_SHA · $sri"
gh release view "$tag" --json tagName,isDraft --jq '[.tagName,.isDraft]'
