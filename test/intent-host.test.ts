import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { taskPolicy } from "../src/solo-runtime-policy.js";
import { parseTaskVersion, readTaskVersion } from "../src/task-version.js";
import { parseTaskIntent } from "../src/intent-contract.js";
import { RUN_A, sandbox, skill, TEAM, type Sandbox } from "./fixtures/lyceum-skill/launch/harness.js";

let box: Sandbox;
beforeEach(() => { box = sandbox(); });
afterEach(() => box.cleanup());

const request = "更新Makefile和Dockerfile，並修改測試/建置。禁止撰寫測試，稍後執行驗證。";
function fixture(revision = 1) {
  const limits = { revision, readOnly: false, deny: ["write-test"] as const };
  const source = { id: "s", version: "v1" };
  const authority = { ...limits, at: 10, sources: [{ ...source, text: request }] };
  const allow = ["./Makefile", "Dockerfile", "./測試/建置"];
  const exclude = ["./test/**"];
  const paths = [...allow, ...exclude].map((value, i) => ({
    id: String(i), value, kind: i === 3 ? "glob" : "literal", sourceId: "s",
  }));
  const unit = { id: "u", role: "dev", phase: "edit", action: "write-product", sourceId: "s",
    pathIds: ["0", "1", "2"], capabilities: [{ name: "implementation", state: "confirmed", at: 9, sourceId: "s" }] };
  const contract = { version: 1, ...limits, sources: [{ ...source, quote: request }], paths,
    units: [unit, { ...unit, id: "v", action: "verify", phase: "check", pathIds: [], capabilities: [] }] };
  const intent = { request, clarifications: [] as string[], assumptions: [], sources: ["s"], allow, exclude,
    criteria: [{ id: "A", expected: "build" }], contract };
  const task = () => `# Build\n## Intent\n${JSON.stringify(intent)}\n## Intent Authority\n${JSON.stringify(authority)}\n## Verification\nBuild\n`;
  return { authority, intent, contract, task, unit };
}
function send(task: string, resume?: string) {
  return box.sh("launch", [...(resume ? ["resume", "--run", resume] : ["run"]),
    "--task-file", box.file("input.md", task), "--poll-ms", "50", "--wait-ms", "4000"]).json;
}

it("sends normalized explicit rules through launch into the TS contract without rewriting citations", () => {
  const f = fixture();
  expect(send(f.task()).ok).toBe(true);
  const text = String(box.runs()[0]!.received);
  const parsed = parseTaskIntent(text, f.authority);
  expect(parsed).toMatchObject({ kind: "root", intent: { request, allow: ["Makefile", "Dockerfile", "測試/建置"],
    exclude: ["test/**"], contract: { deny: ["write-test"], units: [f.unit, { phase: "check", action: "verify", pathIds: [] }] } } });
  expect(text).toContain(JSON.stringify(f.authority));
  expect(text).toContain("## Review policy\ncross_runtime: unknown\nsource: s");
  expect(taskPolicy(text)).toBe("unknown");
});

it.each([
  ["missing intent", (f) => "## Intent Authority\n" + JSON.stringify(f.authority)],
  ["duplicate intent", (f) => f.task() + "## Intent\n{}"],
  ["trailing JSON", (f) => f.task().replace("## Verification", "{}\n## Verification")],
  ["forged previous", (f) => f.task().replace('"at":10', '"previous":{},"at":10')],
  ["missing authority", (f) => f.task().split("## Intent Authority")[0]!],
  ["duplicate heading", (f) => f.task() + "## Intent Authority\n{}"],
  ["duplicate JSON key", (f) => f.task().replace('"at":10', '"at":1,"at":10')],
  ["forged pin", (f) => f.task().replace('"at":10', '"fingerprint":"' + "a".repeat(64) + '","at":10')],
  ["source version", (f) => f.task().replace('"version":"v1"', '"version":"v2"')],
  ["quote", (f) => { f.contract.sources[0]!.quote = "forged"; return f.task(); }],
  ["write-test", (f) => { f.unit.action = "write-test"; return f.task(); }],
  ["excluded id", (f) => { f.unit.pathIds.push("3"); return f.task(); }],
  ["future evidence", (f) => { f.unit.capabilities[0]!.at++; f.authority.at--; return f.task(); }],
  ["read-only parent", (f) => { f.authority.readOnly = true; return f.task(); }],
  ["unknown role", (f) => { f.unit.role = "unknown"; return f.task(); }],
  ["no previous", () => fixture(2).task()],
] as [string, (f: ReturnType<typeof fixture>) => string][])("blocks %s before starting", (_, build) => {
  expect(send(build(fixture())).error?.code).toBe("task_incomplete");
  expect(box.starts()).toEqual([]);
});

