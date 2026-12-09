import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ClaimStatus } from "../src/message-store.js";
import { WAKE_METRICS_FILE } from "../src/wake-metrics.js";
import {
  buildWakeSkipRow,
  earlierState,
  emitWakeSkipBestEffort,
  parseWakeSkipRow,
  setWakeSkipFaultHook,
  type WakeSkipEarlier,
} from "../src/wake-skip.js";

afterEach(() => setWakeSkipFaultHook(undefined));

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

  it("round-trips optional earlier when it matches reason", () => {
    const row = buildWakeSkipRow({
      runId: "run-a",
      skipId: "dup:src:fe",
      at: "2026-12-09T12:00:00.000Z",
      agentId: "fe",
      reason: "already-running",
      messageIds: ["m1"],
      afterRound: 1,
      earlier: "queued",
    });
    expect(row.earlier).toBe("queued");
    expect(parseWakeSkipRow(row)).toEqual(row);
    const read = buildWakeSkipRow({
      runId: "run-a",
      skipId: "dup:src:fe2",
      at: "2026-12-09T12:00:00.000Z",
      agentId: "fe",
      reason: "already-processed",
      messageIds: ["m1"],
      afterRound: 1,
      earlier: "read",
    });
    expect(parseWakeSkipRow(read)).toEqual(read);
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

  it("rejects an impossible calendar at even when Date.parse is finite", () => {
    const impossible = "2026-02-30T00:00:00.000Z";
    expect(Number.isFinite(Date.parse(impossible))).toBe(true);
    expect(new Date(impossible).toISOString()).not.toBe(impossible);
    const base = {
      kind: "wake-skip",
      v: 1,
      runId: "run-a",
      skipId: "ready:c1",
      at: impossible,
      agentId: "lead",
      reason: "already-processed",
      messageIds: ["m1"],
      afterRound: 1,
    };
    expect(parseWakeSkipRow(base)).toBeNull();
  });

  it("still accepts valid UTC at with optional millisecond precision", () => {
    const base = {
      kind: "wake-skip",
      v: 1,
      runId: "run-a",
      skipId: "ready:c1",
      agentId: "lead",
      reason: "already-processed",
      messageIds: ["m1"],
      afterRound: 1,
    };
    const withMs = { ...base, at: "2026-12-09T12:00:00.000Z" };
    const withoutMs = { ...base, at: "2026-12-09T12:00:00Z" };
    expect(parseWakeSkipRow(withMs)).toEqual(withMs);
    expect(parseWakeSkipRow(withoutMs)).toEqual(withoutMs);
  });

  it("returns null when earlier is invalid or mismatches reason", () => {
    const base = {
      kind: "wake-skip",
      v: 1,
      runId: "run-a",
      skipId: "dup:s:fe",
      at: "2026-12-09T12:00:00.000Z",
      agentId: "fe",
      reason: "already-running",
      messageIds: ["m1"],
      afterRound: 1,
    };
    expect(parseWakeSkipRow({ ...base, earlier: "bogus" })).toBeNull();
    expect(parseWakeSkipRow({ ...base, earlier: "read" })).toBeNull();
    expect(
      parseWakeSkipRow({
        ...base,
        reason: "already-processed",
        earlier: "queued",
      }),
    ).toBeNull();
    expect(
      parseWakeSkipRow({
        ...base,
        reason: "no-actionable-work",
        earlier: "queued",
      }),
    ).toBeNull();
  });

  it("still parses a slice-A row that has no earlier field", () => {
    const raw = {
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
    expect(parseWakeSkipRow(raw)).toEqual(raw);
  });
});

describe("earlierState", () => {
  const locations = ["inbox", "pending", "read"] as const;
  const statuses: Array<ClaimStatus | undefined> = [
    undefined,
    "claimed",
    "output_ready",
    "committed",
    "abandoned",
  ];
  const expected: Record<string, WakeSkipEarlier> = {
    "inbox|undefined": "queued",
    "inbox|claimed": "claimed",
    "inbox|output_ready": "claimed",
    "inbox|committed": "read",
    "inbox|abandoned": "queued",
    "pending|undefined": "queued",
    "pending|claimed": "claimed",
    "pending|output_ready": "claimed",
    "pending|committed": "read",
    "pending|abandoned": "queued",
    "read|undefined": "read",
    "read|claimed": "read",
    "read|output_ready": "read",
    "read|committed": "read",
    "read|abandoned": "read",
  };

  for (const loc of locations) {
    for (const st of statuses) {
      const key = `${loc}|${st}`;
      it(`${key} → ${expected[key]}`, () => {
        expect(earlierState(loc, st)).toBe(expected[key]);
      });
    }
  }
});

describe("emitWakeSkipBestEffort", () => {
  it("appends a wake-skip row", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-skip-"));
    try {
      emitWakeSkipBestEffort({
        runDir: dir,
        build: () =>
          buildWakeSkipRow({
            runId: "run-a",
            skipId: "empty:lead:0",
            at: "2026-12-09T12:00:00.000Z",
            agentId: "lead",
            reason: "no-actionable-work",
            messageIds: [],
            afterRound: 0,
          }),
      });
      const lines = fs.readFileSync(path.join(dir, WAKE_METRICS_FILE), "utf8").trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!).kind).toBe("wake-skip");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("both sinks failing still returns without throw", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-skip-"));
    try {
      fs.mkdirSync(path.join(dir, WAKE_METRICS_FILE));
      setWakeSkipFaultHook(() => {
        /* append path will EISDIR without needing the hook */
      });
      expect(() =>
        emitWakeSkipBestEffort({
          runDir: dir,
          build: () =>
            buildWakeSkipRow({
              runId: "run-a",
              skipId: "empty:lead:0",
              at: "2026-12-09T12:00:00.000Z",
              agentId: "lead",
              reason: "no-actionable-work",
              messageIds: [],
              afterRound: 0,
            }),
          log: () => {
            throw new Error("log also failed");
          },
        }),
      ).not.toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
