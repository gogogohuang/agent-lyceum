import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// Every record here is synthetic input for the calculator, never a human result.
const script = fileURLToPath(new URL("../scripts/issue-378-stats.mjs", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "issue-378-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const ids = ["solo", "team", "reviewing", "review", "ask", "failed", "interrupted", "completed", "old", "conflict",
  "terminal-conflict", "offline", "gone", "scheduled", "idle", "waiting-unknown"];
const record = {
  participant: "S1", device: "390x844", case: "solo", t0: 1000, t1: 1300, t2: 4300,
  first_answers: ["a", "b", "c"], first_wrong: 0, first_screen_complete: true, timed_out: false,
};
const full = () => ["390x844", "1440x900"].flatMap((device, group) =>
  Array.from({ length: 20 }, (_, i) => ids.map((id) => ({ ...record, participant: `S${group * 20 + i + 1}`, device, case: id }))).flat());
/** Patches the first `count` participants of the narrow solo group. */
const patched = (count: number, patch: object) => {
  const rows = full();
  for (const row of rows.filter((r) => r.device === "390x844" && r.case === "solo").slice(0, count)) Object.assign(row, patch);
  return rows;
};
function runText(text: string) {
  const file = join(scratch, "records.jsonl");
  writeFileSync(file, text);
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, file], { encoding: "utf8" });
  return { status, stdout, stderr };
}
const run = (rows: unknown[]) => runText(rows.map((row) => JSON.stringify(row)).join("\n") + "\n");

const timeout = { t2: null, timed_out: true, first_wrong: 1 };
const noScreen = { ...timeout, t1: null, first_screen_complete: false };

describe("issue 378 statistics", () => {
  it("meets the target at exactly 3000 ms with the full frozen sample", () => {
    const { status, stdout } = run(full());
    expect(status).toBe(0);
    expect(stdout).toContain("| solo | 390x844 | 20 | 300 | 3000 | 0/20 | 0 | 0 |");
    expect(stdout.match(/^\| [a-z-]+ \| (390x844|1440x900) \|/gm)).toHaveLength(32);
    expect(stdout).toContain("判定：達標");
  });

  it("uses the 18th of 20 values as p90", () => {
    expect(run(patched(2, { t2: 4301 })).status).toBe(0);
    const { status, stdout } = run(patched(3, { t2: 4301 }));
    expect(status).toBe(1);
    expect(stdout).toContain("| solo | 390x844 | 20 | 300 | 3001 | 0/20 | 0 | 0 |");
    expect(stdout).toContain("判定：未達標");
  });

  it("counts timeouts as 30 seconds", () => {
    expect(run(patched(3, timeout)).stdout).toContain("| solo | 390x844 | 20 | 300 | 30000 | 3/20 | 0 | 3 |");
  });

  it("counts participants with any first wrong answer, not wrong answers", () => {
    expect(run(patched(2, { first_wrong: 3 })).stdout).toContain("| solo | 390x844 | 20 | 300 | 3000 | 2/20 | 0 | 0 |");
  });

  it("keeps first-screen failures in the sample and never meets the target with one", () => {
    const one = run(patched(1, noScreen));
    expect(one.status).toBe(1);
    expect(one.stdout).toContain("| solo | 390x844 | 20 | 300 | 3000 | 1/20 | 1 | 1 |");
    expect(one.stdout).toContain("判定：未達標");
    expect(run(patched(3, noScreen)).stdout).toContain("| solo | 390x844 | 20 | 無法計算 | 無法計算 | 3/20 | 3 | 3 |");
  });

  it("cannot judge an empty, partial or oversized sample", () => {
    expect(run([]).stdout).toContain("| solo | 390x844 | 0 | 待測 | 待測 | 待測 | 0 | 0 |");
    for (const rows of [[], full().slice(1), [...full(), ...ids.map((id) => ({ ...record, participant: "S99", case: id }))]]) {
      const { status, stdout } = run(rows);
      expect(status).toBe(1);
      expect(stdout).toContain("判定：樣本不符，無法判定");
    }
  });

  it("cannot judge 20 records per case that come from more than 20 participants", () => {
    const rows = full();
    rows[0]!.participant = "S99";
    expect(run(rows).stdout).toContain("判定：樣本不符，無法判定");
  });
});

describe("issue 378 record validation", () => {
  it.each<[string, object]>([
    ["unknown case", { case: "nope" }],
    ["unknown device", { device: "800x600" }],
    ["identifying participant", { participant: "a@example.com" }],
    ["extra field", { name: "x" }],
    ["missing field", { t1: undefined }],
    ["fractional time", { t1: 1300.5 }],
    ["t1 before t0", { t1: 999 }],
    ["t2 before t1", { t2: 1299 }],
    ["success after 30 s", { t2: 31301 }],
    ["timeout flag with t2", { timed_out: true }],
    ["missing t2 without timeout", { t2: null, first_wrong: 1 }],
    ["timeout after a fully correct first answer", { ...timeout, first_wrong: 0 }],
    ["first-screen failure timing out after a fully correct first answer", { ...noScreen, first_wrong: 0 }],
    ["complete screen without t1", { ...noScreen, first_screen_complete: true }],
    ["incomplete screen with t1", { first_screen_complete: false }],
    ["two answers", { first_answers: ["a", "b"] }],
    ["wrong count above 3", { first_wrong: 4 }],
    ["blank answer counted as right", { first_answers: ["a", " ", "c"] }],
    ["frozen answer counted as wrong", { first_answers: ["第 1 輪 frontend 成功", "b", "c"], first_wrong: 3 }],
  ])("rejects %s", (_name, patch) => {
    const { status, stdout, stderr } = run([record, { ...record, participant: "S2", ...patch }]);
    expect(status).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/^第 2 行：/);
  });

  it("accepts success at exactly 30 s", () => {
    expect(run([{ ...record, t2: 31300 }]).stdout).toContain("| solo | 390x844 | 1 | 300 | 30000 | 0/1 | 0 | 0 |");
  });

  it("rejects malformed JSON, repeated cases and a participant in both device groups", () => {
    const malformed = runText("not json\n");
    expect(malformed.status).toBe(2);
    expect(malformed.stderr).toMatch(/^第 1 行：/);
    const repeated = run([record, record]);
    expect(repeated.status).toBe(2);
    expect(repeated.stderr).toContain("重複");
    const both = run([record, { ...record, device: "1440x900", case: "team" }]);
    expect(both.status).toBe(2);
    expect(both.stderr).toContain("兩種裝置");
  });

  it("reports usage and unreadable files as invalid input", () => {
    for (const args of [[], [join(scratch, "missing.jsonl")]]) {
      const { status, stderr } = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
      expect(status).toBe(2);
      expect(stderr).toContain("用法");
    }
  });
});
