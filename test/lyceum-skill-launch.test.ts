import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUN_A, RUN_B, sandbox, skill, TEAM, until, type Sandbox } from "./fixtures/lyceum-skill/launch/harness.js";

let box: Sandbox;
beforeEach(() => {
  box = sandbox();
});
afterEach(() => box.cleanup());

const FAST = ["--wait-ms", "8000", "--poll-ms", "50"];
const SHORT = ["--wait-ms", "700", "--poll-ms", "50"];
const DETACH = { extraHelp: { run: ["--detach", "--json"], resume: ["--detach", "--json"] } };
const NASTY = `# Fix "login" & \`logout\`\n\n## Goal\n多行 需求 with  spaces, 'single' "double" $HOME $(touch /tmp/pwned) \`id\` ; rm -rf / | cat > x \\ end\n\n## Scope\nsrc/a b.ts\n\n## Acceptance criteria\n- \`npm test\`\n\n## Constraints\nDo not push.\n\n## Verification\n\`\`\`\nnpm test -- "a b"\n\`\`\`\n`;
const run = (args: string[], opts = {}) => box.sh("launch", ["run", ...FAST, ...args], opts);
const resume = (args: string[], opts = {}) => box.sh("launch", ["resume", ...FAST, ...args], opts);
const task = (text = "# Fix login\n") => box.file("task.md", text);

describe("launch.mjs run on the 0.84.0 option surface", () => {
  it("passes the task byte for byte as a file and binds the run by its unique name (B-AC1, AB-L2)", () => {
    const r = run(["--task-file", task(NASTY)]);
    expect(r.json.ok, r.stdout).toBe(true);
    const started = box.runs()[0]!;
    expect(started.received).toBe(NASTY);
    expect(r.json).toMatchObject({ op: "launch.run", home: box.home, project: "demo", run_id: started.run_id, name: started.name });
    expect(r.json.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(r.json.name!.length).toBeLessThanOrEqual(30);
    expect(r.json.data).toMatchObject({ accepted: true, receipt: "lookup", mode: "solo", agent: "dev" });
    expect(r.json.data.commands.status).toContain(started.run_id);
    const [call] = box.starts();
    expect(call).not.toContain("--detach");
    expect(call).not.toContain("--json");
    expect(call!.slice(call!.indexOf("--agent"), call!.indexOf("--agent") + 2)).toEqual(["--agent", "dev"]);
  });

  it("keeps launch files private and tells where the log is and how to cancel (B-AC4)", () => {
    const { data, name } = run(["--task-file", task()]).json;
    const dir = path.join(box.state, "launches", name!);
    expect(data.log).toBe(path.join(dir, "output.log"));
    expect(data.commands.cancel).toEqual(["kill", "-TERM", String(data.pid)]);
    const mode = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);
    expect(mode(dir)).toBe("700");
    for (const f of fs.readdirSync(dir)) expect([f, mode(path.join(dir, f))]).toEqual([f, "600"]);
  });

  it("names a task without Latin letters, and a long one, within the CLI's rule", () => {
    for (const title of ["# 修復登入問題", `# ${"very-long-title ".repeat(9)}`]) expect(run(["--task-file", task(`${title}\n`)]).json.name).toMatch(/^(?=.{1,30}$)[a-z0-9]+(-[a-z0-9]+)*$/);
  });

  it("binds two simultaneous tasks to their own runs (B-AC2)", async () => {
    box.configure({ run: { hold: 1500 } });
    const files = ["one", "two"].map((n) => box.file(`${n}.md`, `# Task ${n}\n`));
    const both = await Promise.all(files.map((f) => box.shAsync("launch", ["run", ...FAST, "--task-file", f])));
    const byId = new Map(box.runs().map((r) => [r.run_id, r.received]));
    expect(byId.size).toBe(2);
    expect(both.map((r) => byId.get(r.json.run_id))).toEqual(["# Task one\n", "# Task two\n"]);
  });

  it("the run goes on after the launcher has exited (B-AC2)", async () => {
    box.configure({ run: { hold: 1500 } });
    const r = run(["--task-file", task()]);
    expect(r.json.data.state).toBe("running");
    await until(() => box.runs()[0]!.state === "ended");
    expect(box.runs()[0]!.outcome).toBe("completed");
  });

  it("uses the core receipt when run --help lists --detach (AB-L2)", () => {
    box.configure(DETACH);
    const r = run(["--task-file", task()]);
    expect(r.json.data).toMatchObject({ receipt: "core", mode: "solo", agent: "dev", state: "running", pid: 4242, log: path.join(box.db, "core.log") });
    expect(box.starts()[0]).toEqual(expect.arrayContaining(["--detach", "--json"]));
  });

  it("routes new Run approval refusals to a comparison without retrying", () => {
    box.configure({ run: { fail: "Local approval required. Previous: npm test New: npm run type-check" } });
    const result = run(["--task-file", task()]);
    expect(result.json.error?.message).toContain("Previous: npm test New: npm run type-check");
    expect(result.json.error?.next).toContainEqual(expect.stringMatching(/setup detect.*hooks.*npmrc.*explicit approval/));
    expect(box.runs()).toHaveLength(0);
  });

  it("maps failed core receipts, and does not trust an accepted one that status cannot find", () => {
    const receipt = (o: object) => box.configure({ ...DETACH, run: { receipt: { schema_version: 1, home: box.home, project: "demo", run_id: null, name: null, ...o } } });
    receipt({ ok: false, status: "lock_conflict", error: { code: "x", message: "busy" }, next: ["wait"] });
    expect(run(["--task-file", task("# a\n")]).json.error).toMatchObject({ code: "lock_conflict", message: "busy" });
    receipt({ ok: false, status: "failed", error: { code: "something_new", message: "bad" } });
    expect(run(["--task-file", task("# b\n")]).json.error).toMatchObject({ code: "launch_failed", message: "bad" });
    receipt({ ok: false, status: "cancelled", error: { code: "x", message: "stopped" } });
    expect(run(["--task-file", task("# c\n")]).json.error!.code).toBe("cancelled");
    receipt({ ok: true, status: "accepted", project: "other", run_id: RUN_B, name: "other" });
    const r = run(["--task-file", task("# d\n")]);
    // The fake did register the run under our name, so the lookup binds the right one.
    expect(r.json.run_id).toBe(box.runs().at(-1)!.run_id);
    expect(r.json.data.receipt).toBe("lookup");
  });

  it("stops with unsupported_cli instead of passing an option the CLI does not list", () => {
    box.configure({ values: TEAM, extraHelp: {} });
    const old = box.file("old.mjs", `import fs from "node:fs";\nconst a = process.argv.slice(2);\nif (a.includes("run") && a.includes("--help")) console.log("Options:\\n  --task-file <path>  x");\nelse await import(${JSON.stringify(JSON.parse(box.env.LYCEUM_CLI_JSON!)[1])});\n`);
    const r = run(["--task-file", task(), "--agent", "dev"], { env: { LYCEUM_CLI_JSON: JSON.stringify([process.execPath, old]) } });
    expect(r.json.error!.code).toBe("unsupported_cli");
    expect(box.starts()).toEqual([]);
  });
});

