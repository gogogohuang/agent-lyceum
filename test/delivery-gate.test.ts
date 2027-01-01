import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evaluateReviewGate, type GateFacts, type GateReason, type GateResult } from "../src/delivery-gate.js";
import { type LedgerEntry, readLedger } from "../src/review-ledger.js";

const here = path.dirname(fileURLToPath(import.meta.url));

const BASE = "b".repeat(40);
const HEAD = "a".repeat(40);
const OTHER = "e".repeat(40);
const TREE = "c".repeat(40);
const OTHER_TREE = "f".repeat(40);
const DIGEST = "d".repeat(64);

const entry = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  v: 1,
  impl_run_id: "run-1",
  review_id: "rev-1",
  base: BASE,
  head: HEAD,
  input_digest: DIGEST,
  verify_head: HEAD,
  impl_runtime: "claude-code",
  reviewer_runtime: "codex",
  reviewer_model: null,
  verdict: "pass",
  attempt_no: 1,
  at: "2026-12-16T00:00:00.000Z",
  ...over,
});

/** A fully valid set of facts: every rule holds, so the gate passes. Each case below changes exactly one field. */
type Run = NonNullable<GateFacts["run"]>;
const baseline = (): GateFacts & { run: Run } => ({
  run: {
    id: "run-1",
    base: BASE,
    head: HEAD,
    branchTip: HEAD,
    headTree: TREE,
    verify: { passed: true, diffHash: TREE },
    implRuntime: "claude-code",
  },
  inputDigest: DIGEST,
  verifyRequired: true,
  crossRuntimeRequired: true,
  ledger: { entries: [entry()], corrupt: false },
});

/** Replace the one ledger entry of the baseline with a changed copy. */
const withEntry = (over: Partial<LedgerEntry>) => (f: GateFacts) => {
  f.ledger = { ...f.ledger, entries: [entry(over)] };
};

const reasonOf = (r: GateResult): GateReason | "ok" => (r.ok ? "ok" : r.reason);

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o as object)) deepFreeze(v);
  }
  return o;
}

function facts(...changes: ((f: GateFacts & { run: Run }) => void)[]): GateFacts {
  const f = baseline();
  for (const c of changes) c(f);
  return f;
}

