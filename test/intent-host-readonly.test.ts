import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { openIntent } from "../src/intent-session.js";
import type { ResolvedProject } from "../src/config.js";
import { sandbox } from "./fixtures/lyceum-skill/launch/harness.js";

const boxes: ReturnType<typeof sandbox>[] = [];
afterEach(() => { for (const box of boxes.splice(0)) box.cleanup(); });

function task(checkPhase: string, workflow = false) {
  const source = { id: "user", version: "turn-1" };
  const request = "Design the counter and check examples without writing files.";
  const limits = { revision: 1, readOnly: true, deny: ["write-product", "write-test"] };
  const authority = { ...limits, at: 1, targets: [], sources: [{ ...source, text: request }] };
  const unit = { sourceId: source.id, role: "dev", pathIds: [], capabilities: [] };
  const contract = { ...limits, version: 1, paths: [], sources: [{ ...source, quote: request }], units: [
    { ...unit, id: "design", phase: workflow ? "evidence" : "design", action: "read" },
    { ...unit, id: "check", phase: checkPhase, action: "verify" },
  ] };
  const intent = { request, contract, clarifications: [], assumptions: [], sources: [source.id],
    allow: [], exclude: [], criteria: [{ id: "design", expected: request }] };
  return [workflow ? "---\nworkflow: investigate\n---" : "# Design", "## Intent", JSON.stringify(intent),
    "## Intent Authority", JSON.stringify(authority)].join("\n");
}

function setup() {
  const box = sandbox();
  boxes.push(box);
  const launch = (text: string) => box.sh("launch", ["run", "--task-file", box.file("input.md", text)]).json;
  function bind(text: string, stage?: string) {
    const dir = fs.mkdtempSync(path.join(box.dir, "synthetic-"));
    const project = { run: { id: "demo", dir, layout: "run" }, lead: "dev", agents: { dev: { name: "dev" } },
      solo: "run" } as unknown as ResolvedProject;
    fs.writeFileSync(path.join(dir, "task.md"), text);
    return openIntent(project, 0, text)!.resolve(project, "dev", [], "claim", !!stage, dir, stage);
  }
  return { box, launch, bind };
}

it("reports incompatible Solo phases before launch and keeps both actions read-only after Host correction", () => {
  const { box, launch, bind } = setup();
  expect(() => bind(task("verify"))).toThrow("outside verified scope");
  const refusal = launch(task("verify"));
  expect(refusal.error?.code).toBe("task_incomplete");
  expect(refusal.error?.message).toContain("one phase");
  expect(box.starts()).toEqual([]);
  expect(launch(task("design")).ok).toBe(true);
  expect(bind(String(box.runs()[0]!.received))).toMatchObject([
    { action: "read", readOnly: true, paths: [], binding: { phase: "design" } },
    { action: "verify", readOnly: true, paths: [], binding: { phase: "design" } },
  ]);
});

it("keeps separate scheduled read-only workflow stages", () => {
  const { box, launch, bind } = setup();
  expect(launch(task("cause-report", true)).ok).toBe(true);
  const text = String(box.runs()[0]!.received);
  expect(bind(text, "evidence")).toMatchObject([{ action: "read", readOnly: true }]);
  expect(bind(text, "cause-report")).toMatchObject([{ action: "verify", readOnly: true }]);
});