it("binds resume to the saved root, rejects downgrade and widening, and passes the narrowing to TS", () => {
  const f = fixture();
  expect(send(f.task()).ok).toBe(true);
  const run = box.runs()[0]!;
  const runId = String(run.run_id);
  const saved = String(run.received);
  const previous = parseTaskIntent(saved, f.authority);
  if (previous.kind !== "root") throw Error(previous.kind);
  const dir = path.join(box.home, "projects/demo/runs", runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "task.md"), saved);
  box.addRun({ ...run, state: "ended", end_reason: "done" });
  const next = fixture(2);
  next.intent.clarifications.push("只修改Makefile");
  expect(send("plain follow-up", runId).error?.code).toBe("task_incomplete");
  next.unit.role = "other";
  expect(send(next.task(), runId).error?.code).toBe("task_incomplete");
  next.unit.role = "dev";
  next.authority.sources[0]!.text += " fabricated extension";
  expect(send(next.task(), runId).error?.code).toBe("task_incomplete");
  next.authority.sources[0]!.text = request;
  next.unit.pathIds = ["0"];
  expect(send(next.task(), runId).data?.followup_delivered).toBe(true);
  const sent = String(box.runs().find(r => r.run_id === runId)!.followup);
  expect(parseTaskIntent(sent, { ...next.authority, previous }).kind).toBe("root");
});

it.each(["narrow", "expand"])("reads saved Host revisions through later plain follow-ups (%s)", change => {
  const dir = path.join(box.home, "history");
  const next = fixture(2);
  next.unit.pathIds = ["0"];
  const first = change === "expand" ? hostGrant("src/a.ts", "test") : fixture().task();
  const second = change === "expand" ? hostGrant("src/a.ts", "test", true) : next.task();
  fs.mkdirSync(path.join(dir, "followups"), { recursive: true });
  fs.writeFileSync(path.join(dir, "task.md"), first);
  fs.writeFileSync(path.join(dir, "followups/1.md"), second);
  fs.writeFileSync(path.join(dir, "followups/2.md"), "追加");
  const revised = readTaskVersion(dir, 1);
  const expected = parseTaskVersion(second.replaceAll('"./', '"'));
  expect(revised.fixed.grants).toEqual(expected.fixed.grants);
  expect(revised.fixed.allow).toEqual(expected.fixed.allow);
  expect(revised.current.document).toBe(second);
  expect(readTaskVersion(dir).fixed).toEqual(revised.fixed);
  expect(readTaskVersion(dir, 0).fixed.version).toBe(1);
  expect(revised.fixed.version).toBe(2);
  if (change === "expand") {
    expect(() => parseTaskVersion(second, parseTaskVersion(first))).toThrow("allow: +src/b.ts");
    fs.writeFileSync(path.join(dir, "followups/1.md"), second.replace(',"decision":"user-scope"', ""));
    expect(() => readTaskVersion(dir)).toThrow();
  }
});

it("does not accept a checkout file or a mailbox as the Host snapshot", () => {
  for (const dir of [box.repo, path.join(box.home, "projects/demo/runs/example/mail")]) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "input.md");
    fs.writeFileSync(file, fixture().task());
    expect(box.sh("launch", ["run", "--task-file", file]).json.error?.code).toBe(dir === box.repo ? "task_incomplete" : "inside_worker");
  }
  expect(box.starts()).toEqual([]);
});

it("keeps a legacy task byte-for-byte without inventing a grant", () => {
  const f = fixture();
  const { contract: _, ...legacy } = f.intent;
  const task = "## Intent\n" + JSON.stringify({ ...legacy, allow: ["Makefile"], exclude: [] });
  expect(send(task).ok).toBe(true);
  expect(box.runs()[0]!.received).toBe(task);
  expect(parseTaskIntent(task, f.authority).kind).toBe("legacy");
});

