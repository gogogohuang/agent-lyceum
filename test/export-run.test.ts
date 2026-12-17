import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportRun } from "../src/export-run.js";

let root: string;
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const sha = (c: string) => c.repeat(40);

describe("exportRun", () => {
  it("keeps stage records, manifests and ledger entries of the run, and drops other events", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-lyceum-export-"));
    const runDir = path.join(root, "runs", "run-1");
    fs.mkdirSync(path.join(runDir, "stages", "assemble-r1"), { recursive: true });
    fs.writeFileSync(
      path.join(runDir, "log.1.jsonl"),
      `${JSON.stringify({ ts: "t0", event: "stage-start", stage: "assemble" })}\n${JSON.stringify({ ts: "t0", event: "wake-start" })}\n`,
    );
    fs.writeFileSync(
      path.join(runDir, "log.jsonl"),
      [
        { ts: "t1", event: "wake-start" },
        { ts: "t2", event: "review-end", verdict: "pass" },
        { ts: "t3", event: "pipeline-end", result: "pass" },
        { ts: "t4", event: "note", text: "x" },
      ].map((o) => JSON.stringify(o)).join("\n") + "\nnot json\n",
    );
    fs.writeFileSync(path.join(runDir, "stages", "assemble-r1", "context-manifest.json"), JSON.stringify({ schema_version: 1, stage: "assemble" }));
    const entry = (impl: string, id: string) => ({ v: 1, impl_run_id: impl, review_id: id, base: sha("a"), head: sha("b"), input_digest: "d", verify_head: null, impl_runtime: "codex", reviewer_runtime: "claude-code", reviewer_model: null, verdict: "pass", attempt_no: 1, at: "t" });
    fs.writeFileSync(path.join(root, "review-ledger.jsonl"), `${JSON.stringify(entry("run-1", "r1"))}\n${JSON.stringify(entry("other", "r2"))}\n`);

    const lines = exportRun(runDir);
    const events = lines.map((l) => (JSON.parse(l) as { event: string }).event);
    expect(events).toEqual(["stage-start", "review-end", "pipeline-end", "context-manifest", "review-ledger"]);
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>)[3]).toMatchObject({ stage: "assemble", stage_dir: "assemble-r1" });
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>)[4]).toMatchObject({ impl_run_id: "run-1", review_id: "r1" });
  });

  it("is empty for a run with no log, stages or ledger", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-lyceum-export-"));
    fs.mkdirSync(path.join(root, "runs", "run-2"), { recursive: true });
    expect(exportRun(path.join(root, "runs", "run-2"))).toEqual([]);
  });
});
