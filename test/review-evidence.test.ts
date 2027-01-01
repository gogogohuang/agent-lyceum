import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { criteria } from "../src/review-evidence.js";
import { collectFacts, gateWithFacts } from "../src/review-facts.js";
import { readLedger } from "../src/review-ledger.js";
import { submitReview } from "../src/review-submit.js";
import { evidenceReply, FAIL, makeReviewFixture, reply, type ReviewFixture } from "./review-fixture.js";

let fx: ReviewFixture;
afterEach(() => fx?.env.cleanup());
const input = () => ({ home: fx.env.home, project: "demo", implRunId: fx.runId });
const gate = () => gateWithFacts(collectFacts(input()));
const submit = (transform = (s: string) => s, verdict = "pass") =>
  submitReview({
    ...input(),
    reviewer: "fe-member",
    say: () => {},
    invoker: async (i) => reply(transform(evidenceReply(i.userPrompt, verdict).text)),
  });

it("includes checklist items, acceptance bullets and each follow-up", () => {
  expect(
    criteria([
      { label: "task", bytes: Buffer.from("Do this\n## Acceptance criteria\n- a\n- b") },
      { label: "followup:1.md", bytes: Buffer.from("Also\n- [ ] c") },
      { label: "repo:AGENTS.md", bytes: Buffer.from("Guidance") },
    ]),
  ).toEqual(["task", "task:L3", "task:L4", "followup-1", "followup-1:L2"]);
});

it.each(["pass", "fail", "changes_requested"])("records grounded %s and only delivers pass", async (verdict) => {
  fx = makeReviewFixture({ task: "## 驗收\n- a\n- b" });
  const r = await submit((s) => s.replaceAll("verify:1", "src/web/a.txt:2"), verdict);
  expect(r).toMatchObject({ ok: true, entry: { v: 2, verdict, evidence: { read_only: true, tree: fx.treeOf(fx.head), verify_index: 1 } } });
  expect(gate().ok).toBe(verdict === "pass");
  expect(collectFacts(input()).state?.outcome).toBe("partial");
});

it.each([
  ["pass", "missing", () => "Looks right.\nREVIEW_VERDICT: pass"],
  ["fail", "missing", () => "REVIEW_VERDICT: fail"],
  ["pass", "malformed", (s: string) => s.replace("REVIEW_EVIDENCE: {", "REVIEW_EVIDENCE: !")],
  ["pass", "blank", (s: string) => s.replace("verify:1", "  ")],
  ["pass", "nonexistent file", (s: string) => s.replace("verify:1", "missing:1")],
  ["pass", "line past EOF", (s: string) => s.replace("verify:1", "src/web/a.txt:3")],
  ["pass", "nonexistent command", (s: string) => s.replace("verify:1", "verify:2")],
  ["pass", "failed check", (s: string) => s.replace('"result":"pass"', '"result":"fail"')],
  ["pass", "missing check", (s: string) => s.replace(/,"checks":\[.*?\]/, ',"checks":[]')],
  [
    "changes_requested",
    "second finding missing",
    (s: string) => s.replace('"findings":["verify:1","verify:1"]', '"findings":["verify:1"]'),
  ],
  ["fail", "invalid finding", (s: string) => s.replace('"findings":["verify:1"', '"findings":["bad"')],
  ...["review_id", "input_digest", "head", "tree", "verify_digest"].map(
    (key) => ["pass", key, (s: string) => s.replace(`"${key}":"`, `"${key}":"wrong`)] as const,
  ),
] as const)("rejects %s with %s evidence", async (verdict, _name, change) => {
  fx = makeReviewFixture();
  expect(await submit(change, verdict)).toMatchObject({ ok: false, reason: "invalid-evidence", detail: expect.any(String) });
  expect(readLedger(fx.ledger).entries).toHaveLength(0);
  expect(gate().ok).toBe(false);
});

it("preserves an eligible pass and rejects replayed evidence on the next head", async () => {
  fx = makeReviewFixture();
  const first = await submit();
  if (!first.ok) throw Error(first.detail);
  expect(gate().ok).toBe(true);
  expect(await submit(() => first.text)).toMatchObject({
    ok: false, reason: "invalid-evidence", detail: expect.stringContaining("already"),
  });
  expect(gate().ok).toBe(true);
  fx.fix("src/web/a.txt", "another change");
  expect(await submit(s => s.replace(/"review_id":"[^"]+"/, '"review_id":"' + first.entry.review_id + '"'))).toMatchObject({
    ok: false,
    reason: "invalid-evidence",
    detail: expect.stringContaining("review_id"),
  });
  expect(gate()).toMatchObject({ ok: false, reason: "wrong-version" });
  expect(readLedger(fx.ledger).entries).toHaveLength(1);
});