it.each(["solo", "team"])("rejects copied role names in %s and accepts an explicit Host correction", mode => {
  const values = { "team.lead": "developer", "agents.developer.runtime": "claude-code" };
  box.configure({ values: mode === "solo" ? values : { ...values, "agents.qa.runtime": "codex" } });
  const f = fixture();
  const launch = () => box.sh("launch", ["run", ...(mode === "solo" ? [] : ["--team", "--allow-team"]),
    "--task-file", box.file("private-request.md", f.task())]).json;
  const failure = launch();
  expect(failure.error?.code).toBe("task_incomplete");
  expect(failure.error?.message).toContain("contract.units[0].role");
  expect(failure.error?.candidates).toEqual(mode === "solo" ? [{ agent: "developer" }] : [{ agent: "developer" }, { agent: "qa" }]);
  expect(JSON.stringify(failure.error)).not.toContain(box.dir);
  expect(JSON.stringify(failure.error)).not.toContain(request);
  expect(box.starts()).toEqual([]);
  for (const unit of f.contract.units) unit.role = "developer";
  expect(launch().ok).toBe(true);
  expect(box.starts()).toHaveLength(1);
});

it("keeps the selected Solo member even when another role belongs to the Team", () => {
  box.configure({ values: TEAM });
  const f = fixture();
  f.contract.units[1]!.role = "qa";
  const failure = box.sh("launch", ["run", "--agent", "dev", "--task-file", box.file("solo.md", f.task())]).json;
  expect(failure.error?.message).toContain("contract.units[1].role");
  expect(failure.error?.candidates).toEqual([{ agent: "dev" }]);
  expect(box.starts()).toEqual([]);
});

it("accepts the documented Host pair and keeps the template headings unique", () => {
  box.configure({ values: { "team.lead": "developer", "agents.developer.runtime": "claude-code" } });
  const doc = fs.readFileSync(path.join(skill, "references/intent.md"), "utf8");
  const [authority, intent] = [...doc.matchAll(/```json\n(.*)\n```/g)].map(m => m[1]!);
  const template = fs.readFileSync(path.join(skill, "assets/task-template.md"), "utf8");
  expect(template.match(/^## Intent.*$/gm)).toEqual(["## Intent", "## Intent Authority"]);
  expect(send(`# Login\n## Intent\n${intent}\n## Intent Authority\n${authority}\n`).ok).toBe(true);
  expect(parseTaskIntent(String(box.runs()[0]!.received), JSON.parse(authority!)).kind).toBe("root");
});

it("checks the saved revision chain on recovery without a new task file", () => {
  const runId = RUN_A;
  box.addRun({ run_id: runId, name: "build", state: "interrupted" });
  const dir = path.join(box.home, "projects/demo/runs", runId);
  fs.mkdirSync(path.join(dir, "followups"), { recursive: true });
  fs.writeFileSync(path.join(dir, "task.md"), fixture().task());
  fs.writeFileSync(path.join(dir, "followups/1.md"), fixture(3).task());
  const args = ["resume", "--run", runId, "--confirm-recover", "--poll-ms", "50", "--wait-ms", "4000"];
  expect(box.sh("launch", args).json.error?.code).toBe("task_incomplete");
  expect(box.starts()).toEqual([]);
  fs.writeFileSync(path.join(dir, "followups/1.md"), fixture(2).task());
  expect(box.sh("launch", args).json.ok).toBe(true);
});

it("keeps Team verification with its own role and no write paths", () => {
  box.configure({ values: TEAM });
  const f = fixture();
  const verify = f.contract.units[1]!;
  verify.role = "qa";
  const result = box.sh("launch", ["run", "--team", "--allow-team", "--task-file", box.file("team.md", f.task())]);
  expect(result.json.data?.mode).toBe("team");
  const parsed = parseTaskIntent(String(box.runs()[0]!.received), f.authority);
  expect(parsed).toMatchObject({ kind: "root", intent: { contract: { units: [f.unit, verify] } } });
});

function grantFixture(value: string, excluded: string, expand = false) {
  const f = fixture(expand ? 2 : 1);
  const text = "Change " + value;
  const decision = "User confirmed: also change src/b.ts";
  f.intent.request = f.authority.sources[0]!.text = f.contract.sources[0]!.quote = text;
  f.intent.allow = [value];
  f.intent.exclude = [excluded];
  f.contract.paths = [{ id: "a", sourceId: "s", value, kind: "literal" },
    { id: "x", sourceId: "s", value: excluded, kind: "directory" }];
  f.unit.pathIds = ["a"];
  const targets = [{ unitId: "u", pathId: "a", action: "write-product", sourceId: "s", version: "v1", quote: text }];
  if (expand) {
    const s = { id: "answer", version: "turn-2" };
    f.authority.at++;
    f.intent.clarifications.push(decision);
    f.intent.sources.push(s.id);
    f.intent.allow.push("src/b.ts");
    const answer = { ...s, text: decision, decision: "user-scope" };
    f.authority.sources.push(answer);
    f.contract.sources.push({ ...s, quote: decision });
    f.contract.paths.push({ id: "b", sourceId: s.id, value: "src/b.ts", kind: "literal" });
    f.contract.units.push({ ...f.unit, id: "b", sourceId: s.id, pathIds: ["b"], capabilities: [] });
    targets.push({ unitId: "b", pathId: "b", action: "write-product", sourceId: s.id, version: s.version, quote: decision });
  }
  Object.assign(f.authority, { targets });
  return { ...f, target: targets[0]! };
}

function hostGrant(value: string, excluded: string, expand = false) {
  return grantFixture(value, excluded, expand).task();
}

it.each([["src/latest.ts", "test"], ["src/docs-loader.ts", "docs"]])("launches a disjoint target %s", (value, excluded) => {
  expect(send(hostGrant(value, excluded)).ok).toBe(true);
});

it("resumes with a fresh user scope decision on the saved Run", () => {
  const first = hostGrant("src/a.ts", "test");
  const second = hostGrant("src/a.ts", "test", true);
  box.addRun({ run_id: RUN_A, name: "build", state: "ended", end_reason: "done" });
  const dir = path.join(box.home, "projects/demo/runs", RUN_A);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "task.md"), first);
  expect(send(second.replace(',"decision":"user-scope"', ""), RUN_A).error?.code).toBe("task_incomplete");
  expect(send(second.replaceAll("turn-2", "v1"), RUN_A).error?.code).toBe("task_incomplete");
  expect(send(second, RUN_A).data?.followup_delivered).toBe(true);
});

