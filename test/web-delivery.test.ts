import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { deriveDelivery } from "../src/delivery-status.js";
import { runOverview } from "../web/src/client/run-overview.js";
import { RUN_ID, scenario } from "./fixtures/lyceum-skill/status/scenarios.js";
import { group } from "../web/src/client/task-data.js";
import { runLabel } from "../web/src/client/view.js";
import type { Run } from "../web/src/types.js";

const dir = path.join(import.meta.dirname, "fixtures/delivery");
const labels = { running: "執行中", waiting: "等待中", blocked: "受阻", in_review: "待審查", deliverable: "可交付", stopped: "已停止" };
it.each(fs.readdirSync(dir))("renders the core decision and next action for %s", (file) => {
  const { facts, expected } = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
  const delivery = deriveDelivery(facts);
  const run: Run = { ...facts.run, delivery };
  expect(runLabel(run)).toBe(labels[expected.state as keyof typeof labels]);
  const [, current, next] = runOverview(run, "up");
  if (["blocked", "waiting", "in_review"].includes(expected.state)) expect(group(run)).toBe("attention");
  expect(current.text).toContain(delivery.detail);
  expect(next.text).toContain(delivery.next[0]!.text);
  expect(runOverview(run, "down")[1].text).toContain("過期");
});

it("the status Skill preserves each state from CLI JSON", () => {
  const mock = scenario();
  try {
    const seen = new Set<string>();
    for (const file of fs.readdirSync(dir)) {
      const { facts, expected } = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
      if (seen.has(expected.state)) continue;
      seen.add(expected.state);
      const delivery = deriveDelivery(facts);
      mock.editRun(run => { Object.assign(run, facts.run, { run_id: RUN_ID, delivery }); });
      const result = mock.run("status.mjs", ["show", "--run", RUN_ID, "--project", "demo"]);
      expect(result.code).toBe(0);
      expect(result.out.data.delivery).toEqual(delivery);
    }
    expect(seen.size).toBe(6);
  } finally {
    mock.fx.env.cleanup();
  }
}, 15000);

it("keeps legacy completion labels", () => {
  expect(runLabel({ state: "ended", outcome: "completed", outcome_verified: true } as Run)).toBe("完成");
});
