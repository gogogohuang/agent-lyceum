import { describe, expect, it } from "vitest";
import { buildWakeSkipRow, parseWakeSkipRow } from "../src/wake-skip.js";

describe("buildWakeSkipRow / parseWakeSkipRow", () => {
  it("round-trips a required-fields skip row", () => {
    const row = buildWakeSkipRow({
      runId: "run-a",
      skipId: "ready:claim-1",
      at: "2026-12-09T12:00:00.000Z",
      agentId: "lead",
      reason: "already-processed",
      messageIds: ["m1", "m2"],
      afterRound: 3,
    });
    expect(row).toEqual({
      kind: "wake-skip",
      v: 1,
      runId: "run-a",
      skipId: "ready:claim-1",
      at: "2026-12-09T12:00:00.000Z",
      agentId: "lead",
      reason: "already-processed",
      messageIds: ["m1", "m2"],
      afterRound: 3,
    });
    expect(parseWakeSkipRow(row)).toEqual(row);
  });

  it("includes optional from/source when provided", () => {
    const row = buildWakeSkipRow({
      runId: "run-a",
      skipId: "dup:src:fe",
      at: "2026-12-09T12:00:00.000Z",
      agentId: "fe",
      reason: "already-running",
      messageIds: ["earlier"],
      afterRound: 0,
      from: "lead",
      source: "lead/outbox/1.md",
    });
    expect(row.from).toBe("lead");
    expect(row.source).toBe("lead/outbox/1.md");
    expect(parseWakeSkipRow(row)).toEqual(row);
  });

  it("accepts empty messageIds for no-actionable-work", () => {
    const row = buildWakeSkipRow({
      runId: "run-a",
      skipId: "empty:lead:2",
      at: "2026-12-09T12:00:00.000Z",
      agentId: "lead",
      reason: "no-actionable-work",
      messageIds: [],
      afterRound: 2,
    });
    expect(parseWakeSkipRow(row)).toEqual(row);
  });

  it("returns null for unknown reason, wrong kind, or bad fields", () => {
    const base = {
      kind: "wake-skip",
      v: 1,
      runId: "run-a",
      skipId: "ready:c1",
      at: "2026-12-09T12:00:00.000Z",
      agentId: "lead",
      reason: "already-processed",
      messageIds: ["m1"],
      afterRound: 1,
    };
    expect(parseWakeSkipRow({ ...base, reason: "other" })).toBeNull();
    expect(parseWakeSkipRow({ ...base, kind: "wake" })).toBeNull();
    expect(parseWakeSkipRow({ ...base, v: 2 })).toBeNull();
    expect(parseWakeSkipRow({ ...base, afterRound: -1 })).toBeNull();
    expect(parseWakeSkipRow({ ...base, messageIds: "m1" })).toBeNull();
    expect(parseWakeSkipRow({ ...base, messageIds: [1] })).toBeNull();
    expect(parseWakeSkipRow({ ...base, agentId: "" })).toBeNull();
    expect(parseWakeSkipRow(null)).toBeNull();
  });
});
