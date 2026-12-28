import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { parseIntentContract } from "../src/intent-contract.js";
import { RUN_A, sandbox } from "./fixtures/lyceum-skill/launch/harness.js";

function fixture(revision = 1) {
  const request = "修改 src/a.ts，並新增測試/b.ts";
  const source = { id: "ticket", version: "v1" };
  const limits = { revision, readOnly: false, deny: [] };
  const target = { unitId: "edit", pathId: "a", action: "write-product" as const,
    sourceId: source.id, version: source.version, quote: "修改 src/a.ts" };
  const authority = { ...limits, at: revision, sources: [{ ...source, text: request }], targets: [target] };
  const intent = {
    request, sources: [source.id], clarifications: [], assumptions: [], allow: ["src/a.ts"], exclude: ["測試/**"],
    criteria: [{ id: "A", expected: request }],
    contract: {
      ...limits, version: 1, sources: [{ ...source, quote: request }],
      paths: [
        { id: "a", sourceId: source.id, kind: "literal", value: "src/a.ts" },
        { id: "b", sourceId: source.id, kind: "glob", value: "測試/**" },
      ],
      units: [{ id: "edit", role: "dev", phase: "edit", action: "write-product",
        pathIds: ["a"], sourceId: source.id, capabilities: [] }],
    },
  };
  const task = () => "## Intent\n" + JSON.stringify(intent) + "\n## Intent Authority\n" + JSON.stringify(authority);
  return { authority, intent, target, task };
}

it("requires an exact action, target and version for mixed allowed and excluded work at both boundaries", async () => {
  const { readHostIntent } = await import(path.resolve("skills/lyceum/scripts/intent-source.mjs"));
  const good = fixture();
  expect(readHostIntent(good.task()).intent).toEqual(good.intent);
  expect(parseIntentContract(good.intent, good.authority).kind).toBe("root");
  for (const change of [{version:"v2"}, {pathId:"b"}, {quote:"新增測試/b.ts"}, {action:"write-test"}, {unitId:"fake"}]) {
    const f = fixture();
    Object.assign(f.target, change);
    expect(() => readHostIntent(f.task())).toThrow(/intent/i);
    expect(parseIntentContract(f.intent, f.authority).kind).toBe("invalid");
  }
});

it("requires matching history and digest before skipping an internal fix in Host recovery", () => {
  const box = sandbox();
  try {
    box.addRun({ run_id: RUN_A, name: "build", state: "interrupted" });
    const dir = path.join(box.home, "projects/demo/runs", RUN_A);
    fs.mkdirSync(path.join(dir, "followups"), { recursive: true });
    const f = fixture();
    const root = parseIntentContract(f.intent, f.authority);
    if (root.kind !== "root") throw Error("invalid fixture");
    const text = "Address findings";
    fs.writeFileSync(path.join(dir, "task.md"), f.task());
    fs.writeFileSync(path.join(dir, "followups/1.md"), text);
    fs.writeFileSync(path.join(dir, "followups/2.md"), fixture(2).task());
    const history = (flag: boolean) => fs.writeFileSync(path.join(dir,"state.json"), JSON.stringify({
      run_id: RUN_A, reopened: [{review_fix:flag},{review_fix:false}],
    }));
    const recover = () => box.sh("launch",["resume","--run",RUN_A,"--confirm-recover","--poll-ms","50","--wait-ms","4000"]).json;
    history(true);
    expect(recover().error?.code).toBe("task_incomplete");
    fs.writeFileSync(path.join(dir,"intent-2.json"),JSON.stringify({run:RUN_A, reviewFix:1,
      document:createHash("sha256").update(text).digest("hex"),fingerprint:root.fingerprint}));
    history(false);
    expect(recover().error?.code).toBe("task_incomplete");
    history(true);
    fs.writeFileSync(path.join(dir, "followups/1.md"), text+" changed");
    expect(recover().error?.code).toBe("task_incomplete");
    expect(box.starts()).toEqual([]);
    fs.writeFileSync(path.join(dir, "followups/1.md"), text);
    expect(recover().ok).toBe(true);
  } finally { box.cleanup(); }
});
