import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { contextCandidates } from "../packages/lyceum-ctx-tool/src/core.js";
import type { WakeInput } from "../src/adapters/index.js";
import { callAgent } from "../src/call.js";
import { runTeam } from "../src/dispatcher.js";
import { authorizedMemory, MEMORY_RETRIEVAL_DEFAULTS } from "../src/memory-retrieval.js";
import { buildCallUserPrompt } from "../src/prompt.js";
import { outboxDir } from "../src/policy.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, makeMemoryEnv, type TestEnv, write } from "./helpers.js";

let env: TestEnv;
const task = "Which quartzsync retry policy applies?";
const denied = "UNGRANTED_347_QUARTZ";
const ok = { ok: true, text: "checked", exitCode: 0, timedOut: false };

beforeEach(() => {
  vi.stubEnv("TMPDIR", fs.realpathSync(os.tmpdir()));
  env = makeMemoryEnv();
  env.editProjectYaml(t => t.replace("wake_timeout_sec: 600",
    "wake_timeout_sec: 600\n  max_optional_bytes: 4096\n  memory_retrieval: { enabled: true }"));
  write(path.join(env.repo, "memory/secret.md"), "quartzsync retry " + denied);
  write(path.join(env.repo, ".ctx/config.json"), JSON.stringify({
    version: 1, roots: { hidden: "memory" }, sources: [{ id: "hidden", root: "hidden", kind: "memory" }],
  }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  env?.cleanup();
});

for (const soloAgent of [undefined, "lead"]) {
  it(`${soloAgent ? "solo" : "team"} rebuilds grants on resume without discovering the repo`, async () => {
    // Leave Team in zero-config discovery territory and Solo next to a valid, untrusted config.
    if (!soloAgent) fs.unlinkSync(path.join(env.repo, ".ctx/config.json"));
    const project = env.project();
    const dir = project.agents.lead!.memory.project!;
    const runDir = path.join(project.paths.runs, "ctx-grants");
    write(path.join(dir, "retry.md"), "quartzsync retry OLD_GRANT");
    const seen: WakeInput[] = [];
    const diagnostics: string[] = [];
    const options = { runDir, log: (line: string) => diagnostics.push(line), invoker: async (i: WakeInput) => {
      seen.push(i);
      write(path.join(outboxDir(i.project, "lead"), "done.md"),
        `---\nto: lead\ntype: done\nsubject: checked\noutcome: completed\n---\n\n${FULL_DONE}`);
      return { ...ok, sessionId: "previous-session" };
    } };
    const first = await runTeam({ ...options, project, soloAgent, task: prepareTask({ text: task, cwd: env.root, runDir }) });
    expect(first.endReason).toBe("done");
    expect(seen[0]!.userPrompt).toContain("OLD_GRANT");
    env.editProjectYaml(t => t.replace("project: agents/lead/memory", "project: agents/lead/replacement"));
    const next = env.project();
    const fresh = next.agents.lead!.memory.project!;
    expect(fresh).not.toBe(dir);
    write(path.join(fresh, "retry.md"), "quartzsync retry CURRENT_GRANT");
    const resumed = await runTeam({ ...options, project: next, resume: loadRunState(runDir), followup: { text: task } });
    expect(resumed.endReason).toBe("done");
    expect(seen).toHaveLength(2);
    expect(seen[1]!.sessionId).toBeUndefined();
    expect(seen[1]!.userPrompt).toContain("CURRENT_GRANT");
    expect(seen[1]!.userPrompt).not.toContain("OLD_GRANT");
    for (const i of seen) expect(i.systemPrompt + i.userPrompt).not.toContain(denied);
    for (const file of ["log.jsonl", "wake-metrics.jsonl"]) {
      expect(fs.readFileSync(path.join(runDir, file), "utf8")).not.toContain(denied);
    }
    expect(diagnostics.join("")).not.toContain(denied);
  });
}

it("a project call pays for the escaped excerpt and LF, never just the reference", async () => {
  const dir = env.project().agents["fe-member"]!.memory.global!;
  write(path.join(dir, "retry.md"), "quartzsync retry <專案> & DATA_347");
  const sources = [{ id: "notes", root: "notes", scope: "global" as const, dir }];
  const ref = contextCandidates({ sources, query: task, delivery: "reference" }).items[0]!;
  const invoke = async (budget: number) => {
    env.editProjectYaml(t => t.replace(/max_optional_bytes: \d+/, "max_optional_bytes: " + budget));
    const diagnostics: string[] = [];
    const result = await callAgent({ home: env.home, dir: env.repo, agent: "fe-member", project: "demo",
      readOnly: true, task, say: line => diagnostics.push(line), invoker: async i => ({ ...ok, text: i.userPrompt }) });
    expect(result.ok).toBe(true);
    expect(result.text).toContain(task);
    expect(result.text + diagnostics.join("")).not.toContain(denied);
    return { text: result.text, diagnostics };
  };
  const full = await invoke(4096);
  expect(full.text).toContain("&lt;專案&gt; &amp; DATA_347");
  const small = await invoke(ref.bytes);
  expect(small.text).not.toContain("DATA_347");
  expect(small.diagnostics.join("")).toContain("excluded: budget");
  const cost = Buffer.byteLength(full.text) - Buffer.byteLength(small.text);
  expect((await invoke(cost - 1)).text).toBe(small.text);
  expect((await invoke(cost)).text).toBe(full.text);
});

it("one read-only call can check conflicting sources and retain evidence without another model", async () => {
  const dir = env.project().agents["fe-member"]!.memory.global!;
  const evidence = ["quartzsync retry on timeout", "quartzsync retry forbidden on timeout"];
  for (const [index, text] of evidence.entries()) write(path.join(dir, index + ".md"), text);
  const invoke = vi.fn(async (i: WakeInput) => {
    expect(i.policy?.allowDirs).toEqual([]);
    const root = /<memory scope="global" dir="([^"]+)"/.exec(i.userPrompt)![1]!;
    expect(i.policy?.readDirs).toContain(root);
    expect(i.userPrompt).toContain("cite both sources");
    const files = [...i.userPrompt.matchAll(/<memory_entry scope="global" file="([^"]+)"/g)].map(m => m[1]!).sort();
    expect(files).toEqual(["0.md", "1.md"]);
    const bodies = files.map(file => fs.readFileSync(path.join(root, file), "utf8"));
    return { ...ok, text: "Unresolved\n" + bodies.join("\n") };
  });
  const result = await callAgent({ home: env.home, dir: env.repo, agent: "fe-member", project: "demo",
    readOnly: true, task, say: () => {}, invoker: invoke });
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(path.join(result.callDir, "result.md"), "utf8")).toContain("Unresolved\n" + evidence.join("\n"));
});

it("keeps allowed hits when another optional root is missing and ignores linked entries and indexes", () => {
  const project = env.project();
  const agent = project.agents.lead!;
  const dir = agent.memory.global!;
  const outside = path.join(env.repo, "memory/secret.md");
  write(path.join(dir, "valid.md"), "quartzsync retry ADMITTED");
  fs.symlinkSync(outside, path.join(dir, "MEMORY.md"));
  fs.symlinkSync(outside, path.join(dir, "linked.md"));
  const batch = authorizedMemory(task, [{ scope: "global", dir }, { scope: "project", dir: path.join(env.root, "absent") }], MEMORY_RETRIEVAL_DEFAULTS);
  expect(batch.entries.map(e => e.rel)).toEqual(["valid.md"]);
  expect(JSON.stringify(batch)).not.toContain(denied);
  expect(buildCallUserPrompt(agent, task)).not.toContain(denied);
});
