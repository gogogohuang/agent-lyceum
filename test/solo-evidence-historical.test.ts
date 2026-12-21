import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadRunState } from "../src/run-store.js";
import { readSnapshot, validateSnapshot } from "../src/solo-evidence-finalize.js";
import { historicalInvestigation } from "./fixtures/solo-evidence/historical.js";

const read = (dir: string, name: string) => readFileSync(join(dir, name), "utf8");

function checkArchive({ dir, task, sha }: Awaited<ReturnType<typeof historicalInvestigation>>) {
  const state = loadRunState(dir);
  expect(JSON.parse(read(dir, "state.json"))).toMatchObject({
    schema_version: 6,
    verify_done: { epoch: 1, snapshotId: expect.stringMatching(/^[a-f0-9]{64}$/) },
  });
  const pointer = state.verify_done!;
  const folder = join(dir, "evidence", String(pointer.epoch), pointer.snapshotId!);
  const validate = () =>
    validateSnapshot(pointer, read(folder, "report.md"), read(folder, "inputs.json"),
      read(folder, "matrix.json"), read(folder, "manifest.json"));
  const snapshot = readSnapshot(dir, pointer);
  expect(validate()).toEqual(snapshot);
  expect(read(dir, "task.md")).toBe(task);
  expect(snapshot.binding.data).toMatchObject({ task, sourceSha: sha, nonce: pointer.nonce, epoch: 1 });
  expect(snapshot.report).toBe(read(dir, "result.md"));
  expect(snapshot.report).toBe(read(dir, "done-1.md"));
  expect(snapshot.report).toContain("Observed src/a");
  expect(snapshot.matrix).toMatchObject({
    mandatory: "PASS",
    review: { required: false, approved: false },
    delivery: { observed: false },
  });
  return { folder, pointer, snapshot, validate };
}

it("rejects a changed archived input at the same epoch without affecting another investigation", async ({ onTestFinished }) => {
  const first = await historicalInvestigation();
  onTestFinished(first.cleanup);
  const second = await historicalInvestigation();
  onTestFinished(second.cleanup);
  const a = checkArchive(first);
  const b = checkArchive(second);
  expect(a.pointer.snapshotId).not.toBe(b.pointer.snapshotId);
  // Still valid JSON with identical values. Only the stored bytes changed.
  appendFileSync(join(a.folder, "inputs.json"), " ");
  expect(loadRunState(first.dir).verify_done).toEqual(a.pointer);
  expect(a.validate).toThrow("Invalid evidence snapshot");
  expect(() => readSnapshot(first.dir, a.pointer)).toThrow("Invalid evidence snapshot");
  expect(checkArchive(second).snapshot).toEqual(b.snapshot);
});
