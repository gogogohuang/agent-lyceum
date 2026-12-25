import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { deriveDelivery } from "../src/delivery-status.js";
import { runOverview } from "../web/src/client/run-overview";
import { group, status, statusColor, tasks, usage } from "../web/src/client/task-data";
import { runLabel } from "../web/src/client/view";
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

const fixtures = path.join(import.meta.dirname, "fixtures/delivery");
/** The run of a shared delivery fixture with the state the core derives for it. */
function delivered(name: string): Run {
  const { facts } = JSON.parse(fs.readFileSync(path.join(fixtures, name + ".json"), "utf8"));
  return { ...facts.run, delivery: deriveDelivery(facts) };
}

it("a waiting run with `delivery` reads 等待中 in the list, the task page and the task records", () => {
  const run = { ...delivered("waiting-answer"), ask: { path: "questions.md", total: 1, unanswered: 1 } };
  expect(status(run)).toBe("等待中");
  expect(runLabel(run)).toBe("等待中");
  expect(runOverview(run, "up")[1].text).toBe("等待中 · 需要回答問題");
});

it("a waiting run without `delivery` keeps 等待回答", () => {
  const { delivery: _, ...run } = delivered("waiting-answer");
  expect(status(run)).toBe("等待回答");
  expect(status({ ...run, ask: { path: "questions.md", total: 1, unanswered: 1 } })).toBe("等待回答");
});

it.each(fs.readdirSync(fixtures).map((file) => path.basename(file, ".json")))("the list text begins with the task page label: %s", (name) => {
  const run = delivered(name);
  expect(status(run).startsWith(runLabel(run))).toBe(true);
});

it("keeps the stopped process and human review texts next to `delivery`", () => {
  expect(status({ ...delivered("running"), live: false })).toBe("程序已停止");
  const flagged = delivered("partial-review-pending");
  expect(status({ ...flagged, needs_human_review: true })).toBe("待審查 · 待人工審查");
});

it("a finished run whose delivery is stopped is neutral, not green, and stays in its section", () => {
  for (const name of ["branch-missing", "completed-no-changes"]) {
    const run = delivered(name);
    expect(run.delivery!.state).toBe("stopped");
    expect(statusColor(run)).toBe("text-ink/60");
    expect(group(run)).toBe("done");
  }
  expect(statusColor(delivered("deliverable-reviewed"))).toBe("text-success");
});

it.each(["failed", "interrupted", "cancelled", "legacy-unverified"])("stopped delivery stays neutral for %s without regrouping", (name) => {
  const run = delivered(name);
  expect(run.delivery?.state).toBe("stopped");
  expect(statusColor(run)).toBe("text-ink/60");
  expect(group(run)).toBe(name === "cancelled" ? "history" : "attention");
});

it("keeps every other list colour", () => {
  expect(statusColor(done)).toBe("text-success");
  expect(statusColor({ ...done, outcome: "failed" })).toBe("text-failed");
  expect(statusColor({ ...delivered("running"), live: false })).toBe("text-failed");
  expect(statusColor(delivered("running"))).toBe("text-signal");
  expect(statusColor({ ...done, state: "interrupted" })).toBe("text-warn");
  expect(statusColor(delivered("verification-failed"))).toBe("text-warn");
  expect(statusColor({ ...done, outcome: "cancelled" })).toBe("text-ink/60");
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