it("rebuilds the Core session from both pinned Host snapshots and rejects a changed decision", async () => {
  const { makeEnv } = await import("./helpers.js");
  const { openIntent } = await import("../src/intent-session.js");
  const { bindRunProject, saveRunState, newRunState } = await import("../src/run-store.js");
  const env = makeEnv();
  try {
    const project = env.project();
    const dir = path.join(project.paths.runs, RUN_A);
    const p = bindRunProject(project, dir, "run");
    const doc = (expand: boolean) => hostGrant("src/a.ts", "test", expand).replaceAll('"role":"dev"', '"role":"fe-member"');
    const first = doc(false), second = doc(true);
    fs.mkdirSync(path.join(dir, "followups"), { recursive: true });
    fs.writeFileSync(path.join(dir, "task.md"), first);
    expect(openIntent(p, 0, first)?.root.intent.allow).toEqual(["src/a.ts"]);
    expect(() => openIntent(p, 0, undefined, second.replace(',"decision":"user-scope"', ""))).toThrow(/intent/i);
    const resumed = openIntent(p, 0, undefined, second)!;
    expect(resumed.root.intent.allow).toEqual(["src/a.ts", "src/b.ts"]);
    const followup = path.join(dir, "followups/1.md");
    fs.writeFileSync(followup, second);
    saveRunState(dir, newRunState({ run_id: RUN_A, reopened: [{ at: new Date().toISOString() }] }));
    const restored = openIntent(p, 1)!;
    expect(restored.root).toEqual(resumed.root);
    const { buildUserPrompt } = await import("../src/prompt.js");
    for (const intentRoot of [resumed.root, restored.root]) {
      for (const agent of Object.values(p.agents)) {
        const prompt = buildUserPrompt(p, agent, [], 0, true, { text: first }, { intentRoot, maxOptionalBytes: 0 });
        expect(prompt).toContain("Revision: 2");
        const line = prompt.split("\n").find(s => s.startsWith("Sources: "));
        expect(line).toBeDefined();
        expect(JSON.parse(line!.slice(9))).toEqual(intentRoot.intent.contract.sources);
        expect(prompt).toContain("User confirmed: also change src/b.ts");
        expect(prompt).toContain('Allowed paths: ["src/a.ts","src/b.ts"]');
      }
    }
    fs.writeFileSync(followup, second.replaceAll("src/b.ts", "src/c.ts"));
    expect(() => openIntent(p, 1)).toThrow(/intent/i);
  } finally {
    env.cleanup();
  }
});

