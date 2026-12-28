# Accept one npm JSON record on npm 10 and npm 12. Reject ambiguous input.
norm_one() {
  jq -ces '
    if length != 1 then error("expected one JSON document") else .[0] end
    | if type == "array" then
        if length == 1 then .[0] else error("expected one element") end
      else . end
    | if type == "object" then . else error("expected object") end'
}
# npm accepts a publish minutes before the version can be viewed. Repeat a check until it passes (about 10 minutes).
# Each attempt runs in a subshell, so the check may exit. Join its steps with &&: set -e is off inside a condition.
wait_npm() {
  local try tries=${NPM_WAIT_TRIES:-60} delay=${NPM_WAIT_DELAY:-10} log
  for ((try = 1; try <= tries; try++)); do
    if log=$("$@" 2>&1); then return 0; fi
    if ((try == 1)); then echo "Waiting for npm to list the published version" >&2; fi
    if ((try < tries)); then sleep "$delay"; fi
  done
  printf '%s\n' "$log" >&2
  return 1
}
