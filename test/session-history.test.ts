import { it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { sessionHistory } from "../src/session-history.js";
it("deduplicates rotated logs and reports missing evidence separately from observed context", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "history-"));
  try {
    expect(sessionHistory(dir)).toMatchObject({ coverage: null, peak: null, incomplete: true });
    const common = { attempt: "a-1", round: 1, agent: "dev--2", runtime: "codex", text: "secret" };
    const events = [
      {
        ...common,
        event: "session_plan",
        decision: "handoff",
        reason: "context-limit",
        previous: "a".repeat(64),
        budget: { tokens: 61000, projected: 70200 },
      },
      { ...common, event: "session_checkpoint_check", validity: "verified" },
      {
        ...common,
        event: "session_result",
        ok: true,
        session: "b".repeat(64),
        context_tokens: 7000,
        context_window: 100000,
        calls: 1,
      },
      { ...common, event: "session_plan", attempt: "a-2" },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n");
    for (const name of ["log.1.jsonl", "log.jsonl"]) fs.writeFileSync(path.join(dir, name), events);
    const report = sessionHistory(dir);
    expect(report).toMatchObject({
      attempts: 2,
      peak: 7000,
      coverage: 0.5,
      incomplete: true,
      observedRotations: 1,
      costSavings: null,
      quality: null,
    });
    expect(report.timeline[0]).toMatchObject({ recovery: "verified", before: 61000, after: 7000, calls: 1 });
    expect(JSON.stringify(report)).not.toContain("secret");
    expect(fs.readFileSync(path.join(dir, "log.jsonl"), "utf8")).toBe(events);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
