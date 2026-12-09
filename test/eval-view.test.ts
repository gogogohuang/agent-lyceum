import { describe, expect, it } from "vitest";
import type { EvalRun } from "../src/eval-metrics.js";
import type { EvalSnapshot } from "../src/eval-snapshot.js";
import { CAVEAT } from "../src/eval-report.js";
import { buildEvalReport, MIN_SAMPLE } from "../src/eval-view.js";
import type { EvalReport as WebEvalReport } from "../web/src/types.js";

const run = (i: number, o: Partial<EvalRun> = {}): EvalRun => ({
  id: `r${String(i).padStart(3, "0")}`,
  startedAt: `2026-01-01T00:${String(i % 60).padStart(2, "0")}:00Z`,
  clean: true,
  rounds: 3,
  outputTokens: 100,
  wakes: 3,
  failedWakes: 0,
  playbook: "unknown",
  ...o,
});
const many = (n: number, o: (i: number) => Partial<EvalRun> = () => ({})): EvalRun[] => Array.from({ length: n }, (_, i) => run(i, o(i)));
const snap = (o: Partial<EvalSnapshot> = {}): EvalSnapshot => ({ version: 1, lyceum_version: "1.0.0", agents: { lead: "l1" }, common_md_sha256: "c1", records: { decisions: ["d1"], lessons: [] }, ...o });
const build = (runs: EvalRun[], extra: { skipped?: number; inFlight?: number; size?: number; playbook?: string } = {}) =>
  buildEvalReport({ project: "p", runs, skipped: extra.skipped ?? 0, inFlight: extra.inFlight ?? 0, size: extra.size ?? 10, ...(extra.playbook !== undefined ? { playbook: extra.playbook } : {}) });

describe("buildEvalReport windows", () => {
  it("maps a window of 4 runs to insufficient with no numeric keys", () => {
    const w = build(many(4)).windows[0]!;
    expect(w).toEqual({ kind: "insufficient", from: "r000", to: "r003", n: 4 });
    expect("cleanRate" in w).toBe(false);
    expect("medianRounds" in w).toBe(false);
  });
  it("maps 5 runs to ok with the numbers", () => {
    expect(build(many(5)).windows[0]).toEqual({ kind: "ok", from: "r000", to: "r004", n: 5, cleanRate: 1, medianRounds: 3, medianTokens: 100 });
  });
  it("a real 0% stays ok with cleanRate 0", () => {
    const w = build(many(5, () => ({ clean: false }))).windows[0]!;
    expect(w).toMatchObject({ kind: "ok", cleanRate: 0 });
  });
  it("no runs is empty: no windows, snapshotState none, MIN_SAMPLE 5", () => {
    const r = build([]);
    expect(r).toMatchObject({ runCount: 0, windows: [], changes: [], snapshotState: "none", minSample: 5, caveat: CAVEAT });
    expect(MIN_SAMPLE).toBe(5);
  });
  it("a zero-run stat maps to kind empty", () => {
    // reachable through a change point whose side holds no same-playbook run
    const runs = [...many(5, () => ({ snapshot: snap() })), run(5, { snapshot: snap({ lyceum_version: "2" }), playbook: "other" })];
    const c = build(runs).changes[0]!;
    expect(c.after).toMatchObject({ kind: "insufficient", n: 1 });
    expect(c.before).toMatchObject({ kind: "empty" });
  });
});

describe("buildEvalReport counts and state", () => {
  it("reports skipped, inFlight, snapshotMissing, runCount and the playbooks", () => {
    const runs = [run(0, { snapshot: snap(), playbook: "a" }), run(1, { playbook: "b" }), run(2, { playbook: "a" })];
    const r = build(runs, { skipped: 2, inFlight: 3 });
    expect(r).toMatchObject({ project: "p", runCount: 3, skipped: 2, inFlight: 3, snapshotMissing: 2, size: 10, playbooks: ["a", "b"] });
  });
  it("snapshotState: none with 0 snapshots, insufficient with 1, ok with 2", () => {
    expect(build(many(3)).snapshotState).toBe("none");
    expect(build([run(0, { snapshot: snap() }), run(1)]).snapshotState).toBe("insufficient");
    expect(build([run(0, { snapshot: snap() }), run(1, { snapshot: snap() })]).snapshotState).toBe("ok");
  });
  it("filters by playbook for windows, runCount and snapshotMissing, not for playbooks", () => {
    const runs = many(8, (i) => ({ playbook: i < 5 ? "x" : "y" }));
    const r = build(runs, { playbook: "x" });
    expect(r.runCount).toBe(5);
    expect(r.snapshotMissing).toBe(5);
    expect(r.windows).toHaveLength(1);
    expect(r.playbooks).toEqual(["x", "y"]);
  });
  it("lists changes with before/after as windows", () => {
    const runs = many(12, (i) => ({ snapshot: snap(i >= 6 ? { lyceum_version: "2.0.0" } : {}) }));
    const r = build(runs);
    expect(r.snapshotState).toBe("ok");
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0]).toMatchObject({ atRunId: "r006", changed: ["version"], before: { kind: "ok", n: 6 }, after: { kind: "ok", n: 6 } });
  });
});

describe("web contract", () => {
  it("web/src/types.ts EvalReport has the same key lists as the server report", () => {
    const runs = many(12, (i) => ({ snapshot: snap(i >= 6 ? { lyceum_version: "2.0.0" } : {}) }));
    const server = build(runs);
    const sample: WebEvalReport = { ...server, windows: server.windows, changes: server.changes };
    const keys = (o: object): string[] => Object.keys(o).sort();
    // Hand-copied twin: this literal is typed with the web type, so drift in a key fails typecheck of web/ and this test.
    const web: WebEvalReport = {
      project: "p",
      runCount: 0,
      skipped: 0,
      inFlight: 0,
      snapshotMissing: 0,
      minSample: 5,
      size: 10,
      caveat: "",
      playbooks: [],
      snapshotState: "none",
      windows: [],
      changes: [{ atRunId: "", changed: [], before: { kind: "empty" }, after: { kind: "empty" } }],
    };
    expect(keys(sample)).toEqual(keys(web));
    expect(keys(server.changes[0]!)).toEqual(keys(web.changes[0]!));
    expect(keys(server.windows[0]!)).toEqual(["from", "kind", "medianRounds", "medianTokens", "n", "cleanRate", "to"].sort());
  });
});
