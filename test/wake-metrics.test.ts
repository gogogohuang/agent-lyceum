import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WAKE_METRICS_FILE,
  appendWakeMetric,
  buildWakeMetricRow,
  classifyWakeReason,
  createWakeMetricsFailureCollector,
  emitWakeMetricBestEffort,
  safePromptSourceBytes,
  setWakeMetricsAttributionHook,
  setWakeMetricsClock,
  wakeContextItemRef,
  wakeMetricsAddMs,
  wakeMetricsDurationMs,
  wakeMetricsNow,
  type WakeMetricRow,
  type WakeReasonInput,
} from "../src/wake-metrics.js";

let dir: string;
afterEach(() => {
  setWakeMetricsClock(undefined);
  setWakeMetricsAttributionHook(undefined);
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

const base = (over: Partial<WakeReasonInput> = {}): WakeReasonInput => ({
  candidate: { primary: true },
  attempt: 0,
  redoPriorCount: 0,
  agentId: "lead",
  leadId: "lead",
  messages: [{ from: "user", type: "task", created: "2026-01-01T00:00:00.000Z" }],
  ...over,
});

describe("wakeContextItemRef", () => {
  const roots = [
    { dir: path.resolve("custom"), scope: "shared-project" },
    { dir: path.resolve("custom#2"), scope: "task" },
  ] as const;
  const index = { id: "memory:custom", source: "memory", required: true } as const;

  it("uses resolved roots, preserving duplicate IDs and literal #n directories", () => {
    for (const [suffix, memoryScope] of [["", "shared-project"], ["#12", "shared-project"], ["#2", "task"]]) {
      const id = index.id + suffix;
      expect(wakeContextItemRef({ ...index, id }, roots)).toStrictEqual({ id, source: "memory", memoryScope });
    }
  });

  it("omits scope for unmatched roots, optional items and retrieval IDs", () => {
    for (const item of [{ ...index, id: "memory:custom/sub" }, { ...index, required: false }, { ...index, id: "memret:task:file" }]) {
      expect(wakeContextItemRef(item, roots)).toStrictEqual({ id: item.id, source: item.source });
    }
  });
});

describe("classifyWakeReason", () => {
  it("prefers fallback over retry when the executing candidate is a chain entry", () => {
    expect(classifyWakeReason(base({ candidate: { primary: false }, attempt: 2 }))).toBe("fallback");
  });

  it("labels a cooldown-skipped primary that starts on a fallback as fallback", () => {
    expect(classifyWakeReason(base({ candidate: { primary: false }, attempt: 0 }))).toBe("fallback");
  });

  it("labels attempt > 0 on primary or tiered as retry (tier step-up included)", () => {
    expect(classifyWakeReason(base({ attempt: 1 }))).toBe("retry");
    expect(classifyWakeReason(base({ candidate: { primary: false, tiered: true }, attempt: 1 }))).toBe("retry");
  });

  it("labels a first tiered call (attempt 0) by mail, not fallback or retry", () => {
    expect(
      classifyWakeReason(
        base({
          candidate: { primary: false, tiered: true },
          agentId: "fe-member",
          messages: [{ from: "lead", type: "task", created: "2026-01-01T00:00:00.000Z" }],
        }),
      ),
    ).toBe("mail:task");
  });

  it("labels attempt 0 with redo priors as redo", () => {
    expect(classifyWakeReason(base({ redoPriorCount: 1, messages: [{ from: "lead", type: "task", created: "t" }], agentId: "fe" }))).toBe(
      "redo",
    );
  });

  it("labels dispatcher failure before mail:<type>", () => {
    expect(
      classifyWakeReason(base({ messages: [{ from: "dispatcher", type: "failure", created: "t" }], agentId: "fe", leadId: "lead" })),
    ).toBe("dispatcher_failure");
  });

  it("labels lead user/task as init when there is no reopen, or message predates the last reopen", () => {
    expect(classifyWakeReason(base({ lastReopenedAt: undefined }))).toBe("init");
    expect(classifyWakeReason(base({ lastReopenedAt: "2026-01-02T00:00:00.000Z", messages: [{ from: "user", type: "task", created: "2026-01-01T00:00:00.000Z" }] }))).toBe(
      "init",
    );
  });

  it("labels lead user/task as follow_up when created at or after the last reopen", () => {
    const at = "2026-01-02T00:00:00.000Z";
    expect(classifyWakeReason(base({ lastReopenedAt: at, messages: [{ from: "user", type: "task", created: at }] }))).toBe("follow_up");
    expect(classifyWakeReason(base({ lastReopenedAt: at, messages: [{ from: "user", type: "task", created: "2026-01-02T00:00:01.000Z" }] }))).toBe(
      "follow_up",
    );
  });

  it("does not treat a non-lead user/task as init/follow_up", () => {
    expect(
      classifyWakeReason(
        base({
          agentId: "fe-member",
          leadId: "lead",
          messages: [{ from: "user", type: "task", created: "t" }],
        }),
      ),
    ).toBe("mail:task");
  });

  it("uses mail:<type> for the first handled message otherwise", () => {
    expect(
      classifyWakeReason(base({ agentId: "fe", messages: [{ from: "lead", type: "reply", created: "t" }] })),
    ).toBe("mail:reply");
  });

  it("emits mail:other when the mail type is not a safe token", () => {
    expect(
      classifyWakeReason(base({ agentId: "fe", messages: [{ from: "lead", type: "bad type", created: "t" }] })),
    ).toBe("mail:other");
    expect(
      classifyWakeReason(base({ agentId: "fe", messages: [{ from: "lead", type: "x".repeat(33), created: "t" }] })),
    ).toBe("mail:other");
  });

  it("returns unknown when there are no handled messages", () => {
    expect(classifyWakeReason(base({ messages: [] }))).toBe("unknown");
  });
});

describe("buildWakeMetricRow", () => {
  it("builds success and failed rows with wakeId runId:round and omits unknown optionals", () => {
    const ok = buildWakeMetricRow({
      runId: "r1",
      round: 3,
      agentId: "lead",
      reason: "init",
      attempt: 0,
      durationMs: 10,
      ok: true,
    });
    expect(ok).toEqual({
      kind: "wake",
      runId: "r1",
      wakeId: "r1:3",
      agentId: "lead",
      reason: "init",
      attempt: 0,
      durationMs: 10,
      outcome: "success",
    });
    expect(Object.keys(ok).sort()).toEqual(["agentId", "attempt", "durationMs", "kind", "outcome", "reason", "runId", "wakeId"]);

    const fail = buildWakeMetricRow({
      runId: "r1",
      round: 4,
      agentId: "lead",
      reason: "retry",
      attempt: 1,
      durationMs: 5,
      ok: false,
      cancelled: true,
      runtimeMs: 2,
    });
    expect(fail.outcome).toBe("failed");
    expect(fail.cancelled).toBe(true);
    expect(fail.runtimeMs).toBe(2);
    expect(fail).not.toHaveProperty("contextBuildMs");
    expect(fail).not.toHaveProperty("contextBytes");
  });

  it("never writes outcome blocked", () => {
    const row = buildWakeMetricRow({
      runId: "r",
      round: 1,
      agentId: "a",
      reason: "mail:task",
      attempt: 0,
      durationMs: 1,
      ok: false,
    });
    expect(row.outcome).toBe("failed");
  });
});

describe("appendWakeMetric / emitWakeMetricBestEffort", () => {
  it("appends rows and separates a torn last line with LF", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-wm-"));
    const row1 = buildWakeMetricRow({ runId: "r", round: 1, agentId: "a", reason: "init", attempt: 0, durationMs: 1, ok: true });
    appendWakeMetric(dir, row1);
    const file = path.join(dir, WAKE_METRICS_FILE);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").trimEnd()); // tear trailing LF
    const row2 = buildWakeMetricRow({ runId: "r", round: 2, agentId: "a", reason: "mail:reply", attempt: 0, durationMs: 2, ok: true });
    appendWakeMetric(dir, row2);
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    expect(lines.map((l) => JSON.parse(l) as WakeMetricRow).map((r) => r.wakeId)).toEqual(["r:1", "r:2"]);
  });

  it("isolates write failures and a throwing logger", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-wm-"));
    const blocked = path.join(dir, "as-file");
    fs.writeFileSync(blocked, "x");
    // make runDir a file so mkdir/append fails
    expect(() =>
      emitWakeMetricBestEffort({
        runDir: blocked,
        build: () => {
          throw new Error("build boom");
        },
        log: () => {
          throw new Error("log boom");
        },
      }),
    ).not.toThrow();

    let logged: unknown;
    emitWakeMetricBestEffort({
      runDir: blocked,
      build: () => buildWakeMetricRow({ runId: "r", round: 1, agentId: "a", reason: "x", attempt: 0, durationMs: 1, ok: true }),
      log: (e, f) => {
        logged = { e, f };
      },
    });
    expect(logged).toMatchObject({ e: "metrics_error" });
  });
});

