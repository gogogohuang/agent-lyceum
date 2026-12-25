import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readEvidence } from "../web/src/server/evidence.js";
import { historicalInvestigation } from "./fixtures/solo-evidence/historical.js";

it("invalidates approval when only verify settings change", async ({ onTestFinished }) => {
  const { dir, cleanup, review } = await historicalInvestigation(true, true, true);
  onTestFinished(cleanup);
  expect(await review()).toMatchObject({ review: "pass" });
  const file = join(process.env.AGENT_LYCEUM_CONFIG_HOME!, "projects/demo/project.yaml");
  const original = readFileSync(file, "utf8");
  const read = async () => (await readEvidence(join(dir, "../../../.."), "demo", "historical")).body;
  const approved = { freshness: "current", review: { approved: true }, delivery: { eligible: true } };
  expect(await read()).toMatchObject(approved);
  writeFileSync(file, original.replace("verify:\n", "verify:\n  bind_task: true\n"));
  expect(await read()).toMatchObject({
    freshness: "stale", review: { approved: false }, delivery: { eligible: false }, canResume: false,
  });
  writeFileSync(file, original);
  expect(await read()).toMatchObject(approved);

  const stateFile = join(dir, "state.json");
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  delete state.verify_done.configDigest;
  writeFileSync(stateFile, JSON.stringify(state));
  expect(await read()).toMatchObject({ freshness: "stale", canResume: false });
});
