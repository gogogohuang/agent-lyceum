import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { digestOf } from "../src/review-evidence.js";
import * as admission from "../src/solo-evidence-admission.js";
import { readSnapshot } from "../src/solo-evidence-finalize.js";
import * as investigation from "../src/solo-evidence-investigation.js";
import * as journal from "../src/solo-evidence-journal.js";
import { runProbes, serializeProbes } from "../src/solo-evidence-probes.js";
import { replay } from "../src/solo-evidence-replay.js";
import { historicalInvestigation } from "./fixtures/solo-evidence/historical.js";

it("checks synthetic implementation receipts offline independently of missing review", async ({ onTestFinished }) => {
  const guard = vi.spyOn(admission, "enabledEvidencePolicy").mockImplementation(admission.parseEvidencePolicy);
  const { dir, cleanup } = await historicalInvestigation(true, true).finally(() => guard.mockRestore());
  onTestFinished(cleanup);
  const pointer = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).verify_done;
  const { policy, binding } = readSnapshot(dir, pointer);
  const input = { policy, binding, commands: [{ name: "unit", run: "exit 0", timeout_sec: 5 }],
    cases: [], findings: [], overlayDigest: digestOf([]) };
  const proof = serializeProbes(input, runProbes(input, request => ({
    requestDigest: digestOf(request), exit: request.phase === "red" ? 1 : 0,
    assertions: request.names.map(name => ({ name, passed: request.phase !== "red" })),
  })));
  const file = join(dir, "evidence-probes-" + pointer.epoch + ".json");
  const read = journal.readJournal;
  let pin = proof.pin;
  const spy = vi.spyOn(journal, "readJournal").mockImplementation((...args) => {
    const value = read(...args)!;
    Object.assign(value.receipts[0]!, { probePin: pin });
    return value;
  });
  vi.stubEnv("PATH", "");
  onTestFinished(() => { spy.mockRestore(); vi.unstubAllEnvs(); });
  const check = () => replay(dir).blockers.join();
  expect(check()).toContain("probe");
  writeFileSync(file, proof.bytes);
  expect(replay(dir).blockers).toEqual(["Missing, stale or conflicting archived review evidence"]);
  pin = digestOf("wrong");
  expect(check()).toContain("probe");
  for (const receipts of [[], [...JSON.parse(proof.bytes).receipts].reverse()]) {
    const bytes = JSON.stringify({ ...JSON.parse(proof.bytes), receipts });
    pin = digestOf(bytes);
    writeFileSync(file, bytes);
    expect(check()).toContain("probe");
  }
  writeFileSync(file, proof.bytes.slice(0, -1));
  pin = proof.pin;
  expect(check()).toContain("probe");
});

it("blocks an archived investigation when source validation fails", async ({ onTestFinished }) => {
  const { dir, cleanup } = await historicalInvestigation();
  onTestFinished(cleanup);
  const pointer = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).verify_done;
  const { binding } = readSnapshot(dir, pointer);
  const spy = vi.spyOn(investigation, "assertInvestigation").mockImplementation(() => { throw Error("unavailable"); });
  onTestFinished(() => { spy.mockRestore(); });
  expect(replay(dir).status).toBe("BLOCKED");
  expect(spy).toHaveBeenCalledWith([readFileSync(join(dir, "task.md"), "utf8")],
    readFileSync(join(dir, "result.md"), "utf8"), ["src"], binding.data, undefined);
});
