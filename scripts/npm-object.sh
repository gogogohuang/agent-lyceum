# Accept one npm JSON record on npm 10 and npm 12. Reject ambiguous input.
norm_one() {
  jq -ces '
    if length != 1 then error("expected one JSON document") else .[0] end
    | if type == "array" then
        if length == 1 then .[0] else error("expected one element") end
      else . end
    | if type == "object" then . else error("expected object") end'
}
