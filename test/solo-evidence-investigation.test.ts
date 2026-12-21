import { expect, it } from "vitest";
import { assertInvestigation } from "../src/solo-evidence-investigation.js";

const ac = '## Acceptance criteria\n- AC-01 Confirm | {"path":"src/a","start":1,"end":1,"expected":"one"}';
const follow = ac.replace("01 Confirm", "02 Second");
const bound = { repo: "/tmp/repo", sourceSha: "a".repeat(40) };
const observed = `Observed src/a:1-2 at ${"a".repeat(40)} in /tmp/repo within src: one, two`;
const requirements = 'INVESTIGATION {"externalSources":[],"machineCases":[]}';
const task = requirements + "\n" + ac.replace("Confirm", "Read local src/a");
const findings = 'FINDINGS {"facts":["obs.AC-01"],"hypotheses":["Possible cache delay"]}';

it("keeps simple local CLI, followup and configured check mappings", () => {
  assertInvestigation([ac, follow], observed, ["src"], bound);
  expect(() => assertInvestigation([ac], "Observed facts", ["src"], bound)).toThrow();
  assertInvestigation(['Trace the cache behavior\n## Acceptance criteria\n- AC-03 Unit | {"check":"unit"}', follow], findings.replace("01", "02"), ["src"], bound);
});

it("maps structured facts to local observations separately from hypotheses", () => {
  assertInvestigation([task], findings, ["src"], bound);
});

it("blocks unavailable required PR and omitted machine output cases", () => {
  const text = ac.replace("Confirm", "Inspect required PR #99 and verify machine output cases");
  expect(() => assertInvestigation([text], "Required PR #99 unavailable (403). Machine output cases not checked.", ["src"], bound)).toThrow();
});

it.each([
  ["undeclared external requirement", [ac.replace("Confirm", "Fetch incident archive")], observed],
  ["external followup", [ac, requirements.replace("[]", '["PR99"]') + "\n" + follow], observed],
  ["unverified machine output", [task.replace('Cases":[]', 'Cases":["json"]')], findings],
  ["mixed scope", [ac, follow.replace("src/", "src2/")], observed],
  ["wrong repo", [ac], observed.replace(bound.repo, "/tmp/wrong")],
  ["wrong revision", [ac], observed.replace(bound.sourceSha, "b".repeat(40))],
  ["wrong source", [ac], observed.replace("src/a", "src/b")],
  ["missing fact", [task, follow], findings],
  ["unknown row", [task], findings.replace("01", "03")],
  ["duplicate fact", [task], findings.replace('01"', '01","obs.AC-01"')],
  ["unstructured", [task], "Observed facts"],
  ["conflicting evidence", [task], findings + "\nRequired PR unavailable"],
  ["missing hypotheses", [task], findings.split(',"hypotheses"')[0] + "}"],
  ["duplicate requirement", [task.replace("[]", '["x"],"externalSources":[]')], findings],
  ["missing source", ['## Acceptance criteria\n- AC-01 Unit | {"check":"unit"}'], "Observed facts"],
  ["unchecked machine followup", [ac, "Check machine output\n" + follow], observed],
] as const)("blocks %s", (_, docs, body) => {
  expect(() => assertInvestigation([...docs], body, ["src"], bound)).toThrow();
});

const wrapped = "## Result\nRead source\n## Workflow evidence\nStage: cause-report\nStatus: pass\n" +
  observed + "\n## Verify done\n[]";
it("reads the frozen report and frontmatter", () => {
  assertInvestigation(["---\nworkflow: investigate\n---\nInspect source\n" + ac], wrapped, ["src"], bound);
});
it("does not let a valid citation override an unavailable result", () => {
  expect(() => assertInvestigation([ac], wrapped.replace("Read source", "Required PR #99 unavailable (403). Machine output cases not checked."), ["src"], bound)).toThrow();
});
it("rejects a citation for a sibling scope even when both scopes are configured", () => {
  expect(() => assertInvestigation([ac], observed.replace("within src", "within lib"), ["src","lib"], bound)).toThrow();
});
it("does not substitute an unrelated observation for a declared local path", () => {
  expect(() => assertInvestigation([task.replace("local src/a", "local src/b")], findings, ["src"], bound)).toThrow();
});
it("requires a separate declaration for a followup using structured labels", () => {
  expect(() => assertInvestigation([task, follow.replace("Second", "Read local src/a")],
    findings.replace('01"', '01","obs.AC-02"'), ["src"], bound)).toThrow();
});

it("accepts local prose and optional handoff failure without hiding missing evidence", () => {
  const docs = ["Investigate cache behavior\n" + ac.replace("Confirm", "Check cache default")];
  const report = wrapped.replace(observed, findings).replace("Read source", "Shared handoff unavailable due to sandbox permissions.");
  assertInvestigation(docs, report, ["src"], bound);
  expect(() => assertInvestigation(docs, report.replace("permissions.", "permissions. Source unavailable."), ["src"], bound)).toThrow();
});