it("voids an in-flight review when requirements change and requires fresh verify", async () => {
  fx = makeReviewFixture();
  expect(
    await submit((s) => {
      fs.appendFileSync(path.join(fx.runDir, "task.md"), "More work");
      return s;
    }),
  ).toMatchObject({ ok: false, reason: "voided" });
  expect(await submit()).toMatchObject({ ok: false, reason: "verify-stale" });
  expect(gate().ok).toBe(false);
});

it("checks the actual fallback even without a project cross_runtime flag", async () => {
  fx = makeReviewFixture({ reviewerExtra: "    fallback: [{ runtime: claude-code }]\n" });
  const r = await submitReview({
    ...input(),
    reviewer: "fe-member",
    say: () => {},
    invoker: async (i) => (i.agent.runtime === "codex" ? FAIL("quota") : evidenceReply(i.userPrompt)),
  });
  expect(r).toMatchObject({ ok: false, reason: "runtime-policy", detail: expect.stringContaining("fallback") });
  expect(gate().ok).toBe(false);
});

it.each(["reply", "verify", "commands", "runtime", "head", "failed", "skipped", "exhausted"])("rechecks %s at delivery", async (change) => {
  fx = makeReviewFixture();
  const r = await submit();
  if (!r.ok) throw Error(r.detail);
  if (change === "reply") fs.appendFileSync(path.join(fx.runDir, "reviews", r.entry.review_id + ".md"), "edited");
  if (change === "verify") fx.setState((s) => s.verify!.push({ ...s.verify![0]! }));
  if (change === "commands") fx.env.editProjectYaml((y) => y.replace('"true"', '"echo ok"'));
  if (change === "runtime")
    fx.setState((s) => {
      delete s.wakes[0]!.runtime;
    });
  if (change === "head")
    fx.setState((s) => {
      s.verify![0]!.head = fx.base;
    });
  if (change === "failed")
    fx.setState((s) => {
      s.verify![0]!.commands[0]!.exit = 1;
    });
  if (change === "skipped" || change === "exhausted")
    fx.setState((s) => {
      s.review = change;
    });
  expect(gate().ok).toBe(false);
});

it("requires a new head, verification and review after a rejected change", async () => {
  fx = makeReviewFixture();
  expect(await submit(undefined, "changes_requested")).toMatchObject({ ok: true });
  expect(await submit()).toMatchObject({ ok: false, reason: "verify-stale" });
  fx.fix("src/web/b.txt", "fix\n");
  expect(gate().ok).toBe(false);
  expect(await submit()).toMatchObject({ ok: true });
  expect(gate().ok).toBe(true);
});

it("accepts a separate same-runtime Solo review in a fresh read-only session and rechecks policy", async () => {
  fx = makeReviewFixture({ reviewerRuntime: "claude-code" });
  const result = await submitReview({
    ...input(), reviewer: "fe-member", say: () => {},
    invoker: async i => {
      expect(i.sessionId).toBeUndefined();
      expect(i.policy).toMatchObject({ allowDirs: [], allowFiles: [] });
      return evidenceReply(i.userPrompt);
    },
  });
  expect(result).toMatchObject({ ok: true, entry: { reviewer_agent: "fe-member", evidence: { read_only: true } } });
  expect(gate().ok).toBe(true);
  expect(await submitReview({ ...input(), reviewer: "lead" })).toMatchObject({ reason: "reviewer-is-implementer" });
  const recorded = fs.readFileSync(fx.ledger, "utf8");
  for (const reviewer_agent of ["lead", undefined]) {
    fs.writeFileSync(fx.ledger, JSON.stringify({ ...JSON.parse(recorded), reviewer_agent }) + "\n");
    expect(gate().ok).toBe(false);
  }
  fs.writeFileSync(fx.ledger, recorded);
  fx.env.editProjectYaml(y => y.replace("verify:", "verify:\n  cross_runtime: true"));
  expect(gate()).toMatchObject({ ok: false, reason: "runtime-policy" });
});
