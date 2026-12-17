import { describe, expect, it } from "vitest";
import { checkVerdict, parseFindings } from "../src/review-findings.js";

const B = "FINDING: blocking in-scope | Missing a test for the empty case.";
const N = "FINDING: nit in-scope | Rename the helper.";
const O = "FINDING: blocking out-of-scope | The old module is also slow.";

describe("parseFindings (spec 36 D-08)", () => {
  it("reads every well-formed line, in order, with its severity, scope and text", () => {
    const text = `Some prose.\n${B}\n  ${N}  \nREVIEW_VERDICT: changes_requested\n${O}`;
    expect(parseFindings(text)).toEqual([
      { severity: "blocking", scope: "in-scope", text: "Missing a test for the empty case." },
      { severity: "nit", scope: "in-scope", text: "Rename the helper." },
      { severity: "blocking", scope: "out-of-scope", text: "The old module is also slow." },
    ]);
  });

  it("accepts CRLF and keeps a `|` inside the text", () => {
    expect(parseFindings("FINDING: nit out-of-scope | a | b\r\n")).toEqual([{ severity: "nit", scope: "out-of-scope", text: "a | b" }]);
  });

  it("skips lines that are not in the format instead of guessing", () => {
    const bad = ["FINDING: major in-scope | x", "FINDING: blocking somewhere | x", "FINDING: blocking in-scope x", "finding: blocking in-scope | x", "see FINDING: blocking in-scope | x", "FINDING: blocking in-scope |"];
    expect(parseFindings(bad.join("\n"))).toEqual([]);
  });
});

describe("checkVerdict (spec 36 D-09)", () => {
  const f = (...lines: string[]) => parseFindings(lines.join("\n"));

  it("only nits turns changes_requested into pass and keeps the raw verdict", () => {
    expect(checkVerdict("changes_requested", f(N))).toEqual({ ok: true, verdict: "pass", adjusted: { raw: "changes_requested" } });
  });

  it("a blocking out-of-scope finding is not a reason to change anything either", () => {
    expect(checkVerdict("changes_requested", f(O, N))).toEqual({ ok: true, verdict: "pass", adjusted: { raw: "changes_requested" } });
  });

  it("a blocking in-scope finding keeps changes_requested", () => {
    expect(checkVerdict("changes_requested", f(N, B))).toEqual({ ok: true, verdict: "changes_requested" });
  });

  it("changes_requested with no parseable finding is void: no-findings", () => {
    expect(checkVerdict("changes_requested", [])).toEqual({ ok: false, reason: "no-findings" });
  });

  it("pass with a blocking in-scope finding is void: inconsistent-verdict", () => {
    expect(checkVerdict("pass", f(B))).toEqual({ ok: false, reason: "inconsistent-verdict" });
  });

  it("pass with nits, out-of-scope findings or none stays pass", () => {
    expect(checkVerdict("pass", f(N, O))).toEqual({ ok: true, verdict: "pass" });
    expect(checkVerdict("pass", [])).toEqual({ ok: true, verdict: "pass" });
  });

  it("fail is unchanged whatever the findings", () => {
    expect(checkVerdict("fail", [])).toEqual({ ok: true, verdict: "fail" });
    expect(checkVerdict("fail", f(B, N))).toEqual({ ok: true, verdict: "fail" });
  });
});