it("#575 requires an issue snapshot for a URL-only request and preserves confirmed pairs", () => {
  const f = fixture();
  f.intent.request = "https://github.com/example/demo/issues/557";
  expect(send(f.task()).error?.code).toBe("task_incomplete");
  const question = "補文件與註解？\n可以";
  f.intent.clarifications.push("可以");
  for (const [id, version, text] of [
    ["confirmation", "turn-2", question],
    ["issue557", "2026-01-02T00:00:00Z", "實作與獨審 1800 秒，其他 600 秒"],
    ["user", "turn-1", f.intent.request],
  ] as const) {
    f.authority.sources.unshift({ id, version, text });
    f.contract.sources.unshift({ id, version, quote: text });
    f.intent.sources.unshift(id);
  }
  expect(send(f.task()).ok).toBe(true);
  expect(box.runs()[0]!.received).toContain(JSON.stringify(f.authority));
});

it("validates the Host policy source and preserves original authority", () => {
  const f = fixture();
  const launch = (source: string) => box.sh("launch", ["run", "--task-file", box.file("input.md", f.task()),
    "--review-policy", "required", "--policy-source", source, "--poll-ms", "50", "--wait-ms", "4000"]).json;
  expect(launch("unknown-source").error?.code).toBe("task_incomplete");
  expect(box.starts()).toEqual([]);
  expect(launch("s").ok).toBe(true);
  const sent = String(box.runs()[0]!.received);
  expect(taskPolicy(sent)).toBe("required");
  expect(parseTaskIntent(sent, f.authority).kind).toBe("root");
});

it.each([
  ["path absent", f => { f.target.quote = "Change"; }, /path a.*quote/],
  ["role", f => { f.unit.role = "other"; }, /unit u.*role.*match/],
  ["action", f => { f.unit.action = "write-test"; }, /unit u.*action.*denied/],
  ["target action", f => { f.target.action = "read"; }, /unit u.*path a.*action/],
  ["source version", f => { f.contract.sources[0]!.version = "wrong"; }, /path a.*version/],
  ["target version", f => { f.target.version = "wrong"; }, /path a.*version/],
  ["missing pathIds", f => { Reflect.deleteProperty(f.unit, "pathIds"); }, /unit u.*missing.*pathIds/],
  ["missing target pathId", f => { Reflect.deleteProperty(f.target, "pathId"); }, /unit u.*missing.*pathId/],
  ["missing field", f => { Reflect.deleteProperty(f.unit, "phase"); }, /unit u.*missing.*phase/],
  ["extra field", f => { Object.assign(f.contract.paths[0]!, { "/Users/private": 1 }); }, /path a.*unexpected/],
] as [string, (f: ReturnType<typeof grantFixture>) => void, RegExp][])("explains the rejected Intent rule for %s", (_, change, rule) => {
  const f = grantFixture("src/a.ts", "test");
  change(f);
  const { error } = send(f.task());
  expect(error?.code).toBe("task_incomplete");
  expect(error?.message).toMatch(rule);
  expect(JSON.stringify(error)).not.toMatch(/Change src|src\/a\.ts|Users|wrong/);
  expect(box.starts()).toEqual([]);
});

it("uses an indexed Intent location for private IDs and hides unknown keys and parser excerpts", () => {
  const f = fixture();
  f.unit.id = "/Users/private/key";
  Object.assign(f.unit, { ["ghp_" + "x".repeat(36)]: true });
  // Exercise the decoded object, beyond the raw task's credential and home path checks.
  const task = f.task().replace("/Users", "\\u002fUsers").replace("ghp_", "\\u0067hp_");
  const { error } = send(task);
  expect(error?.message).toMatch(/units\[0\].*unexpected/);
  for (const failure of [error, send(task.replace('"request":', '"request":privateData')).error]) {
    expect(failure?.code).toBe("task_incomplete");
    expect(JSON.stringify(failure)).not.toContain(request);
    expect(JSON.stringify(failure)).not.toMatch(/private|ghp_|Users/);
  }
  expect(box.starts()).toEqual([]);
});