describe("wake-metrics safe clock and attribution", () => {
  it("returns undefined from wakeMetricsNow/Duration when the clock throws; never a fake 0", () => {
    setWakeMetricsClock(() => {
      throw new Error("clock down");
    });
    expect(wakeMetricsNow()).toBeUndefined();
    expect(wakeMetricsDurationMs(1)).toBeUndefined();
    expect(wakeMetricsDurationMs(undefined, 2)).toBeUndefined();
    expect(wakeMetricsAddMs(undefined, undefined)).toBeUndefined();
    // First-attempt contextBuildMs needs both contributions; a partial sample is absent.
    expect(wakeMetricsAddMs(3, undefined)).toBeUndefined();
    expect(wakeMetricsAddMs(undefined, 4)).toBeUndefined();
    expect(wakeMetricsAddMs(3, 4)).toBe(7);
  });

  it("notes clock / attribution measurement failures for a best-effort diagnostic", () => {
    const c1 = createWakeMetricsFailureCollector();
    setWakeMetricsClock(() => {
      throw new Error("clock down");
    });
    expect(wakeMetricsNow(c1)).toBeUndefined();
    expect(c1.take()).toEqual(["clock"]);

    const c2 = createWakeMetricsFailureCollector();
    setWakeMetricsClock(undefined);
    expect(wakeMetricsAddMs(5, undefined, c2)).toBeUndefined();
    expect(c2.take()).toEqual(["clock"]);

    const c3 = createWakeMetricsFailureCollector();
    setWakeMetricsAttributionHook(() => {
      throw "attr string throw";
    });
    expect(safePromptSourceBytes([{ source: "protocol", text: "x" }], c3)).toBeUndefined();
    expect(c3.take()).toEqual(["attribution"]);
  });

  it("emits metrics_error when measurement failed even if the row append succeeds", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-wm-"));
    const failures = createWakeMetricsFailureCollector();
    setWakeMetricsAttributionHook(() => {
      throw 42;
    });
    const logged: { e: string; f?: Record<string, unknown> }[] = [];
    emitWakeMetricBestEffort({
      runDir: dir,
      failures,
      build: () => {
        const context = safePromptSourceBytes([{ source: "protocol", text: "x" }], failures);
        return buildWakeMetricRow({
          runId: "r",
          round: 1,
          agentId: "a",
          reason: "init",
          attempt: 0,
          durationMs: 1,
          contextBytes: context?.total,
          ok: true,
        });
      },
      log: (e, f) => {
        logged.push({ e, f });
      },
    });
    const row = JSON.parse(fs.readFileSync(path.join(dir, WAKE_METRICS_FILE), "utf8").trim()) as WakeMetricRow;
    expect(row).not.toHaveProperty("contextBytes");
    expect(logged).toEqual([{ e: "metrics_error", f: { error: "measurement_failed:attribution" } }]);
  });

  it("keeps attempt-local collectors isolated under overlapping use", async () => {
    setWakeMetricsClock(() => {
      throw new Error("clock down");
    });
    const a = createWakeMetricsFailureCollector();
    const b = createWakeMetricsFailureCollector();
    await Promise.all([
      Promise.resolve().then(() => {
        expect(wakeMetricsNow(a)).toBeUndefined();
        expect(a.take()).toEqual(["clock"]);
      }),
      Promise.resolve().then(() => {
        expect(wakeMetricsNow(b)).toBeUndefined();
        expect(b.take()).toEqual(["clock"]);
      }),
    ]);
  });

  it("emits at most one metrics_error combining append and measurement failures", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-wm-"));
    // runDir as a file → mkdir/append fails (same seam as the write-failure isolation test).
    const blocked = path.join(dir, "as-file");
    fs.writeFileSync(blocked, "x");
    const failures = createWakeMetricsFailureCollector();
    failures.note("clock");
    const logged: { e: string; f?: Record<string, unknown> }[] = [];
    emitWakeMetricBestEffort({
      runDir: blocked,
      failures,
      build: () => buildWakeMetricRow({ runId: "r", round: 1, agentId: "a", reason: "init", attempt: 0, durationMs: 1, ok: true }),
      log: (e, f) => {
        logged.push({ e, f });
      },
    });
    expect(logged).toHaveLength(1);
    expect(logged[0]!.e).toBe("metrics_error");
    expect(String(logged[0]!.f?.error)).toMatch(/\S/);
    expect(logged[0]!.f?.measurement).toEqual(["clock"]);
  });

  it("omits durationMs from the row when the measurement is absent", () => {
    const row = buildWakeMetricRow({
      runId: "r",
      round: 1,
      agentId: "a",
      reason: "init",
      attempt: 0,
      ok: true,
    });
    expect(row).not.toHaveProperty("durationMs");
  });

  it("safePromptSourceBytes swallows an attribution hook throw", () => {
    setWakeMetricsAttributionHook(() => {
      throw new Error("attr");
    });
    expect(safePromptSourceBytes([{ source: "protocol", text: "x" }])).toBeUndefined();
  });
});