describe("evaluateReviewGate", () => {
  it("passes the valid baseline and returns the entry it relied on", () => {
    const r = evaluateReviewGate(baseline());
    expect(r).toEqual({ ok: true, entry: entry() });
  });

  // One case per reason; each changes exactly one field of the baseline.
  const cases: [GateReason, string, (f: GateFacts & { run: Run }) => void][] = [
    ["not-required", "completed read-only review has no implementation", f => {
      f.run = { id: "run-1", outcome: "completed" };
      f.report = { complete: true, changes: "rejected", tests: "not_run" };
    }],
    ["no-run", "run is undefined", (f) => { (f as GateFacts).run = undefined; }],
    ["run-failed", "the run failed after review", (f) => { f.run.outcome = "failed"; }],
    ["run-blocked", "the run is blocked after review", (f) => { f.run.outcome = "blocked"; }],
    ["not-committed", "run.head is undefined", (f) => { f.run.head = undefined; }],
    ["head-moved", "run.branchTip is another commit", (f) => { f.run.branchTip = OTHER; }],
    ["ledger-corrupt", "ledger.corrupt is true", (f) => { f.ledger = { ...f.ledger, corrupt: true }; }],
    ["replayed", "ledger.entries holds the same review_id twice", (f) => { f.ledger = { ...f.ledger, entries: [entry(), entry()] }; }],
    ["no-entry", "the only entry is for another run", withEntry({ impl_run_id: "run-2" })],
    ["wrong-version", "the run's only entry is for another head", withEntry({ head: OTHER })],
    ["retry-limit", "the run already has two changes_requested and the latest is not pass", (f) => {
      f.ledger = { ...f.ledger, entries: [entry({ review_id: "rev-0", head: OTHER, verdict: "changes_requested" }), entry({ verdict: "changes_requested", attempt_no: 2 })] };
    }],
    ["verdict-changes_requested", "entry.verdict is changes_requested", withEntry({ verdict: "changes_requested" })],
    ["verdict-fail", "entry.verdict is fail", withEntry({ verdict: "fail" })],
    ["stale-input", "inputDigest is different", (f) => { f.inputDigest = "0".repeat(64); }],
    ["verify-missing", "run.verify is undefined", (f) => { f.run.verify = undefined; }],
    ["verify-stale", "run.headTree differs from the verify diff_hash", (f) => { f.run.headTree = OTHER_TREE; }],
    ["runtime-missing", "entry.reviewer_runtime is empty", withEntry({ reviewer_runtime: "" })],
    ["runtime-policy", "entry.reviewer_runtime equals the implementer's", withEntry({ reviewer_runtime: "claude-code" })],
  ];

  it("covers every reason exactly once in the fixture table", () => {
    const all: GateReason[] = [
      "not-required", "no-run", "run-failed", "run-blocked", "not-committed", "head-moved", "no-entry", "ledger-corrupt", "replayed",
      "wrong-version", "stale-input", "verify-missing", "verify-stale", "runtime-missing",
      "runtime-policy", "retry-limit", "verdict-changes_requested", "verdict-fail",
    ];
    expect(cases.map((c) => c[0]).sort()).toEqual([...all].sort());
  });

  it.each(cases)("%s when %s", (reason, _what, change) => {
    const r = evaluateReviewGate(facts(change));
    expect(reasonOf(r)).toBe(reason);
    if (!r.ok) expect(r.detail.length).toBeGreaterThan(0);
  });

  describe("other single-field defects", () => {
    it.each<[GateReason, string, (f: GateFacts & { run: Run }) => void]>([
      ["not-committed", "run.base is undefined", (f) => { f.run.base = undefined; }],
      ["head-moved", "run.branchTip is undefined (branch gone)", (f) => { f.run.branchTip = undefined; }],
      ["wrong-version", "entry.base differs from the run's base", withEntry({ base: OTHER })],
      ["stale-input", "inputDigest is undefined", (f) => { f.inputDigest = undefined; }],
      ["verify-missing", "the last verify did not pass", (f) => { f.run.verify = { passed: false, diffHash: TREE }; }],
      ["verify-missing", "the verify has no diff_hash", (f) => { f.run.verify = { passed: true }; }],
      ["verify-stale", "run.headTree is undefined", (f) => { f.run.headTree = undefined; }],
      ["verify-stale", "entry.verify_head is another commit", withEntry({ verify_head: OTHER })],
      ["verify-stale", "entry.verify_head is null while verify is required", withEntry({ verify_head: null })],
      ["runtime-policy", "the run's current implementer runtime equals the reviewer's", (f) => { f.run.implRuntime = "codex"; }],
      ["runtime-missing", "cross-runtime is required and no implementer runtime is known", (f) => {
        f.run.implRuntime = undefined;
        f.ledger = { ...f.ledger, entries: [entry({ impl_runtime: "" })] };
      }],
    ])("%s when %s", (reason, _what, change) => {
      expect(reasonOf(evaluateReviewGate(facts(change)))).toBe(reason);
    });
  });

  describe("fixed order: two defects at once return the earlier reason", () => {
    it.each<[GateReason, GateReason, (f: GateFacts & { run: Run }) => void]>([
      ["not-committed", "head-moved", (f) => { f.run.head = undefined; f.run.branchTip = OTHER; }],
      ["head-moved", "ledger-corrupt", (f) => { f.run.branchTip = OTHER; f.ledger = { ...f.ledger, corrupt: true }; }],
      ["ledger-corrupt", "replayed", (f) => { f.ledger = { entries: [entry(), entry()], corrupt: true }; }],
      ["replayed", "wrong-version", (f) => { f.ledger = { ...f.ledger, entries: [entry({ head: OTHER }), entry({ head: OTHER })] }; }],
      ["wrong-version", "stale-input", (f) => { withEntry({ head: OTHER })(f); f.inputDigest = "0".repeat(64); }],
      ["retry-limit", "verdict-changes_requested", (f) => {
        f.ledger = { ...f.ledger, entries: [entry({ review_id: "rev-0", verdict: "changes_requested" }), entry({ verdict: "changes_requested" })] };
      }],
      ["verdict-fail", "wrong-version", withEntry({ verdict: "fail", base: OTHER })],
      ["wrong-version", "stale-input", withEntry({ base: OTHER, input_digest: "0".repeat(64) })],
      ["stale-input", "verify-missing", (f) => { f.inputDigest = "0".repeat(64); f.run.verify = undefined; }],
      ["verify-missing", "verify-stale", (f) => { f.run.verify = { passed: false, diffHash: TREE }; f.run.headTree = OTHER_TREE; }],
      ["verify-stale", "runtime-missing", (f) => { f.run.headTree = OTHER_TREE; withEntry({ reviewer_runtime: "" })(f); }],
      ["verify-stale", "runtime-policy", (f) => { f.run.headTree = OTHER_TREE; withEntry({ reviewer_runtime: "claude-code" })(f); }],
      // runtime-missing and runtime-policy cannot both hold: the policy needs a non-empty reviewer runtime.
    ])("%s before %s", (first, _second, change) => {
      expect(reasonOf(evaluateReviewGate(facts(change)))).toBe(first);
    });

    it("no-run wins over everything else being wrong too", () => {
      const f: GateFacts = { run: undefined, inputDigest: undefined, verifyRequired: true, crossRuntimeRequired: true, ledger: { entries: [entry(), entry()], corrupt: true } };
      expect(reasonOf(evaluateReviewGate(f))).toBe("no-run");
    });
  });

  describe("a v2 ledger line gives the same answer as a v1 line (spec 36 D-12)", () => {
    const v2 = (over: Partial<LedgerEntry> = {}) => entry({ v: 2, findings: { blocking: 0, nit: 1, in_scope: 1, out_of_scope: 0 }, reply_sha256: DIGEST, ...over } as Partial<LedgerEntry>);
    it("passes and fails like v1 for the same fields", () => {
      for (const verdict of ["pass", "changes_requested", "fail"] as const) {
        const a = reasonOf(evaluateReviewGate(facts((x) => { x.ledger = { ...x.ledger, entries: [entry({ verdict })] }; })));
        const b = reasonOf(evaluateReviewGate(facts((x) => { x.ledger = { ...x.ledger, entries: [v2({ verdict })] }; })));
        expect(b).toBe(a);
      }
    });
    it("a file that mixes v1 and v2 lines is not corrupt and gates like v1 only", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-v2-"));
      try {
        const file = path.join(dir, "review-ledger.jsonl");
        fs.writeFileSync(file, `${JSON.stringify(entry({ verdict: "changes_requested", review_id: "rev-0", head: OTHER }))}\n${JSON.stringify(v2({ review_id: "rev-2", attempt_no: 2 }))}\n`);
        const ledger = readLedger(file);
        expect(ledger.corrupt).toBe(false);
        expect(evaluateReviewGate(facts((x) => { x.ledger = ledger; })).ok).toBe(true);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("several entries for the same head: the latest in file order wins", () => {
    it("pass then a later fail is verdict-fail", () => {
      const f = facts((x) => { x.ledger = { ...x.ledger, entries: [entry(), entry({ review_id: "rev-2", verdict: "fail", attempt_no: 2 })] }; });
      expect(reasonOf(evaluateReviewGate(f))).toBe("verdict-fail");
    });

    it("fail then a later pass is ok, and the pass is the entry returned", () => {
      const pass = entry({ review_id: "rev-2", attempt_no: 2 });
      const f = facts((x) => { x.ledger = { ...x.ledger, entries: [entry({ verdict: "fail" }), pass] }; });
      expect(evaluateReviewGate(f)).toEqual({ ok: true, entry: pass });
    });

    it("file order wins over attempt_no and at", () => {
      const f = facts((x) => {
        x.ledger = { ...x.ledger, entries: [entry({ review_id: "rev-9", attempt_no: 9, at: "2099-01-01T00:00:00.000Z" }), entry({ review_id: "rev-2", verdict: "fail", attempt_no: 1, at: "2000-01-01T00:00:00.000Z" })] };
      });
      expect(reasonOf(evaluateReviewGate(f))).toBe("verdict-fail");
    });

    it("an old pass on an earlier head does not carry over to the current head", () => {
      const f = facts((x) => { x.ledger = { ...x.ledger, entries: [entry({ head: OTHER, review_id: "rev-0" })] }; });
      expect(reasonOf(evaluateReviewGate(f))).toBe("wrong-version");
    });

    it("entries of other runs are ignored (and do not count as replays or retries)", () => {
      const f = facts((x) => {
        x.ledger = { ...x.ledger, entries: [
          entry({ impl_run_id: "run-2", review_id: "x", verdict: "changes_requested" }),
          entry({ impl_run_id: "run-2", review_id: "x", verdict: "changes_requested" }),
          entry(),
        ] };
      });
      expect(reasonOf(evaluateReviewGate(f))).toBe("ok");
    });

    it("one changes_requested before a later pass on the same head is ok (retry-limit applies only to a non-pass)", () => {
      const f = facts((x) => { x.ledger = { ...x.ledger, entries: [entry({ review_id: "r0", head: OTHER, verdict: "changes_requested" }), entry({ review_id: "r1", verdict: "changes_requested" }), entry({ review_id: "r2" })] }; });
      expect(reasonOf(evaluateReviewGate(f))).toBe("ok");
    });
  });

  describe("Review Focus 2: cross_runtime uses the actual runtimes", () => {
    it("required and the reviewer actually ran on the implementer's runtime: runtime-policy", () => {
      const f = facts(withEntry({ impl_runtime: "codex", reviewer_runtime: "codex" }), (x) => { x.run.implRuntime = "codex"; });
      expect(reasonOf(evaluateReviewGate(f))).toBe("runtime-policy");
    });

    it("required and the runtimes differ: ok", () => {
      expect(reasonOf(evaluateReviewGate(facts(withEntry({ impl_runtime: "claude-code", reviewer_runtime: "codex" }))))).toBe("ok");
    });

    it("required: impl_runtime is a set joined by ','; a reviewer on any runtime in it is runtime-policy, outside it ok", () => {
      const set = (reviewer: string) => facts(withEntry({ impl_runtime: "claude-code,codex", reviewer_runtime: reviewer }), (x) => { x.run.implRuntime = "claude-code,codex"; });
      expect(reasonOf(evaluateReviewGate(set("claude-code")))).toBe("runtime-policy");
      expect(reasonOf(evaluateReviewGate(set("codex")))).toBe("runtime-policy");
      expect(reasonOf(evaluateReviewGate(set("cursor")))).toBe("ok");
    });

    it("required: the run's current set counts even when the entry recorded fewer runtimes", () => {
      const f = facts(withEntry({ impl_runtime: "claude-code", reviewer_runtime: "codex" }), (x) => { x.run.implRuntime = "claude-code,codex"; });
      expect(reasonOf(evaluateReviewGate(f))).toBe("runtime-policy");
    });

    it("not required: the same runtime is ok", () => {
      const f = facts(withEntry({ reviewer_runtime: "claude-code" }), (x) => { x.crossRuntimeRequired = false; });
      expect(reasonOf(evaluateReviewGate(f))).toBe("ok");
    });
  });

  describe("Review Focus 4: a pass does not survive a moved branch or changed input", () => {
    it("branchTip moved to another commit after the pass: head-moved", () => {
      expect(reasonOf(evaluateReviewGate(facts((f) => { f.run.branchTip = OTHER; })))).toBe("head-moved");
    });

    it("digest changed after the pass: stale-input", () => {
      expect(reasonOf(evaluateReviewGate(facts((f) => { f.inputDigest = "1".repeat(64); })))).toBe("stale-input");
    });
  });

  it("no verify command: verify_head null and no verify evidence is ok", () => {
    const f = facts(withEntry({ verify_head: null }), (x) => { x.verifyRequired = false; x.run.verify = undefined; x.run.headTree = undefined; });
    expect(reasonOf(evaluateReviewGate(f))).toBe("ok");
  });

  it("does not change its input (deeply frozen facts, passing and failing)", () => {
    const ok = deepFreeze(baseline());
    expect(() => evaluateReviewGate(ok)).not.toThrow();
    expect(reasonOf(evaluateReviewGate(ok))).toBe("ok");
    for (const [reason, , change] of cases) {
      const f = deepFreeze(facts(change));
      expect(reasonOf(evaluateReviewGate(f))).toBe(reason);
    }
  });

  it("is pure: the module imports no fs, child_process or process and never reads the clock", () => {
    const src = fs.readFileSync(path.join(here, "..", "src", "delivery-gate.ts"), "utf8");
    const imports = [...src.matchAll(/^\s*import\s[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const spec of imports) expect(spec).toBe("./review-ledger.js");
    expect(src).not.toMatch(/\b(?:node:)?(?:fs|child_process)\b["']/);
    expect(src).not.toMatch(/\bDate\b/);
    expect(src).not.toMatch(/\bprocess\./);
    expect(src).not.toMatch(/\brequire\s*\(|\bimport\s*\(/);
  });
});
