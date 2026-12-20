import { expect, it } from "vitest";
import { group, status, tasks, usage } from "../web/src/client/task-data";
import { parseRoute } from "../web/src/client/modes";
import type { Run, StatusReport } from "../web/src/types";

const done = { run_id: "one", state: "ended", started_at: "2026-12-01", outcome: "completed", outcome_verified: true } as Run;

it("keeps questions, unverified outcomes, pending reviews and stopped processes visible", () => {
  expect(group(done)).toBe("done");
  for (const patch of [
    { review: "fail" },
    { outcome_verified: false },
    { state: "waiting" },
    { state: "running", live: false },
    { outcome: "failed" },
    { state: "interrupted" },
  ] as Partial<Run>[]) {
    expect(group({ ...done, ...patch })).toBe("attention");
  }
  expect(status({ ...done, state: "running", live: false })).toBe("程序已停止");
  expect(group({ ...done, state: "running", live: true })).toBe("running");
});

it("combines solo and team reports without counting the fallback report twice or exposing hidden projects", () => {
  const report = { run: done } as StatusReport;
  const solo = { run: { ...done, run_id: "two", solo_agent: "dev", ended_at: "2026-12-03" } } as StatusReport;
  expect(
    tasks(
      new Map([
        ["a", { schema_version: 1, report, runs: { one: report, two: solo } }],
        ["b", { schema_version: 1, report }],
      ]),
      new Set(["b"]),
    ).map((t) => t.run.run_id),
  ).toEqual(["two", "one"]);
});

it("ranks measured output without attributing missing values or cache tokens", () => {
  const rows = [
    {
      project: "p",
      run: {
        ...done,
        wakes: [
          { agent: "dev", model: "a", output_tokens: 3 },
          { agent: "qa", model: "a", output_tokens: 6 },
          { agent: "dev", model: "b", cache_read_tokens: 12 },
        ],
      } as Run,
    },
  ];
  expect(usage(rows, "agent")).toEqual([
    ["qa", 6],
    ["dev", 3],
  ]);
  expect(usage(rows, "model")).toEqual([["a", 9]]);
});

it("preserves the project and exact task on ADR navigation", () => {
  expect(parseRoute("#!decisions/p/a%2Fb")).toEqual({ view: "decisions", project: "p", run: "a/b" });
});
