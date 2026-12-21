import { describe, expect, it } from "vitest";
import { parseEvidence, selectRows } from "../web/src/client/evidence.js";

const legacy = { version: 1, project: "p", run: "r", kind: "legacy" };
const blocked = {
  ...legacy, kind: "blocked", blockers: ["missing"], canResume: false, canReverify: true,
};
const digest = "a".repeat(64);
const sourceSha = "b".repeat(40);
const row = {
  id: "A", label: "結果", kind: "ac", required: true, bindingId: digest,
  method: "observation", expected: "ok", actual: "ok", status: "PASS", ref: "report:1",
};
const event = { seq: 1, stage: "verify", status: "PASS", rowIds: ["A"] };
const matrix = {
  ...blocked, kind: "matrix", blockers: [], freshness: "current", snapshotId: digest,
  epoch: 1, bindingId: digest, sourceSha, scope: ["src"], requirementsDigest: digest,
  dependenciesDigest: digest, environmentDigest: digest, fixturesDigest: digest,
  taskOutcome: "completed", mandatory: "PASS",
  review: { required: true, completed: true, verdict: "pass", approved: true },
  delivery: { repo: "p", ref: "refs/heads/main", sha: sourceSha, observed: true, eligible: true },
  timeline: [event, { ...event, seq: 2, rowIds: [] }],
  rows: [row, { ...row, id: "B", kind: "check", method: "command", checkId: "B" }],
};
const stale = {
  ...matrix, freshness: "stale", mandatory: "BLOCKED", blockers: ["changed"],
  review: { ...matrix.review, approved: false }, delivery: { ...matrix.delivery, eligible: false },
};
const parse = (input: unknown) => parseEvidence(input, "p", "r");

describe("Solo evidence", () => {
  it("requires approval unless exempt with no verdict", () => {
    const review = { required: true, completed: false, approved: false, verdict: null };
    const pending = { ...matrix, review, delivery: stale.delivery };
    expect(parse(pending)).toEqual(pending);
    expect(() => parse({ ...pending, delivery: matrix.delivery })).toThrow();
    const exempt = { ...matrix, review: { ...review, required: false } };
    expect(parse(exempt)).toEqual(exempt);
    for (const verdict of ["fail", "changes_requested"]) {
      expect(() => parse({ ...exempt, review: { ...exempt.review, completed: true, verdict } })).toThrow();
    }
  });

  it("requires a boolean review policy", () => {
    const review = { completed: true, verdict: "pass", approved: true };
    expect(() => parse({ ...matrix, review })).toThrow();
    expect(() => parse({ ...matrix, review: { ...review, required: "true" } })).toThrow();
  });

  it("keeps complete blocked evidence and missing check placeholders", () => {
    const detail = { ...row, status: "BLOCKED" };
    const missing = { ...detail, id: "B", kind: "check", method: "command",
      expected: null, actual: null, ref: null, reason: "Missing or mismatched evidence" };
    const input = { ...matrix, mandatory: "BLOCKED", delivery: stale.delivery,
      blockers: ["A: BLOCKED", "B: missing"], rows: [detail, missing] };
    expect(parse(input)).toEqual(input);
    expect(() => parse({ ...input, rows: [{ ...detail, actual: null }, missing] })).toThrow();
    expect(() => parse({ ...input, rows: [detail, { ...missing, checkId: "C" }] })).toThrow();
  });

  it("resolves command links to checks and validates logical identifiers", () => {
    const check = { ...row, kind: "check", id: "B", method: "command", checkId: "B" };
    const command = { ...row, method: "command", checkId: "B" };
    const linked = { ...matrix, rows: [command, check] };
    expect(parse(linked)).toEqual(linked);
    for (const rows of [
      [row, { ...row, id: "../bad" }], [{ ...row, ref: "/tmp/log" }],
      [{ ...row, checkId: "B" }, check], [{ ...command, checkId: "A" }, check],
      [command], [row, { ...check, method: "observation" }],
      [row, { ...check, checkId: "C" }, { ...check, id: "C", checkId: "C" }],
      [row, { ...row, id: "B", kind: "check", method: "command" }],
    ]) expect(() => parse({ ...matrix, rows }), JSON.stringify(rows)).toThrow();
  });

  it("accepts confirmed variants and preserves historical verdict separately", () => {
    for (const value of [legacy, blocked, matrix, stale]) expect(parse(value)).toEqual(value);
  });

  it("selects only linked rows and never expands an empty or unknown event", () => {
    const view = parse(matrix);
    if (view.kind !== "matrix") throw Error("matrix expected");
    expect(selectRows(view, null)).toEqual(matrix.rows);
    expect(selectRows(view, 1)).toEqual([row]);
    expect(selectRows(view, 2)).toEqual([]);
    expect(selectRows(view, 3)).toEqual([]);
  });

  it.each(["FAIL", "BLOCKED", "NOT RUN"])("retains %s with reasoned gaps", (status) => {
    const input = { ...stale, rows: [{ ...row, status, reason: "gap",
      ...(status === "FAIL" ? {} : { actual: null, expected: null, ref: null }) }] };
    expect(parse(input)).toEqual(input);
  });

  it("rejects invalid identities, variants and contradictory claims", () => {
    expect(parse(matrix)).toEqual(matrix);
    for (const bad of [
      null, [], {}, { ...legacy, version: 2 }, { ...legacy, project: "x" }, { ...legacy, run: "x" },
      { ...matrix, kind: "legacy" }, { ...blocked, canResume: true }, { ...blocked, blockers: [] },
      { ...blocked, review: matrix.review }, { ...matrix, canReverify: "false" },
      { ...matrix, taskOutcome: "done" }, { ...matrix, epoch: 0 }, { ...matrix, scope: [] },
      { ...matrix, requirementsDigest: "a" }, { ...matrix, sourceSha: "b" },
      { ...matrix, rows: [] }, { ...matrix, rows: [row, row] },
      { ...matrix, review: { ...matrix.review, verdict: "fail" } },
      { ...matrix, delivery: { ...matrix.delivery, observed: false } },
      { ...matrix, blockers: ["stop"] }, { ...matrix, mandatory: "FAIL" },
      { ...stale, review: matrix.review }, { ...stale, delivery: matrix.delivery },
      { ...stale, mandatory: "PASS" }, { ...stale, canResume: true },
    ]) expect(() => parse(bad), JSON.stringify(bad)).toThrow();
  });

  it("rejects invalid row details and broken event links", () => {
    expect(parse(matrix)).toEqual(matrix);
    for (const patch of [
      { bindingId: "c".repeat(64) }, { method: "shell" }, { required: "true" },
      { status: "pass" }, { status: "FAIL" }, { actual: null, reason: "missing" },
      { status: "BLOCKED", ref: null }, { kind: "other" },
    ]) expect(() => parse({ ...matrix, rows: [{ ...row, ...patch }] })).toThrow();
    for (const timeline of [
      ...[0, 1.5, Number.MAX_SAFE_INTEGER + 1].map((seq) => [{ ...event, seq }]),
      [event, event], [...matrix.timeline].reverse(), [{ ...event, rowIds: ["A", "A"] }],
      [{ ...event, rowIds: ["X"] }], [{ ...event, status: "ok" }],
    ]) expect(() => parse({ ...matrix, timeline })).toThrow();
  });
});