describe("no receipt, no duplicate (B-AC4, AB-L3)", () => {
  it("returns launch_unknown with name and log; the same task is not sent again; reconcile only looks", async () => {
    box.configure({ run: { vanish: 3000 } });
    const file = task();
    const first = box.sh("launch", ["run", ...SHORT, "--task-file", file]);
    expect(first.code).toBe(1);
    expect(first.json.error!.code).toBe("launch_unknown");
    const name = first.json.name!;
    expect(first.json.error!.message).toContain(path.join(box.state, "launches", name, "output.log"));
    expect(first.json.error!.next.join("\n")).toContain(`reconcile --name ${name}`);

    const second = box.sh("launch", ["run", ...SHORT, "--task-file", file]);
    expect([second.json.error!.code, second.json.name]).toEqual(["launch_unknown", name]);
    expect(box.starts()).toHaveLength(1);

    expect(box.sh("launch", ["reconcile", "--name", name]).json.error!.code).toBe("launch_unknown");
    box.addRun({ run_id: RUN_A, name, state: "running" });
    const found = box.sh("launch", ["reconcile", "--name", name], { cwd: box.dir }); // the launch record knows the project
    expect(found.json).toMatchObject({ ok: true, op: "launch.reconcile", project: "demo", run_id: RUN_A, name, data: { state: "running" } });
    const third = run(["--task-file", file]);
    expect([third.json.error!.code, third.json.run_id]).toEqual(["run_active", RUN_A]);
    expect(box.starts()).toHaveLength(1);
  });

  it("a finished launch of the same text is reported, and only --new-run starts another", () => {
    const file = task();
    const first = run(["--task-file", file]);
    const again = () => run(["--task-file", file]).json;
    box.addRun({ ...box.runs()[0], state: "ended", end_reason: "done" });
    expect(again()).toMatchObject({ ok: false, run_id: first.json.run_id, error: { code: "already_launched" } });
    expect(run(["--task-file", file, "--new-run"]).json.ok).toBe(true);
    expect(box.starts()).toHaveLength(2);
  });

  it("two simultaneous launches of the same text start one run", async () => {
    box.configure({ run: { hold: 1500 } });
    const file = task();
    const both = await Promise.all([0, 1].map(() => box.shAsync("launch", ["run", ...FAST, "--task-file", file])));
    expect(both.filter((r) => r.json.ok)).toHaveLength(1);
    expect(box.runs()).toHaveLength(1);
  });

  it("a CLI that refuses is launch_failed with its message, and the task may be sent again once fixed", () => {
    box.configure({ run: { fail: "Configuration is invalid; fix the errors above" } });
    const file = task();
    const r = run(["--task-file", file]);
    expect(r.json.error).toMatchObject({ code: "launch_failed" });
    expect(r.json.error!.message).toContain("Configuration is invalid");
    box.configure({ run: { fail: "Run x (pid 1) is working directly in /r, and this run would too (y), so only one can be active." } });
    expect(run(["--task-file", file]).json.error!.code).toBe("lock_conflict");
    box.configure({ run: {} });
    expect(run(["--task-file", file]).json.ok).toBe(true);
  });

  it("does not call a launch failed when status itself cannot be read", () => {
    box.configure({ run: { fail: "boom" }, statusFails: true });
    expect(box.sh("launch", ["run", ...SHORT, "--task-file", task()]).json.error!.code).toBe("launch_unknown");
  });
});

