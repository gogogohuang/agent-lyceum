import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { changePoints, loadEvalRuns, windows, type EvalRun } from "../src/eval-metrics.js";
import type { EvalSnapshot } from "../src/eval-snapshot.js";
import { write } from "./helpers.js";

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
const snap = (o: Partial<EvalSnapshot> = {}): EvalSnapshot => ({
  version: 1,
  lyceum_version: "1.0.0",
  agents: { frontend: "a1", lead: "l1" },
  common_md_sha256: "c1",
  records: { decisions: ["d1"], lessons: ["l1"] },
  ...o,
});

describe("windows", () => {
  it("splits 25 runs into 3 non-overlapping windows; a last window of 5 is enough", () => {
    const w = windows(many(25));
    expect(w.map((x) => x.n)).toEqual([10, 10, 5]);
    expect(w[0]).toMatchObject({ from: "r000", to: "r009", insufficient: false });
    expect(w[2]).toMatchObject({ from: "r020", to: "r024", insufficient: false, cleanRate: 1 });
  });
  it("marks a last window of 4 insufficient with undefined stats", () => {
    const w = windows(many(24));
    expect(w[2]).toMatchObject({ n: 4, insufficient: true });
    expect(w[2]!.cleanRate).toBeUndefined();
    expect(w[2]!.medianRounds).toBeUndefined();
    expect(w[2]!.medianTokens).toBeUndefined();
  });
  it("computes cleanRate per window and takes the lower median", () => {
    const runs = many(20, (i) => ({ clean: i < 10 ? i < 7 : i >= 15, rounds: i + 1, outputTokens: (i % 10) * 10 }));
    const w = windows(runs);
    expect(w[0]!.cleanRate).toBeCloseTo(0.7);
    expect(w[1]!.cleanRate).toBeCloseTo(0.5);
    expect(w[0]!.medianRounds).toBe(5); // 1..10, even count takes the lower middle
    expect(w[0]!.medianTokens).toBe(40); // 0..90
  });
  it("returns nothing for no runs", () => expect(windows([])).toEqual([]));
});

describe("changePoints", () => {
  const withSnaps = (snaps: (EvalSnapshot | undefined)[]): EvalRun[] => snaps.map((s, i) => run(i, { snapshot: s }));
  it("finds none when consecutive snapshots are identical", () => {
    expect(changePoints(withSnaps([snap(), snap(), snap()]))).toEqual([]);
  });
  it("makes one change point listing every change", () => {
    const b = snap({
      agents: { frontend: "a2", lead: "l1" },
      records: { decisions: ["d1"], lessons: ["l1", "l2", "l3"] },
      lyceum_version: "1.1.0",
      common_md_sha256: "c2",
    });
    const cps = changePoints(withSnaps([snap(), snap(), b, b]));
    expect(cps).toHaveLength(1);
    expect(cps[0]!.atRunId).toBe("r002");
    expect(cps[0]!.changed.sort()).toEqual(["agent:frontend", "common", "records:lessons+2", "version"].sort());
    expect(cps[0]!.before.n).toBe(2);
    expect(cps[0]!.after.n).toBe(2);
  });
  it("reports removed records and added/removed agents", () => {
    const b = snap({ agents: { lead: "l1", qa: "q1" }, records: { decisions: [], lessons: ["l1"] } });
    const cp = changePoints(withSnaps([snap(), b]))[0]!;
    expect(cp.changed).toEqual(expect.arrayContaining(["agent:frontend", "agent:qa", "records:decisions-1"]));
  });
  it("skips runs without a snapshot", () => {
    expect(changePoints(withSnaps([snap(), undefined, snap()]))).toEqual([]);
    const cps = changePoints(withSnaps([snap(), undefined, snap({ lyceum_version: "2" })]));
    expect(cps.map((c) => c.atRunId)).toEqual(["r002"]);
  });
  it("only compares runs of the boundary run's playbook, up to size each side", () => {
    const runs: EvalRun[] = [];
    for (let i = 0; i < 30; i++) runs.push(run(i, { snapshot: i < 15 ? snap() : snap({ lyceum_version: "2" }), playbook: i % 2 === 0 ? "feature" : "fix" }));
    const cps = changePoints(runs, 3, 2);
    expect(cps).toHaveLength(1);
    expect(cps[0]!.atRunId).toBe("r015"); // a "fix" run
    expect(cps[0]!.before.n).toBe(3);
    expect(cps[0]!.after.n).toBe(3);
    expect(cps[0]!.before.to).toBe("r013");
    expect(cps[0]!.after.from).toBe("r015");
  });
  it("does not throw when a side has no same-playbook runs", () => {
    const a = run(0, { playbook: "feature", snapshot: snap() });
    const b = run(1, { playbook: "fix", snapshot: snap({ lyceum_version: "2" }) });
    const cp = changePoints([a, b])[0]!;
    expect(cp.before).toEqual({ from: "", to: "", n: 0, insufficient: true });
    expect(cp.after.n).toBe(1);
    expect(cp.after.insufficient).toBe(true);
  });
  it("keeps each window inside its own config period", () => {
    const v = (n: number): EvalSnapshot => snap({ lyceum_version: `v${n}` });
    const runs = Array.from({ length: 20 }, (_, i) => run(i, { snapshot: i < 5 ? v(1) : i < 8 ? v(2) : v(3) }));
    const [A, B] = changePoints(runs, 10, 1);
    expect(A!.atRunId).toBe("r005");
    expect(B!.atRunId).toBe("r008");
    expect(A!.before).toMatchObject({ from: "r000", to: "r004", n: 5 });
    expect(A!.after).toMatchObject({ from: "r005", to: "r007", n: 3 });
    expect(B!.before).toMatchObject({ from: "r005", to: "r007", n: 3 });
    expect(B!.after).toMatchObject({ from: "r008", to: "r017", n: 10 });
  });
  it("excludes runs at or before the last snapshot-less run from before", () => {
    const runs = [0, 1, 2, 3, 4, 5].map((i) => run(i, { snapshot: i === 2 ? undefined : i < 4 ? snap() : snap({ lyceum_version: "2" }) }));
    const cp = changePoints(runs, 10, 1)[0]!;
    expect(cp.atRunId).toBe("r004");
    expect(cp.before).toMatchObject({ from: "r003", to: "r003", n: 1 });
  });
  it("tolerates a partial hand-edited snapshot without throwing", () => {
    const partial = { version: 1, lyceum_version: "1.0.0" } as unknown as EvalSnapshot;
    expect(() => changePoints(withSnaps([partial, snap()]))).not.toThrow();
    const cps = changePoints(withSnaps([partial, snap()]));
    expect(cps).toHaveLength(1);
    expect(changePoints(withSnaps([partial, partial]))).toEqual([]);
  });
});