describe("Team consent (A-AC3, AB-L4)", () => {
  beforeEach(() => box.configure({ values: TEAM }));
  it("does not start a Team without consent; --agent picks one member; --allow-team starts the Team", () => {
    const r = run(["--task-file", task()]);
    expect(r.json.error).toMatchObject({ code: "team_consent_required" });
    expect(r.json.error!.candidates.map((c) => c.agent)).toEqual(["lead", "dev", "qa"]);
    expect(run(["--task-file", task(), "--agent", "nobody"]).json.error!.code).toBe("agent_not_found");
    expect(box.starts()).toEqual([]);
    expect(run(["--task-file", task("# x\n"), "--agent", "dev"]).json.data).toMatchObject({ mode: "solo", agent: "dev" });
    expect(run(["--task-file", task("# y\n"), "--allow-team"]).json.data).toMatchObject({ mode: "team", agent: "lead" });
    expect(box.starts()[0]).toEqual(expect.arrayContaining(["--agent", "dev"]));
    expect(box.starts()[1]).toContain("--team");
  });

  it("a runtime only other members need does not stop a Solo run, but stops the Team", () => {
    box.configure({ doctor: { ok: false, runtimes: [{ runtime: "claude-code" }, { runtime: "codex" }], checks: [{ level: "error", subject: "codex", message: "codex not found on PATH (needed by dev)." }] } });
    expect(run(["--task-file", task(), "--allow-team"]).json.error!.code).toBe("runtime_missing");
    expect(run(["--task-file", task(), "--agent", "dev"]).json.error!.code).toBe("runtime_missing");
    expect(run(["--task-file", task(), "--agent", "qa"]).json.ok).toBe(true);
  });

  it("--team with a Solo default still needs consent", () => {
    box.configure({ values: { ...TEAM, "solo.default_agent": "dev" } });
    expect(run(["--task-file", task(), "--team"]).json.error!.code).toBe("team_consent_required");
    expect(run(["--task-file", task()]).json.data).toMatchObject({ mode: "solo", agent: "dev" });
  });
});

describe("task files and sources (B-AC1, B-AC5)", () => {
  it("refuses a template that was not filled in, a secret and an unreadable file", () => {
    const template = fs.readFileSync(path.join(skill, "assets", "task-template.md"), "utf8");
    for (const h of ["Goal", "Scope", "Acceptance criteria", "Constraints", "Verification", "Sources"]) expect(template).toContain(`## ${h}`);
    expect(run(["--task-file", task(template)]).json.error!.code).toBe("task_incomplete");
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const r = run(["--task-file", task(`# x\ntoken ${secret}\n`)]);
    expect(r.json.error!.code).toBe("secret_in_task");
    expect(r.stdout + r.stderr).not.toContain(secret);
    expect(run(["--task-file", path.join(box.dir, "none.md")]).json.error!.code).toBe("source_unreadable");
    expect(run(["--task-file", task("  \n")]).json.error!.code).toBe("source_unreadable");
    expect(run([]).code).toBe(2);
    expect(box.starts()).toEqual([]);
  });

  it("refuses private paths before dispatch and warns about missing sections", () => {
    expect(run(["--task-file", task("# x\nsee /Users/someone/secret.txt\n")]).json.error?.code).toBe("task_incomplete");
    expect(box.starts()).toEqual([]);
    const w = run(["--task-file", task()]).json.data.warnings.join("\n");
    expect(w).toMatch(/Acceptance criteria/);
    expect(w).toMatch(/Verification/);
  });

  const gh = (script: string) => {
    const bin = path.join(box.dir, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$@" > "${box.dir}/gh.args"\n${script}\n`, { mode: 0o755 });
    return { env: { PATH: `${bin}:${process.env.PATH}` } };
  };
  const URL = "https://github.com/acme/app/issues/12";

  it("reads a GitHub issue through gh and says when it states no acceptance criteria", () => {
    const issue = { number: 12, title: "Login fails", body: "It fails.", url: URL, state: "OPEN", comments: [{ body: "me too", author: { login: "x" } }] };
    const r = box.sh("launch", ["source", "--issue", URL], gh(`cat <<'J'\n${JSON.stringify(issue)}\nJ`));
    expect(r.json.data).toMatchObject({ url: URL, title: "Login fails", body: "It fails.", comments: ["me too"], states_acceptance: false });
    expect(fs.readFileSync(path.join(box.dir, "gh.args"), "utf8")).toContain(`issue view ${URL} --json`);
    expect(box.calls()).toEqual([]);
  });

  it("without access it is source_unreadable with gh's reason; anything but an issue link is a usage error", () => {
    const r = box.sh("launch", ["source", "--issue", URL], gh('echo "GraphQL: Could not resolve to a Repository" >&2; exit 1'));
    expect(r.json.error).toMatchObject({ code: "source_unreadable" });
    expect(r.json.error!.message).toContain("Could not resolve");
    expect(box.sh("launch", ["source", "--issue", URL], { env: { PATH: "/nonexistent" } }).json.error!.code).toBe("source_unreadable");
    for (const bad of ["--web", "https://github.com/acme/app/pull/12", "file:///etc/passwd"]) expect(box.sh("launch", ["source", `--issue=${bad}`]).code).toBe(2);
  });
});

describe("launch.mjs resume (B-AC3, AB-L5)", () => {
  const follow = (text = "# Also handle logout\n") => box.file("follow.md", text);

  it.each(["auth", "rate_limit", "busy"])("requires authorization and resumes only the existing %s-blocked review", review_failure => {
    box.configure({ ...DETACH, resume: { hold: 500 } });
    const row = { run_id: RUN_A, name: "login-1", state: "ended", end_reason: "done", outcome: "completed", solo_agent: "lead", review: "skipped", review_retryable: true, review_failure } as const;
    box.addRun(row);
    expect(resume(["--run", RUN_A]).json.error?.code).toBe("needs_resume_confirmation");
    expect(box.starts()).toHaveLength(0);
    const r = resume(["--run", RUN_A, "--confirm-recover"]);
    expect(r.json, r.stdout).toMatchObject({ ok: true, run_id: RUN_A, data: { followup_delivered: false } });
    expect(box.starts()).toHaveLength(1);
    expect(box.runs()).toHaveLength(1);
  });

  it("reopens a finished run under the same id with the follow-up, with and without the core receipt", async () => {
    for (const config of [{}, DETACH]) {
      box.configure({ extraHelp: {}, resume: { hold: 500 }, ...config });
      box.addRun({ run_id: RUN_A, name: "login-1", state: "ended", end_reason: "done", outcome: "completed", ended_at: "2026-12-01T01:00:00Z" });
      const r = resume(["--run", "login-1", "--task-file", follow(NASTY + JSON.stringify(config))]);
      expect(r.json, r.stdout).toMatchObject({ ok: true, op: "launch.resume", run_id: RUN_A, name: "login-1", data: { followup_delivered: true } });
      expect(box.runs()).toHaveLength(1);
      expect(box.runs()[0]!.followup).toBe(NASTY + JSON.stringify(config));
      expect(box.starts().at(-1)!.slice(2, 4)).toEqual(["resume", RUN_A]);
      if (config !== DETACH) await until(() => box.runs()[0]?.state === "ended");
    }
  });

  it("does not reopen with the same follow-up twice", () => {
    box.addRun({ run_id: RUN_A, name: "login-1", state: "ended", end_reason: "done", ended_at: "2026-12-01T01:00:00Z" });
    const args = ["--run", RUN_A, "--task-file", follow()];
    expect(resume(args).json.ok).toBe(true);
    box.addRun({ ...box.runs()[0], state: "ended", end_reason: "done", ended_at: "2026-12-01T02:00:00Z" });
    expect(resume(args).json.error!.code).toBe("already_launched");
    expect(box.starts()).toHaveLength(1);
  });

  it("requires Team permission on a Team follow-up", () => {
    box.configure({ values: TEAM });
    box.addRun({ run_id: RUN_A, name: "a", solo_agent: undefined, state: "ended", end_reason: "done" });
    const args = ["--run", RUN_A, "--task-file", follow()];
    expect(resume(args).json.error?.code).toBe("team_consent_required");
    expect(box.starts()).toEqual([]);
    expect(resume([...args, "--allow-team"]).json.ok).toBe(true);
  });

  it("a running or waiting run is only reported", () => {
    box.addRun({ run_id: RUN_A, name: "a", state: "running" });
    box.addRun({ run_id: RUN_B, name: "b", state: "waiting", end_reason: "waiting", ask: { path: "/x/ask-reply.md", total: 2, unanswered: 1 } });
    expect(resume(["--run", "a", "--task-file", follow()]).json).toMatchObject({ run_id: RUN_A, error: { code: "run_active" } });
    const w = resume(["--run", "b", "--task-file", follow()]).json;
    expect(w.error!.code).toBe("waiting_answer");
    expect(w.error!.message).toContain("/x/ask-reply.md");
    expect(box.starts()).toEqual([]);
  });

  it("keeps unfinished recovery pending when a previous recovery finishes between confirmations", async () => {
    const cases = [
      { run_id: RUN_A, name: "a", state: "interrupted" },
      { run_id: RUN_B, name: "b", state: "ended", end_reason: "agent_failed", ended_at: "2026-12-01T01:00:00Z" },
    ];
    for (const [index, run] of cases.entries()) {
      box.configure({ resume: { waitForRelease: index === 0 } });
      box.addRun(run);
      const args = ["--run", run.run_id, "--task-file", follow()];
      expect(resume(args).json.error!.code).toBe("needs_resume_confirmation");
      expect(box.starts()).toHaveLength(index);
      if (index === 1) {
        fs.writeFileSync(path.join(box.db, "release"), "");
        await until(() => box.runs().some(r => r.run_id === RUN_A && r.end_reason === "done"));
      }
      expect(box.runs().find(r => r.run_id === run.run_id)).toMatchObject(run);
      const r = resume([...args, "--confirm-recover"]).json;
      expect(box.starts()).toHaveLength(index + 1);
      expect(box.starts().at(-1)).toEqual(["--home", box.home, "resume", run.run_id, "-p", "demo"]);
      expect(r).toMatchObject({ ok: true, run_id: run.run_id, data: { followup_delivered: false } });
      expect(r.data.next.join(" ")).toMatch(/follow-up/);
      expect(box.starts().at(-1)).not.toContain("--task-file");
    }
  });

  it("a refused resume leaves the run as it was and is launch_failed", () => {
    box.configure({ resume: { fail: "Run a used 5/5 rounds." } });
    box.addRun({ run_id: RUN_A, name: "a", state: "ended", end_reason: "done", ended_at: "2026-12-01T01:00:00Z" });
    const r = resume(["--run", "a", "--task-file", follow()]);
    expect(r.json).toMatchObject({ run_id: RUN_A, error: { code: "launch_failed" } });
    expect(r.json.error!.message).toContain("5/5 rounds");
  });

  it("never binds a blank run selector even with only one candidate", () => {
    box.addRun({ run_id: RUN_A, name: "a", state: "ended", end_reason: "done" });
    expect(box.sh("launch", ["match", "--run", ""]).json.error?.code).toBe("usage");
    expect(box.starts()).toEqual([]);
  });

  it("an unknown run is run_not_found, a prefix of several is ambiguous_run", () => {
    box.addRun({ run_id: RUN_A, name: "login-1", state: "ended", end_reason: "done" });
    box.addRun({ run_id: RUN_B, name: "login-2", state: "ended", end_reason: "done" });
    expect(resume(["--run", "zzz", "--task-file", follow()]).json.error!.code).toBe("run_not_found");
    const r = resume(["--run", "login", "--task-file", follow()]).json;
    expect(r.error!.code).toBe("ambiguous_run");
    expect(r.error!.candidates.map((c) => c.run_id).sort()).toEqual([RUN_A, RUN_B]);
    expect(box.starts()).toEqual([]);
  });
});

it.each(["--task-file", "--query-file"])("refuses ambiguous %s before reading or dispatch", flag => {
  fs.mkdirSync(box.repo + "/deep");
  fs.symlinkSync(box.repo + "/deep", box.dir + "/alias");
  fs.writeFileSync(box.dir + "/input", "wrong", {mode:0o600});
  fs.writeFileSync(box.repo + "/input", "right", {mode:0o600});
  const args = [flag, box.dir + "/alias/../input"];
  const r = flag === "--task-file" ? run(args) : box.sh("launch", ["match", ...args]);
  expect(box.starts()).toEqual([]);
  expect(box.calls()).toEqual([]);
  expect(r.json.error?.code).toBe("usage");
  expect(fs.existsSync(box.state)).toBe(false);
});

describe("launch.mjs match (B-AC3, AB-L5)", () => {
  const match = (...args: string[]) => box.sh("launch", ["match", ...args]);
  beforeEach(() => {
    box.addRun({ run_id: RUN_A, name: "login-1", state: "ended", end_reason: "done", task_summary: "修復登入問題 login redirect" });
    box.addRun({ run_id: RUN_B, name: "export-1", state: "running", task_summary: "Add CSV export" });
  });
  it("finds nothing, one or several, and never picks among several", () => {
    expect(match("--query", "升級資料庫 postgres").json).toMatchObject({ ok: true, run_id: null, data: { match: "none", candidates: [] } });
    expect(match("--query", "登入問題還有一個 redirect").json).toMatchObject({ ok: true, run_id: RUN_A, data: { match: "likely", candidates: [{ run_id: RUN_A }] } });
    expect(match("--run", RUN_B).json).toMatchObject({ run_id: RUN_B, data: { match: "exact" } });
    box.addRun({ run_id: RUN_A.replace("1201", "1203"), name: "login-2", state: "interrupted", task_summary: "修復登入問題 on mobile" });
    const r = match("--query", "登入問題");
    expect([r.code, r.json.run_id, r.json.error!.code]).toEqual([1, null, "ambiguous_run"]);
    expect(r.json.error!.candidates).toHaveLength(2);
    expect(box.starts()).toEqual([]);
  });
});

describe("dispatch evidence", () => {
  const original = { run_id: RUN_A, name: "a", state: "ended", end_reason: "done" };
  for (const core of [false, true]) {
    const generation = core ? "Core" : "Preview";
    it(`${generation} keeps the original unknown submission after OTHER finishes`, async () => {
      box.configure({ ...(core ? DETACH : {}), resume: { vanish: 800 } });
      box.addRun(original);
      const args = ["--run", RUN_A, "--task-file", task("hello")];
      const pending = box.shAsync("launch", ["resume", ...SHORT, ...args]);
      await until(() => box.starts().length > 0);
      box.addRun({ ...original, state: "running", followup: "OTHER" });
      const first = (await pending).json;
      expect(first.error?.code).toBe("launch_unknown");
      const log = first.error!.message.split("Log: ")[1]!;
      expect(fs.existsSync(log)).toBe(true);
      box.addRun({ ...original, rounds: 2, followup: "OTHER" });
      box.sh("launch", ["reconcile", "--name", "a"]);
      box.configure({ resume: {} });
      for (const extra of [[], ["--new-run"]]) {
        const retry = resume([...args, ...extra]).json;
        expect.soft(retry.error?.code).toBe("launch_unknown");
        expect.soft(retry.error?.message).toContain(log);
        expect.soft(retry.error?.next.join(" ")).toContain("reconcile --name a");
      }
      expect(box.starts()).toHaveLength(1);
      expect(box.runs()[0]?.followup).toBe("OTHER");
    });

    for (const op of ["run", "resume"]) {
      it(`${generation} ${op} can retry after invalid timing`, () => {
        if (core) box.configure(DETACH);
        if (op === "resume") box.addRun(original);
        const args = [op, ...(op === "resume" ? ["--run", RUN_A] : []), "--task-file", task("hello")];
        for (const flag of ["--wait-ms", "--poll-ms"]) {
          expect.soft(box.sh("launch", [...args, flag, "0"]).json.error?.code).toBe("usage");
        }
        expect(box.starts()).toHaveLength(0);
        expect(box.sh("launch", [...args, ...FAST]).json.ok).toBe(true);
        expect(box.starts()).toHaveLength(1);
        expect(box.runs()[0]?.[op === "run" ? "received" : "followup"]).toBe("hello");
      });
    }
  }

  it("releases the reservation when the launch directory cannot be created", () => {
    const blocked = path.join(box.state, "launches");
    fs.mkdirSync(box.state, { recursive: true });
    fs.writeFileSync(blocked, "fixture");
    const args = ["--task-file", task("hello")];
    expect(run(args).json.ok).toBe(false);
    expect(box.starts()).toHaveLength(0);
    fs.unlinkSync(blocked);
    expect(run(args).json.ok).toBe(true);
    expect(box.starts()).toHaveLength(1);
  });

  /** The next Core resume of run a is refused with this receipt; the fake then saves nothing. */
  const refuseResume = (status: string, code: string, over: Record<string, unknown> = {}) => {
    box.addRun(original);
    box.configure({ ...DETACH, resume: { receipt: {
      schema_version: 1, ok: false, status, home: box.home, project: "demo", run_id: RUN_A, name: "a",
      error: { code, message: "refused by Core" }, next: ["look at the run"], ...over,
    } } });
  };

  for (const code of ["lock_conflict", "run_active"]) {
    for (const extra of [[], ["--new-run"]]) {
      it(`lock conflict, release, resend the same file (${[code, ...extra].join(" ")})`, () => {
        refuseResume("lock_conflict", code);
        const args = ["--run", RUN_A, "--task-file", task("hello")];
        const first = resume(args).json;
        expect(first).toMatchObject({ ok: false, run_id: RUN_A, error: { code: "lock_conflict", message: "refused by Core" } });
        expect(first.error!.next).toContain("look at the run");
        expect.soft(first.error!.next.join("\n")).toMatch(/send the same file again/);
        expect(box.runs()[0]?.followup).toBeUndefined();
        box.configure({ resume: {} });
        expect(resume([...args, ...extra]).json).toMatchObject({ ok: true, run_id: RUN_A, data: { receipt: "core", followup_delivered: true } });
        expect(box.runs()).toMatchObject([{ run_id: RUN_A, followup: "hello" }]);
        box.addRun({ ...original, rounds: 2, followup: "hello" });
        expect(resume(args).json.error?.code).toBe("already_launched");
        expect(box.starts().map((c) => c[3])).toEqual([RUN_A, RUN_A]); // the refused start and the one delivery
      });
    }
  }

  it.each<[string, string, string, Record<string, unknown>]>([
    ["lock_conflict for another home", "lock_conflict", "lock_conflict", { home: "/other" }],
    ["lock_conflict for another project", "lock_conflict", "lock_conflict", { project: "other" }],
    ["lock_conflict for another name", "lock_conflict", "lock_conflict", { name: "b" }],
    ["lock_conflict for another run ID", "lock_conflict", "lock_conflict", { run_id: RUN_B }],
    ["lock_conflict without a run ID", "lock_conflict", "lock_conflict", { run_id: null }],
    ["start_failed", "failed", "start_failed", {}],
    ["unknown", "unknown", "launch_unknown", {}],
    ["died_after_start", "failed", "died_after_start", {}],
  ])("keeps the claim after %s", (_, status, code, over) => {
    refuseResume(status, code, over);
    const args = ["--run", RUN_A, "--task-file", task("hello")];
    expect(resume(args).json.error?.code).toBe(status === "failed" ? "launch_failed" : "launch_unknown");
    box.configure({ resume: {} });
    for (const extra of [[], ["--new-run"]]) expect.soft(resume([...args, ...extra]).json.error?.code).toBe("launch_unknown");
    expect(box.starts()).toHaveLength(1);
    expect(box.runs()[0]?.followup).toBeUndefined();
  });

  it("Preview leaves the run unchanged when the follow-up write fails", () => {
    box.addRun(original);
    const target = path.join(box.home, "projects", "demo", "runs", RUN_A, "followups", "1.md");
    fs.mkdirSync(target, { recursive: true }); // Fail the actual write without a simulated crash.
    const first = resume(["--run", RUN_A, "--task-file", task("hello")]).json;
    expect(first.error?.code).toBe("launch_failed");
    expect(box.runs()).toEqual([expect.objectContaining(original)]);
  });

  it("Preview keeps the claim when the CLI fails after it saved the follow-up", () => {
    box.addRun(original);
    box.configure({ resume: { crash: "after" } });
    const args = ["--run", RUN_A, "--task-file", task("hello")];
    const first = resume(args).json;
    expect(fs.readFileSync(path.join(box.home, "projects", "demo", "runs", RUN_A, "followups", "1.md"), "utf8")).toBe("hello\n");
    expect(box.runs()).toEqual([expect.objectContaining(original)]);
    expect.soft(first).toMatchObject({ ok: false, run_id: RUN_A, error: { code: "launch_unknown" } });
    expect.soft(first.error!.message).toContain("exit code 1");
    box.configure({ resume: {} });
    for (const extra of [[], ["--new-run"]]) expect.soft(resume([...args, ...extra]).json.error?.code).toBe("launch_unknown");
    expect(box.starts()).toHaveLength(1);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["a lock conflict", { fail: "Run x (pid 1) needs the project to itself; wait for it to finish, then try again." }, "lock_conflict"],
    ["a plain failure", { fail: "Configuration is invalid" }, "launch_failed"],
    ["a failure between the reopening line and the save", { crash: "before" }, "launch_failed"],
  ])("Preview gives the claim back after %s, and the resend arrives once", async (_, mode, code) => {
    for (const extra of [[], ["--new-run"]]) {
      const before = box.starts().length;
      box.addRun(original);
      box.configure({ resume: mode });
      const args = ["--run", RUN_A, "--task-file", task(`hello ${extra.length}`)];
      expect(resume(args).json.error?.code).toBe(code);
      expect(box.runs()[0]?.followup).toBeUndefined();
      box.configure({ resume: {} });
      expect(resume([...args, ...extra]).json).toMatchObject({ ok: true, run_id: RUN_A, data: { receipt: "lookup", followup_delivered: true } });
      await until(() => box.runs()[0]?.state === "ended");
      expect(box.runs()).toMatchObject([{ run_id: RUN_A, followup: `hello ${extra.length}` }]);
      expect(resume(args).json.error?.code).toBe("already_launched");
      expect(box.starts()).toHaveLength(before + 2); // the refused start and the one delivery
    }
  });

  it("does not speak of a follow-up when a recovery without one meets a lock conflict", () => {
    refuseResume("lock_conflict", "lock_conflict");
    box.addRun({ ...original, state: "interrupted", end_reason: undefined });
    const r = resume(["--run", RUN_A, "--confirm-recover"]).json;
    expect(r.error?.code).toBe("lock_conflict");
    expect(r.error!.next.join("\n")).not.toMatch(/same file/);
  });

  it("retries Core spawn_failed with the original ID exactly once", () => {
    refuseResume("failed", "spawn_failed");
    const args = ["--run", RUN_A, "--task-file", task("hello")];
    const first = resume(args).json;
    expect(box.runs()[0]?.followup).toBeUndefined();
    box.sh("launch", ["reconcile", "--name", "a"]);
    expect(box.starts()).toHaveLength(1);
    box.configure({ resume: {} });
    const retry = resume(args).json;
    expect(retry).toMatchObject({ ok: true, run_id: RUN_A, data: { receipt: "core", followup_delivered: true } });
    expect(first.error?.code).toBe("launch_failed");
    expect(box.runs()[0]?.followup).toBe("hello");
    box.addRun({ ...original, rounds: 2, followup: "hello" });
    expect(resume(args).json.error?.code).toBe("already_launched");
    expect(box.starts()).toHaveLength(2);
  });

  it("uses one private handle, closes refusals and retains detached children", async () => {
    const dest = path.join(box.dir, "scripts");
    fs.mkdirSync(dest);
    for (const file of ["launch.mjs","project.mjs","cli-bootstrap.mjs","auto-update.mjs"]) fs.copyFileSync(path.join(skill,"scripts",file), path.join(dest,file));
    fs.renameSync(path.join(dest,"cli-bootstrap.mjs"),path.join(dest,"original.mjs"));
    const events = box.file("events", "");
    fs.writeFileSync(path.join(dest,"cli-bootstrap.mjs"), `
      import fs from "node:fs";
      import {resolveCli as resolve} from "./original.mjs";
      export {defaultHome, guardOuter, invocation, registryInstaller} from "./original.mjs";
      const mark = c => fs.appendFileSync(${JSON.stringify(events)}, c);
      export async function resolveCli(o) {
        const h = await resolve(o);
        mark("O");
        h.cli.command = ["metadata-only"];
        for (const key of ["retain","close"]) {
          const fn = h[key];
          h[key] = () => {
            if (key === "retain" && process.env.FAIL_RETAIN) throw Error("pre-spawn");
            mark(key[0]); fn();
          };
        }
        return h;
      }`);
    const opts = {script:box.dir, env:{ npm_execpath:"untrusted", GIT_DIR:"wrong" }};
    box.configure({values:TEAM, checkContext:box.repo});
    expect(run(["--task-file",task()], opts).json.error?.code).toBe("team_consent_required");
    expect(fs.readFileSync(events,"utf8")).toBe("Oc");
    box.configure({run:{hold:900}});
    const failed = run(["--agent","dev","--task-file",task()], { ...opts, env: { FAIL_RETAIN: "1" } });
    expect(failed.json.ok).toBe(false);
    expect(box.starts()).toHaveLength(0);
    const r = run(["--agent","dev","--task-file",task()], opts);
    expect(r.json.cli?.command).toEqual(["metadata-only"]);
    expect(r.json.ok).toBe(true);
    expect(box.runs()[0]?.state).toBe("running");
    await until(()=>box.runs()[0]?.state==="ended");
    box.configure(DETACH);
    expect(resume(["--run",r.json.run_id!,"--task-file",task("more")],opts).json.data.followup_delivered).toBe(true);
    expect(fs.readFileSync(events,"utf8")).toBe("OcOcOrcOrc");
    expect(box.calls().filter(c=>c.includes("--version"))).toHaveLength(4);
    for(const c of box.calls()) expect(c.slice(0,2)).toEqual(["--home",box.home]);
  });

  it("ignores examples in comments and refuses ambiguous defaults", () => {
    box.configure({ values: TEAM });
    const dir = path.join(box.home, "projects", "demo");
    fs.mkdirSync(dir, { recursive: true });
    for (const yaml of ["solo: {} # example, default_agent: dev, optional", "solo: {default_agent: dev, default_agent: qa}"]) {
      fs.writeFileSync(path.join(dir, "project.yaml"), yaml);
      expect(run(["--task-file", task()]).json.error?.code).toBe("team_consent_required");
    }
    expect(box.starts()).toHaveLength(0);
  });

  it("never acknowledges another Preview writer", async () => {
    box.configure({ resume: { vanish: 800 } });
    box.addRun({ run_id: RUN_A, name: "a", state: "ended", end_reason: "done" });
    const pending = box.shAsync("launch", ["resume", ...FAST, "--run", RUN_A, "--task-file", task("hello")]);
    await until(() => box.starts().length > 0);
    box.addRun({ run_id: RUN_A, name: "a", state: "running", followup: "OTHER" });
    expect((await pending).json).toMatchObject({ ok: false, run_id: RUN_A, error: { code: "launch_unknown" } });
  });

  it("rejects mismatched Core resume receipts despite movement", () => {
    box.configure({ ...DETACH, resume: { receipt: { schema_version: 1, ok: true, status: "accepted", home: box.home, project: "demo", name: "a", run_id: RUN_B, pid: 4242 } } });
    box.addRun({ run_id: RUN_A, name: "a", state: "ended", end_reason: "done" });
    expect(resume(["--run", RUN_A, "--task-file", task("hello")]).json).toMatchObject({ ok: false, run_id: RUN_A, error: { code: "launch_unknown" } });
  });

  it("retains id, log and claim after death following startup", () => {
    const log = path.join(box.db, "child.log");
    box.configure({ ...DETACH, run: { receipt: { schema_version: 1, ok: false, status: "failed", home: box.home, project: "demo", run_id: RUN_A, log, error: { code: "died_after_start", message: "child stopped" } } } });
    const args = ["--task-file", task()];
    const first = run(args).json;
    const started = box.starts()[0]!;
    const name = started[started.indexOf("--name") + 1]!;
    box.addRun({ run_id: RUN_A, name, state: "interrupted" });
    box.configure({ run: {} });
    const found = box.sh("launch", ["reconcile", "--name", name]).json;
    const retry = run(args).json;
    expect(box.starts()).toHaveLength(1);
    expect(first).toMatchObject({ ok: false, run_id: RUN_A, name });
    expect(JSON.stringify(first.error)).toContain(log);
    expect(found).toMatchObject({ run_id: RUN_A, data: { log } });
    expect(retry).toMatchObject({ ok: false, run_id: RUN_A });
  });
});

it("#575 forwards a private selection source only on confirmed paused Solo recovery", () => {
  box.configure({extraHelp: {resume: ["--detach", "--json", "--selection-evidence <file>"]}});
  box.addRun({run_id: RUN_A, name: "issue-557", state:"ended", end_reason:"paused", outcome:"partial", solo_agent:"dev"});
  const file = box.file("evidence.json", JSON.stringify({run:RUN_A, revision:1, id:"issue557", version:"v1", text:"PRIVATE"}));
  fs.chmodSync(file, 0o600);
  const args = ["--run", RUN_A, "--selection-evidence", file];
  expect(resume(args).json.error?.code).toBe("needs_resume_confirmation");
  expect(box.starts()).toHaveLength(0);
  const result = resume([...args, "--confirm-recover"]);
  expect(result.json.ok, result.stdout).toBe(true);
  const [call] = box.starts();
  expect(call).toContain(RUN_A);
  expect(call).not.toContain("--task-file");
  expect(call!.slice(call!.indexOf("--selection-evidence"), call!.indexOf("--selection-evidence")+2)).toEqual(["--selection-evidence", file]);
  expect(result.stdout).not.toContain("PRIVATE");
});

it("rejects a dependency token for a run alias before starting recovery", () => {
  box.addRun({run_id: RUN_A, name:"deps", state:"ended", end_reason:"paused", outcome:"partial", solo_agent:"dev"});
  expect(resume(["--run","deps","--confirm-recover","--approve-dependencies","a".repeat(64)]).json.error?.code).toBe("usage");
  expect(box.starts()).toHaveLength(0);
});

it("forwards the exact approval only on confirmed paused Solo resume", () => {
  box.configure(DETACH);
  const [, fake] = JSON.parse(box.env.LYCEUM_CLI_JSON!);
  const wrapper = box.file("preview.mjs", `
    if (process.argv.includes("--dependencies")) {
      console.log(JSON.stringify({schema:"dependency-consent/1",project:"demo",run_id:"${RUN_A}",approved:false,token:"a".repeat(64)}));
    } else await import(${JSON.stringify(fake)});
  `);
  box.env.LYCEUM_CLI_JSON = JSON.stringify([process.execPath, wrapper]);
  box.addRun({run_id: RUN_A, name:"deps", state:"ended", end_reason:"paused", outcome:"partial", solo_agent:"dev"});
  const args = ["--run", RUN_A, "--approve-dependencies", "a".repeat(64)];
  expect(resume(args).json.error?.code).toBe("needs_resume_confirmation");
  expect(resume([...args.slice(0,3), "b".repeat(64), "--confirm-recover"]).json.error?.code).toBe("usage");
  expect(box.starts()).toHaveLength(0);
  const result = resume([...args, "--confirm-recover"]);
  expect(result.json.ok, result.stdout).toBe(true);
  const [call] = box.starts();
  expect(call![call!.indexOf("--approve-dependencies") + 1]).toBe(args[3]);
});

it.each(["required", "inherit", "unknown"])("persists the Host decision %s with the Solo request", intent => {
  const r = run(["--agent", "dev", "--task-file", task(), "--review-policy", intent, "--policy-source", "task"]);
  expect(r.json.ok, r.stdout).toBe(true);
  expect(box.runs()[0]!.received).toContain("## Review policy\ncross_runtime: " + intent + "\nsource: task");
});

it("binds a user follow-up to the same Solo run and rejects a missing source", () => {
  box.addRun({ run_id: RUN_A, name: "login-1", state: "ended", end_reason: "done", outcome: "completed", ended_at: "2026-12-01T01:00:00Z" });
  const args = ["--run", RUN_A, "--task-file", task(), "--review-policy", "required"];
  expect(resume(args).json.error?.code).toBe("task_incomplete");
  expect(resume([...args, "--policy-source", "absent"]).json.error?.code).toBe("task_incomplete");
  const r = resume([...args, "--policy-source", "task"]);
  expect(r.json, r.stdout).toMatchObject({ ok: true, run_id: RUN_A, data: { followup_delivered: true } });
  expect(box.runs()[0]!.followup).toContain("## Review policy\ncross_runtime: required\nsource: task");
});

it("refuses a known Solo runtime conflict before launch", () => {
  box.configure({ values: { ...TEAM, "solo.pipeline.enabled": true, "solo.pipeline.reviewer": "qa", "verify.cross_runtime": false } });
  const r = run(["--agent", "lead", "--task-file", task(), "--review-policy", "required", "--policy-source", "task"]);
  expect(r.json.error?.code).toBe("config_invalid");
  expect(box.starts()).toEqual([]);
});