describe("loadEvalRuns", () => {
  let tmp: string;
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const setup = (): string => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eval-metrics-"));
    return tmp;
  };
  const state = (o: Record<string, unknown>): string => JSON.stringify({ schema_version: 2, mail_layout: "run", project: "p", ...o });

  it("skips and counts a corrupt state, sorts missing started_at last, derives metrics", () => {
    const dir = setup();
    write(path.join(dir, "b", "state.json"), state({ run_id: "b", started_at: "2026-01-02T00:00:00Z", ended_at: "2026-01-02T00:01:00Z", outcome: "completed", end_reason: "done", rounds: 4, output_tokens: 50, wakes: [{ ok: true }, { ok: false }, { ok: false }] }));
    write(path.join(dir, "a", "state.json"), state({ run_id: "a", ended_at: "2026-02-01T00:00:00Z", outcome: "partial", end_reason: "idle" }));
    write(path.join(dir, "c", "state.json"), "{not json");
    write(path.join(dir, "early", "state.json"), state({ run_id: "early", started_at: "2026-01-01T00:00:00Z", ended_at: "2026-01-01T00:05:00Z", outcome: "completed", end_reason: "idle" }));
    const { runs, skipped } = loadEvalRuns(dir, "lead");
    expect(skipped).toBe(1);
    expect(runs.map((r) => r.id)).toEqual(["early", "b", "a"]);
    const b = runs[1]!;
    expect(b).toMatchObject({ clean: true, rounds: 4, outputTokens: 50, wakes: 3, failedWakes: 2, wallMs: 60000, playbook: "unknown" });
    expect(runs[0]!.clean).toBe(false); // completed but not done
    expect(runs[2]!.wallMs).toBeUndefined();
    expect(runs[2]!.startedAt).toBeUndefined();
  });

  it("reads the first lead mail that has a playbook, and the snapshot", () => {
    const dir = setup();
    write(path.join(dir, "r1", "state.json"), state({ run_id: "r1", started_at: "2026-01-01T00:00:00Z", ended_at: "2026-01-01T00:01:00Z" }));
    const sent = path.join(dir, "r1", "mail", "outbox", "lead", "sent");
    write(path.join(sent, "001-a.md"), "---\nid: m1\nfrom: lead\nto: x\n---\nhello\n");
    write(path.join(sent, "002-b.md"), "---\nid: m2\nfrom: lead\nto: x\nplaybook: feature\n---\nhello\n");
    write(path.join(sent, "003-c.md"), "---\nid: m3\nfrom: lead\nto: x\nplaybook: fix\n---\nhello\n");
    write(path.join(dir, "r1", "eval-snapshot.json"), JSON.stringify(snap()));
    write(path.join(dir, "r2", "state.json"), state({ run_id: "r2", started_at: "2026-01-02T00:00:00Z", ended_at: "2026-01-02T00:01:00Z", mail_layout: "legacy" }));
    const { runs } = loadEvalRuns(dir, "lead");
    expect(runs[0]!.playbook).toBe("feature");
    expect(runs[0]!.snapshot?.lyceum_version).toBe("1.0.0");
    expect(runs[1]!.playbook).toBe("unknown");
    expect(runs[1]!.snapshot).toBeUndefined();
  });

  it("leaves a live run with no ended_at out of runs and counts it as in flight", () => {
    const dir = setup();
    write(path.join(dir, "done", "state.json"), state({ run_id: "done", started_at: "2026-01-01T00:00:00Z", ended_at: "2026-01-01T00:01:00Z", outcome: "completed", end_reason: "done" }));
    write(path.join(dir, "live", "state.json"), state({ run_id: "live", started_at: "2026-01-02T00:00:00Z", schema_version: 1, pid: process.pid }));
    write(path.join(dir, "live", "eval-snapshot.json"), JSON.stringify(snap()));
    const { runs, skipped, inFlight } = loadEvalRuns(dir, "lead");
    expect(runs.map((r) => r.id)).toEqual(["done"]);
    expect({ skipped, inFlight }).toEqual({ skipped: 0, inFlight: 1 });
  });

  it("keeps a run with no ended_at and no live process as an unclean run, not in flight", () => {
    const dir = setup();
    write(path.join(dir, "dead", "state.json"), state({ run_id: "dead", started_at: "2026-01-02T00:00:00Z", schema_version: 1, pid: 2147483646 }));
    write(path.join(dir, "nopid", "state.json"), state({ run_id: "nopid", started_at: "2026-01-03T00:00:00Z", schema_version: 1 }));
    const { runs, inFlight } = loadEvalRuns(dir, "lead");
    expect(inFlight).toBe(0);
    expect(runs.map((r) => [r.id, r.clean])).toEqual([["dead", false], ["nopid", false]]);
  });

  it("5 clean + 5 crashed runs give cleanRate 0.5", () => {
    const dir = setup();
    for (let i = 1; i <= 5; i++) {
      write(path.join(dir, `ok${i}`, "state.json"), state({ run_id: `ok${i}`, started_at: `2026-01-0${i}T00:00:00Z`, ended_at: `2026-01-0${i}T01:00:00Z`, outcome: "completed", end_reason: "done" }));
      write(path.join(dir, `crash${i}`, "state.json"), state({ run_id: `crash${i}`, started_at: `2026-02-0${i}T00:00:00Z`, schema_version: 1, pid: 2147483646 }));
    }
    const { runs, inFlight } = loadEvalRuns(dir, "lead");
    expect(inFlight).toBe(0);
    expect(windows(runs, 10, 5)[0]).toMatchObject({ n: 10, cleanRate: 0.5 });
  });

  it("returns empty for a missing runs dir and never writes", () => {
    const dir = setup();
    expect(loadEvalRuns(path.join(dir, "nope"), "lead")).toEqual({ runs: [], skipped: 0, inFlight: 0 });
  });

  it("treats a wrong-typed snapshot as missing; changePoints does not throw", () => {
    const dir = setup();
    write(path.join(dir, "r1", "state.json"), state({ run_id: "r1", started_at: "2026-01-01T00:00:00Z", ended_at: "2026-01-01T01:00:00Z" }));
    write(path.join(dir, "r2", "state.json"), state({ run_id: "r2", started_at: "2026-01-02T00:00:00Z", ended_at: "2026-01-02T01:00:00Z" }));
    write(path.join(dir, "r3", "state.json"), state({ run_id: "r3", started_at: "2026-01-03T00:00:00Z", ended_at: "2026-01-03T01:00:00Z" }));
    write(path.join(dir, "r1", "eval-snapshot.json"), JSON.stringify(snap()));
    write(path.join(dir, "r2", "eval-snapshot.json"), JSON.stringify({ ...snap(), records: { decisions: {}, lessons: 5 }, agents: "x" }));
    write(path.join(dir, "r3", "eval-snapshot.json"), JSON.stringify(snap({ lyceum_version: "2.0.0" })));
    const { runs } = loadEvalRuns(dir, "lead");
    expect(runs.filter((r) => !r.snapshot).map((r) => r.id)).toEqual(["r2"]);
    expect(() => changePoints(runs)).not.toThrow();
    expect(changePoints(runs).flatMap((c) => c.changed)).toEqual(["version"]); // r1 vs r3 only; r2 never contributes
  });
});
