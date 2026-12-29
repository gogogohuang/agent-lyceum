import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { Socket } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { FAKE_CLI, cleanEnv, doctor, parseOne, RUN_ID, scenario, type Scenario, script, states } from "./fixtures/lyceum-skill/status/scenarios.js";
import { SOLO_REVIEW_PENDING } from "../src/review-gate.js";
import { buildStatusReport } from "../src/status.js";
import { createStatusWatcher } from "../src/status-watch.js";
import { startWebServer, type StartWebOptions } from "../web/src/start.js";

let s: Scenario | undefined;
const make = (...a: Parameters<typeof scenario>) => (s = scenario(...a));
afterEach(() => {
  s?.fx.env.cleanup();
  s = undefined;
});
const show = (t: Scenario) => t.run("status.mjs", ["show", "--run", RUN_ID, "--project", "demo"]);
const READ_ONLY = (argv: string[]) => {
  const a = argv[0] === "--home" ? argv.slice(2) : argv;
  if (a.includes("--help") || a.includes("--version")) return true;
  if (a[0] === "status") return !a.some((x) => ["--web", "--watch", "--monitor"].includes(x));
  return a[0] === "doctor" || (a[0] === "review" && a[1] === "gate") || (a[0] === "project" && a.length === 1);
};

describe("status show: what a run is doing (C-AC1)", () => {
  it("running: the current work and the recorded steps, without a percentage", () => {
    const r = show(make(states.running));
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ schema: "lyceum-skill/1", ok: true, op: "status.show", project: "demo", run_id: RUN_ID, name: "add-feature", cli: { version: "0.84.0" } });
    expect(r.out.data).toMatchObject({
      state: "running", delivery: { state: "running" }, blockers: [],
      task: { mode: "solo", agent: "lead", summary: "Add the feature line" },
      current: { step: "Change the code", active: [{ agent: "lead", subjects: ["Add the feature line"] }] },
      evidence: { steps: { done: 1, total: 3 }, usage: { output_tokens: 1234 } },
    });
    expect(JSON.stringify(r.out)).not.toMatch(/percent|\d%/i);
  });

  it("no steps recorded: says nothing about steps", () => {
    const t = make((st) => {
      states.running(st);
      st.steps = undefined;
      st.output_tokens = 0;
    });
    const { evidence } = show(t).out.data;
    expect(evidence).not.toHaveProperty("steps");
    expect(evidence).not.toHaveProperty("usage");
  });

  it("waiting for an answer: names the file, the open questions and a command that needs consent", () => {
    const d = show(make(states.waiting)).out.data;
    expect(d).toMatchObject({ state: "waiting", delivery: { state: "waiting", reason: "waiting_answer" } });
    expect(d.blockers[0]).toMatchObject({ reason: "waiting_answer", unanswered: 1, path: expect.stringMatching(/ask-reply\.md$/) });
    const resume = d.next.find((n: { command?: string[]; needs_consent: boolean }) => n.command?.includes("resume"));
    expect(resume).toMatchObject({ starts_agents: true, needs_consent: true });
    expect(resume.command).toEqual(expect.arrayContaining(["resume", RUN_ID, "--answer", "--no-edit"]));
  });

  it("interrupted: nobody is reported as working, and resuming needs consent", () => {
    const d = show(make(states.interrupted)).out.data;
    expect(d).toMatchObject({ state: "interrupted", delivery: { state: "stopped", reason: "interrupted" }, current: { active: [], was_active: [{ agent: "lead" }] } });
    expect(d.next.some((n: { command?: string[]; needs_consent: boolean }) => n.command?.includes("resume") && n.needs_consent)).toBe(true);
  });

  it("quota wait: waiting with the due time, not failed", () => {
    const d = show(make(states.quota)).out.data;
    expect(d.delivery).toMatchObject({ state: "waiting", reason: "quota_wait" });
    expect(d.blockers[0]).toMatchObject({ reason: "quota_wait", due_at: "2099-01-01T00:00:00.000Z", overdue: false });
    expect(d.next.map((n: { command?: string[]; needs_consent: boolean }) => n.command).filter(Boolean).flat()).toEqual(expect.arrayContaining(["--wait-quota", "--cancel-quota"]));
  });

  it("failed: the agent, its error and stopped", () => {
    const d = show(make(states.failed)).out.data;
    expect(d.delivery).toMatchObject({ state: "stopped", reason: "agent_failed" });
    expect(d.blockers[0]).toMatchObject({ reason: "agent_failed", detail: expect.stringContaining("Invalid API key") });
    expect(d.next[0]).toEqual({ text: expect.stringContaining("Ask the Lyceum Skill"), starts_agents: false, needs_consent: false });
    expect(JSON.stringify(d.next)).not.toMatch(/\bdoctor\b/i);
    expect(d.next[1]).toMatchObject({ command: expect.arrayContaining(["resume", RUN_ID]), starts_agents: true, needs_consent: true });
  });

  it("completed with a passing gate: deliverable, and each result names its source", async () => {
    const t = make();
    const entry = await t.review();
    const d = show(t).out.data;
    expect(d.delivery).toMatchObject({ state: "deliverable", evidence: { verification: "passed", review: "passed", gate: "passed", head: entry.head } });
    expect(d.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "commit", head: entry.head, source: "review gate: entry.head" }),
      expect.objectContaining({ kind: "review", verdict: "pass", source: "review gate: entry" }),
    ]));
    for (const r of d.results) expect(r.source).toBeTruthy();
  });
});

describe("status show: never deliverable without complete evidence (C-AC2, C-L3)", () => {
  it.each([
    ["needs_human_review", (st: Parameters<typeof states.completed>[0]) => { states.completed(st); st.review = "pass"; st.needs_human_review = true; }, "needs_human_review"],
    ["the review was skipped", (st: Parameters<typeof states.completed>[0]) => { states.completed(st); st.review = "skipped"; }, "review_skipped"],
    ["the review budget is exhausted", (st: Parameters<typeof states.completed>[0]) => { states.completed(st); st.review = "exhausted"; }, "review_exhausted"],
    ["the review failed", (st: Parameters<typeof states.completed>[0]) => { states.completed(st); st.review = "fail"; }, "review_failed"],
    ["no verification was recorded", (st: Parameters<typeof states.completed>[0]) => { states.completed(st); st.verify = []; }, "review_missing"],
    ["there is no review", (st: Parameters<typeof states.completed>[0]) => states.completed(st), "review_missing"],
    ["an old run without an outcome", (st: Parameters<typeof states.completed>[0]) => { st.outcome = undefined; st.outcome_note = undefined; }, "outcome_unverified"],
  ])("%s", (_name, change, reason) => {
    const d = show(make(change)).out.data;
    expect(d.delivery.state).toBe("blocked");
    expect(d.delivery.reason).toBe(reason);
    expect(d.blockers.length).toBeGreaterThan(0);
  });

  it("a flag for a person wins over a gate that passes", async () => {
    const t = make();
    await t.review();
    t.setState((st) => { st.needs_human_review = true; });
    t.refresh();
    expect(show(t).out.data.delivery).toMatchObject({ state: "blocked", reason: "needs_human_review" });
  });

  it("a review that asked for changes, and one that went stale", async () => {
    const t = make();
    await t.review("changes_requested");
    expect(show(t).out.data.delivery).toMatchObject({ state: "blocked", reason: "changes_requested", evidence: { review: "changes_requested", gate: "rejected" } });
    t.fx.commitOnBranch("src/web/b.txt", "later\n");
    t.refresh();
    expect(show(t).out.data.delivery).toMatchObject({ state: "blocked", reason: "head_moved", evidence: { review: "stale" } });
  });

  it("the gate rejects a delivery whose verification is missing", async () => {
    const t = make(undefined, { teamRun: true });
    await t.review();
    t.setState((st) => { st.outcome = "completed"; st.verify = []; });
    t.refresh();
    expect(show(t).out.data.delivery).toMatchObject({ state: "blocked", reason: "verification_missing", evidence: { verification: "missing" } });
  });

  it("a passing gate in a project without verify commands is not enough", async () => {
    const t = make(undefined, { teamRun: true, verify: false });
    await t.review();
    t.setState((st) => states.completed(st));
    t.refresh();
    expect(show(t).out.data.delivery).toMatchObject({ state: "blocked", reason: "verification_not_configured", evidence: { gate: "passed", verification: "not_configured" } });
  });

  it.each([
    ["exited with an error despite printing a pass", { code: 1, stdout: { ok: true, entry: { impl_run_id: RUN_ID, head: "a".repeat(40), verify_head: "a".repeat(40), verdict: "pass" } } }],
    ["is not JSON", { stdout: "ok\n" }],
    ["fails", { stderr: "boom", code: 1 }],
    ["passes another run's review", { stdout: { ok: true, entry: { impl_run_id: "other", head: "a".repeat(40), verify_head: "a".repeat(40), verdict: "pass" } } }],
    ["passes without an entry", { stdout: { ok: true } }],
  ])("an answer of the gate that %s is unknown, not passed", (_n, gate) => {
    const t = make((st) => states.completed(st));
    t.override({ gate });
    expect(show(t).out.data.delivery).toMatchObject({ state: "blocked", reason: "gate_unknown", evidence: { gate: "unknown" } });
  });

  it("a pipeline review that is still running is in_review; one that stopped is blocked", () => {
    const t = make((st) => states.completed(st));
    t.override({ doctor: { stdout: doctor({ active: RUN_ID, pipeline: "fe-member" }), code: 1 } });
    expect(show(t).out.data.delivery).toMatchObject({ state: "in_review", reason: "pipeline_review_running" });
    t.override({ doctor: { stdout: doctor({ pipeline: "fe-member" }) } });
    const d = show(t).out.data;
    expect(d.delivery).toMatchObject({ state: "blocked", reason: "pipeline_review_unfinished" });
    expect(JSON.stringify(d.next)).not.toContain("review.mjs submit");
  });

  it("uses the CLI's own delivery unchanged and does not ask the gate again", () => {
    const t = make((st) => states.completed(st));
    const delivery = { state: "in_review", reason: "x", detail: "from the CLI", next: [{ text: "look", command: ["agent-lyceum", "review", "submit", RUN_ID, "--reviewer", "r"] }], evidence: { verification: "passed", review: "missing", gate: "rejected", head: "f".repeat(40) } };
    t.editRun((run) => { run.delivery = delivery; });
    const d = show(t).out.data;
    expect(d.delivery).toEqual(delivery);
    expect(d.delivery_source).toBe("cli");
    expect(d.next[0]).toMatchObject({ text: "look", starts_agents: true, needs_consent: true });
    expect(t.calls().some((c) => c.includes("gate") && !c.includes("--help"))).toBe(false);
  });
});

describe("status show: results come only from the report (C-AC4, C-AC5, C-L4)", () => {
  it("shows the same id and the latest result after the run was resumed elsewhere", async () => {
    const t = make();
    await t.review();
    expect(show(t).out.data.delivery.state).toBe("deliverable");
    t.setState(states.running); // the web page resumed it
    t.refresh();
    const during = show(t).out;
    expect(during).toMatchObject({ run_id: RUN_ID, data: { state: "running", delivery: { state: "running" } } });
    const head = t.fx.fix("src/web/a.txt", "a\nfeature\nmore\n");
    t.setState((st) => { st.end_reason = "done"; st.outcome = "partial"; st.outcome_note = SOLO_REVIEW_PENDING; st.pid = 0; st.active = {}; st.rounds = 3; });
    t.refresh();
    const after = show(t).out;
    expect(after.run_id).toBe(RUN_ID);
    expect(after.data.delivery).toMatchObject({ state: "blocked", evidence: { review: "stale" } });
    expect(after.data.evidence.rounds).toBe(3);
    await t.review();
    expect(show(t).out.data.delivery).toMatchObject({ state: "deliverable", evidence: { head } });
  });

  it("does not list a pull request or link that only the agent's text claims", () => {
    const t = make((st, fx) => {
      states.completed(st);
      st.verification = "all pass, see https://ci.example/1";
      fs.writeFileSync(path.join(fx.runDir, "result.md"), "PR: https://github.com/a/b/pull/999\n");
    });
    const { out } = show(t);
    expect(JSON.stringify(out)).not.toMatch(/pull\/999|ci\.example/);
    expect(out.data.results.map((r: { kind: string }) => r.kind)).toEqual(["report"]);
    expect(out.data.not_reported).toEqual(["branch", "pull_request"]);
  });

  it("does not promote an unverified URL to a result", () => {
    const t = make();
    t.editRun((run) => { run.pr_url = "https://github.com/a/b/pull/404"; });
    expect(show(t).out.data.results).not.toContainEqual(expect.objectContaining({ kind: "pull_request" }));
  });

  it("lists a branch and a pull request when the report holds them", () => {
    const t = make();
    t.editRun((run) => { run.result_branch = { branch: "agent-lyceum/x/lead" }; run.pr_url = "https://github.com/a/b/pull/7"; run.pr_verified = true; });
    const d = show(t).out.data;
    expect(d.results).toEqual(expect.arrayContaining([
      { kind: "branch", branch: "agent-lyceum/x/lead", source: "run.result_branch.branch" },
      { kind: "pull_request", url: "https://github.com/a/b/pull/7", source: "run.pr_url" },
    ]));
    expect(d.not_reported).toEqual([]);
  });
});

describe("status list and gate, choosing the run, and errors", () => {
  it("lists every run and never calls an unchecked one deliverable", async () => {
    const t = make();
    await t.review();
    const r = t.run("status.mjs", ["list"]);
    expect(r.out.data.runs).toEqual([expect.objectContaining({ run_id: RUN_ID, name: "add-feature", mode: "solo", state: "ended", delivery: expect.objectContaining({ state: "blocked", reason: "gate_not_checked" }) })]);
  });

  it("distinguishes an optional missing gate from a required or unknown gate", () => {
    const t = make();
    const gate = () => t.run("status.mjs", ["gate", "--run", RUN_ID]).out.data;
    expect(gate()).not.toHaveProperty("required", false);
    t.editRun(run => { run.delivery = { state: "deliverable", evidence: { gate: "not_required" } }; });
    expect(gate()).toMatchObject({ passed: false, reason: "no-entry", required: false });
    t.editRun(run => { run.delivery = { state: "blocked", evidence: { gate: "rejected" } }; });
    expect(gate()).not.toHaveProperty("required", false);
  });

  it("gate: ok means the answer was read; `passed` says whether it passed", async () => {
    const t = make();
    const no = t.run("status.mjs", ["gate", "--run", RUN_ID]);
    expect(no).toMatchObject({ code: 0, out: { ok: true, op: "status.gate", data: { passed: false, reason: "no-entry" } } });
    await t.review();
    expect(t.run("status.mjs", ["gate", "--run", RUN_ID]).out.data).toMatchObject({ passed: true, review: { verdict: "pass" } });
  });

  it("without --run: takes the only run, and asks when there are several", () => {
    const t = make();
    expect(t.run("status.mjs", ["show"]).out.run_id).toBe(RUN_ID);
    const one = { run_id: "r1", name: "one", state: "ended", task_summary: "x" };
    t.override({ list: { stdout: { schema_version: 1, project: { name: "demo" }, runs: [one, { ...one, run_id: "r2", name: "two" }] } } });
    const r = t.run("status.mjs", ["show"]);
    expect(r).toMatchObject({ code: 1, out: { ok: false, error: { code: "ambiguous_run" } } });
    expect(r.out.error!.candidates.map((c) => c.run_id)).toEqual(["r1", "r2"]);
  });

  it.each([
    ["not_registered", { show: { stderr: 'Project "demo" is not registered in /h.', code: 1 } }],
    ["run_not_found", { show: { stderr: 'Run "x" not found in /h/runs. List runs with: agent-lyceum status --task-list', code: 1 } }],
    ["ambiguous_run", { show: { stderr: '"x" matches several runs:\n  a  r1  t\nGive more of the name or id.', code: 1 } }],
    ["cli_failed", { show: { stderr: "boom", code: 1 } }],
    ["source_unreadable", { show: { stdout: "{" } }],
    ["source_unreadable", { show: { stdout: { run: { run_id: "other", state: "ended" } } } }],
    ["unsupported_cli", { "help:status": { stdout: "--project" } }],
  ])("reports %s", (code, answers) => {
    const t = make();
    t.override(answers);
    const r = show(t);
    expect(r).toMatchObject({ code: 1, out: { ok: false, home: t.fx.env.home, error: { code } } });
    expect(r.out.error!.next.length).toBeGreaterThan(0);
    if (code === "cli_failed") {
      expect(r.out.error!.next.join(" ")).toContain("Ask the Lyceum Skill");
      expect(r.out.error!.next.join(" ")).not.toMatch(/\bdoctor\b/i);
    }
  });

  it("a missing CLI, and a CLI without --version", () => {
    const t = make();
    expect(t.run("status.mjs", ["list"], { LYCEUM_CLI_JSON: '["/nonexistent/agent-lyceum"]' }).out.error!.code).toBe("cli_missing");
    t.override({ version: { stderr: "error: unknown option '--version'", code: 1 } });
    expect(t.run("status.mjs", ["list"]).out.error?.code).toBe("cli_failed");
  });

  it.each([[[]], [["submit"]], [["show", "--run", "--web"]], [["show", "--nope"]], [["show", "--run", "a b"]], [["list", "--cli-json", "npx"]], [["web-check", "--run", "x", "--url", "http://example.com/"]]])("usage error: %j", (args) => {
    const t = make();
    expect(t.run("status.mjs", args as string[])).toMatchObject({ code: 2, out: { ok: false, error: { code: "usage" } } });
    expect(t.calls()).toEqual([]);
  });

  it("only makes read-only calls, each with the same home (C-L1)", () => {
    const t = make((st) => states.completed(st));
    for (const args of [["list"], ["show"], ["show", "--run", RUN_ID], ["gate", "--run", RUN_ID], ["web-check", "--run", RUN_ID, "--url", "http://127.0.0.1:9/"]]) expect(t.run("status.mjs", args).code, args.join(" ")).toBe(0);
    t.override({ show: { stderr: "No project given", code: 1 } });
    show(t);
    const calls = t.calls();
    expect(calls.length).toBeGreaterThan(10);
    expect(calls.filter((c) => !READ_ONLY(c))).toEqual([]);
    for (const c of calls) expect(c.slice(0, 2)).toEqual(["--home", t.fx.env.home]);
  });
});

describe("status web-check (C-AC3, C-L4)", () => {
  type Get = (url: URL) => Promise<{ status: number; body: string }>;
  /** Run outside the worker, replaying responses from the in-process Web handler. */
  async function webCheck(t: Scenario, get: Get) {
    const { root, home, repo } = t.fx.env;
    const responses: Record<string, Awaited<ReturnType<Get>>> = {};
    for (const route of ["/health", "/snapshot"]) {
      try { responses[route] = await get(new URL(route, "http://127.0.0.1:8787")); } catch { break; }
    }
    const code = `
      import { main } from ${JSON.stringify(pathToFileURL(script("status.mjs")).href)};
      import fs from "node:fs";
      const responses = JSON.parse(fs.readFileSync(0, "utf8"));
      const httpGet = async url => responses[url.pathname] ?? Promise.reject(new Error("offline"));
      const r = await main(["web-check", "--run", "${RUN_ID}", "--project", "demo"], { httpGet });
      console.log(JSON.stringify(r.out));
    `;
    const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", code], {
      cwd: repo, encoding: "utf8", input: JSON.stringify(responses),
      env: cleanEnv({ HOME: root, PWD: repo, AGENT_LYCEUM_DATA_HOME: home, LYCEUM_CLI_JSON: JSON.stringify([process.execPath, FAKE_CLI, path.join(root, "answers.json")]) }),
    });
    return { out: parseOne(stdout) };
  }
  /** The real web server over the fixture's home, reached without a socket. */
  async function realWeb(t: Scenario, home = t.fx.env.home, projects = ["demo"]) {
    let handler: http.RequestListener | undefined;
    const server = { address: () => ({ port: 8787, address: "127.0.0.1", family: "IPv4" }), close: (cb?: () => void) => cb?.() };
    const listen: NonNullable<StartWebOptions["listen"]> = async (_p, _h, h) => {
      handler = h;
      return { server: server as unknown as http.Server, sockets: new Set<Socket>() };
    };
    const web = await startWebServer({
      port: 8787, host: "127.0.0.1", open: false, staticDir: t.fx.env.root, identity: { version: "0.84.0", home }, listen,
      factory: { list: () => projects, watch: (_n, onFrame) => createStatusWatcher({ load: () => t.fx.env.project(), dir: (p) => p.paths.runs, write: (l) => onFrame(JSON.parse(l) as never), debounceMs: 1, allTasks: true, watch: () => ({ close() {} }) }) },
    });
    const get: Get = (url) => new Promise((resolve) => {
      let status = 0;
      const res = Object.assign(new EventEmitter(), { headersSent: false, writeHead: (c: number) => { status = c; }, end: (b = "") => resolve({ status, body: b }) });
      handler!({ url: url.pathname, method: "GET", headers: { host: url.host }, on() {} } as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
    });
    return { get, close: web.close };
  }

  it("finds the same run in the real web server and links to its mode", async () => {
    const t = make((st) => states.completed(st));
    // Compare the same Core revision, including delivery on both sides.
    t.override({ show: { stdout: buildStatusReport(t.fx.env.project(), RUN_ID) } });
    const web = await realWeb(t);
    try {
      const d = (await webCheck(t, web.get)).out.data;
      expect(d).toMatchObject({ healthy: true, same_home: true, run_visible: true, mode: "solo", comparison: { same: true, cli: { state: "ended", outcome: "completed" } } });
      expect(d.url).toBe(`http://127.0.0.1:8787/#!solo/demo/${RUN_ID}`);
      expect(d.checks.map((c: { cause: string }) => c.cause)).toContain("mode_filter");
    } finally {
      await web.close();
    }
  });

  it("after each update of the same run, the next query matches a fresh web snapshot and lists no unverified pull request (#430 AC4)", async () => {
    const t = make((st) => states.completed(st));
    // Only the stored state changes here: this does not resume the run through the web page.
    const query = async () => {
      t.refresh();
      t.override({ show: { stdout: buildStatusReport(t.fx.env.project(), RUN_ID) } });
      const web = await realWeb(t);
      try {
        const { projects } = JSON.parse((await web.get(new URL("http://127.0.0.1:8787/snapshot"))).body);
        const frame = projects.find((p: { name: string }) => p.name === "demo").frame;
        const shown = frame.runs?.[RUN_ID]?.run ?? frame.report?.run;
        return { skill: show(t).out, shown, check: (await webCheck(t, web.get)).out.data };
      } finally {
        await web.close();
      }
    };
    expect((await query()).skill.data.state).toBe("ended");

    t.setState((st) => { states.running(st); st.rounds = 2; });
    const during = await query();
    expect(during.skill).toMatchObject({ run_id: RUN_ID, data: { state: "running", evidence: { rounds: 2 } } });
    expect(during.shown).toMatchObject({ run_id: RUN_ID, state: "running", rounds: 2 });
    expect(during.check.comparison).toMatchObject({ same: true, web: { state: "running" } });

    t.setState((st) => { st.end_reason = "done"; st.outcome = "partial"; st.outcome_note = SOLO_REVIEW_PENDING; st.pid = 0; st.active = {}; st.rounds = 3; });
    fs.writeFileSync(path.join(t.fx.runDir, "result.md"), "PR: https://github.com/a/b/pull/999\n");
    const after = await query();
    expect(after.skill).toMatchObject({ run_id: RUN_ID, data: { state: "ended", evidence: { outcome: "partial", rounds: 3 } } });
    expect(after.shown).toMatchObject({ run_id: RUN_ID, state: "ended", outcome: "partial", rounds: 3 });
    expect(after.check.comparison).toMatchObject({ same: true, web: { state: "ended", outcome: "partial" } });
    expect(after.skill.data.delivery.state).toBe(after.shown.delivery.state);
    expect(after.skill.data.results).not.toContainEqual(expect.objectContaining({ kind: "pull_request" }));
    expect(after.skill.data.not_reported).toContain("pull_request");
    expect(JSON.stringify(after.skill)).not.toContain("pull/999");
  });

  it("another home: gives no address of this run and says how to open the right one", async () => {
    const t = make();
    const web = await realWeb(t, "/other/home");
    try {
      const d = (await webCheck(t, web.get)).out.data;
      expect(d).toMatchObject({ healthy: true, same_home: false, run_visible: false, url: null });
      const c = d.checks.find((x: { cause: string }) => x.cause === "different_home");
      expect(c.command).toEqual(expect.arrayContaining(["--home", t.fx.env.home, "status", "--web", "--no-open"]));
    } finally {
      await web.close();
    }
  });

  it("suggests a Skill setup check without a command when the page cannot read the project", async () => {
    const t = make();
    const { out } = await webCheck(t, async (url) => ({
      status: 200,
      body: JSON.stringify(url.pathname === "/health"
        ? { app: "agent-lyceum-web", home: t.fx.env.home }
        : { projects: [{ name: "demo", frame: { error: "unreadable" } }] }),
    }));
    expect(out.data.checks[0]).toEqual({ cause: "project_unreadable", detail: expect.stringContaining("Ask the Lyceum Skill") });
    expect(out.data.checks[0].detail).not.toMatch(/\bdoctor\b/i);
  });

  it("a page that does not list the project, and one that shows an older state", async () => {
    const t = make((st) => states.completed(st));
    const empty = await realWeb(t, t.fx.env.home, []);
    expect((await webCheck(t, empty.get)).out.data).toMatchObject({ run_visible: false, url: null, checks: [expect.objectContaining({ cause: "project_not_listed" })] });
    await empty.close();
    const web = await realWeb(t);
    const before = await web.get(new URL("http://127.0.0.1:8787/snapshot"));
    t.setState(states.running);
    t.refresh();
    const d = (await webCheck(t, (url) => url.pathname === "/snapshot" ? Promise.resolve(before) : web.get(url))).out.data;
    expect(d.comparison).toMatchObject({ same: false, cli: { state: "running" }, web: { state: "ended" } });
    expect(d.checks.map((c: { cause: string }) => c.cause)).toContain("web_behind");
    await web.close();
  });

  it.each([
    ["nothing listens", async () => { throw new Error("ECONNREFUSED"); }, "not_running"],
    ["another program answers", async () => ({ status: 200, body: "<html>" }), "foreign_service"],
    ["it answers with an error", async () => ({ status: 500, body: "" }), "foreign_service"],
  ])("%s: no address at all", async (_n, get, cause) => {
    const { out } = await webCheck(make(), get as Get);
    expect(out.data).toMatchObject({ healthy: false, run_visible: false, url: null });
    expect(out.data.checks[0].cause).toBe(cause);
  });

  it("reads a real loopback server", async (ctx) => {
    const t = make();
    const server = http.createServer((req, res) => res.end(req.url === "/health" ? JSON.stringify({ app: "agent-lyceum-web", home: t.fx.env.home, version: "0.84.0", pid: 1 }) : JSON.stringify({ projects: [] })));
    const port = await new Promise<number | undefined>((resolve) => {
      server.on("error", () => resolve(undefined));
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
    });
    if (!port) return ctx.skip(); // this sandbox refuses to listen: not verified here
    try {
      const mod = (await import(pathToFileURL(script("status.mjs")).href)) as { httpGet: Get };
      expect(JSON.parse((await mod.httpGet(new URL(`http://127.0.0.1:${port}/health`))).body)).toMatchObject({ app: "agent-lyceum-web" });
    } finally {
      server.close();
    }
  });
});

describe.each(["status.mjs", "review.mjs"])("%s outer host", name => {
  const args = [name === "status.mjs" ? "show" : "candidates", "--run", RUN_ID, "--project", "demo"];
  it("refuses worker markers and paths before parsing or probing", () => {
    const t = make();
    const { root } = t.fx.env;
    const worker = path.join(root, "projects/p/worktrees/w");
    fs.mkdirSync(path.join(worker, "child"), { recursive: true });
    const link = path.join(root, "link");
    fs.symlinkSync(path.join(worker, "child"), link);
    for (const env of [{ AGENT_LYCEUM_AGENT: "" }, { LYCEUM_BUILD_DIR: "" }, { PWD: worker },
      { PWD: link + "/.." }, { AGENT_LYCEUM_AGENT: "lead", LYCEUM_CLI_JSON: "PRIVATE" }]) {
      expect(t.run(name, args, env).out.error?.code).toBe("inside_worker");
    }
    expect(t.run(name, args, {}, link).out.error?.code).toBe("inside_worker");
    expect(t.run(name, [...args, "--home", link + "/..", "--cli-json", "PRIVATE"]).out.error?.code).toBe("inside_worker");
    expect(t.calls()).toEqual([]);
  });
  it("requires absolute overrides and suppresses raw diagnostics", () => {
    const t = make();
    expect(t.run(name, [...args, "--cli-json", '["node"]']).out.error?.code).toBe("usage");
    expect(t.calls()).toEqual([]);
    t.override({ version: { stdout: "bad" } });
    expect(t.run(name, args).out.error?.code).toBe("cli_failed");
    t.override({ version: { stdout: "0.84.0" }, show: { code: 1, stderr: "PRIVATE" } });
    const r = t.run(name, args);
    expect(r.out.error?.next.length).toBeGreaterThan(0);
    expect(JSON.stringify(r)).not.toContain("PRIVATE");
  });
  it("uses one bootstrap and a private command for reads", () => {
    const t = make();
    const { root, repo, home } = t.fx.env;
    const file = path.join(root, "answers.json");
    const command = [process.execPath, FAKE_CLI, file];
    for (const entry of ["status.mjs", "review.mjs"]) fs.copyFileSync(script(entry), path.join(root, entry));
    fs.copyFileSync(script("cli-bootstrap.mjs"), path.join(root, "original.mjs"));
    fs.writeFileSync(path.join(root, "cli-bootstrap.mjs"), `
      export * from "./original.mjs";
      import fs from "node:fs";
      import {resolveCli as resolve} from "./original.mjs";
      export async function resolveCli(options) {
        const h = await resolve(options);
        const close = h.close;
        h.close = () => { close(); fs.appendFileSync("closed", "1"); };
        h.retain = () => { throw new Error("retained read"); };
        h.cli.command = ["/missing/public"];
        return h;
      }`);
    const stdout = execFileSync(process.execPath, [path.join(root, name), ...args, "--cli-json", JSON.stringify(command)], {
      cwd: repo, encoding: "utf8", env: cleanEnv({ HOME: root, PWD: repo, AGENT_LYCEUM_DATA_HOME: home, LYCEUM_CLI_JSON: "INVALID" }),
    });
    expect(parseOne(stdout)).toMatchObject({ ok: true, run_id: RUN_ID, cli: { command: ["/missing/public"], version: "0.84.0" } });
    expect(fs.readFileSync(path.join(repo, "closed"), "utf8")).toBe("1");
    const calls = t.calls();
    expect(calls.filter(c => c.includes("--version"))).toEqual([["--home", home, "--version"]]);
    expect(calls).toContainEqual(["--home", home, "status", "--task-id", RUN_ID, "--json", "-p", "demo"]);
    expect(calls.every(READ_ONLY)).toBe(true);
    const contexts = fs.readFileSync(file + ".context", "utf8").trim().split("\n").map(l => JSON.parse(l));
    expect(contexts).toEqual(calls.map(() => ({ cwd: fs.realpathSync.native(repo), home })));
  });
});

it("#575 keeps the CLI, Skill and Web blocker and recovery guidance identical", async () => {
  const { formatRunReport } = await import("../src/status.js");
  const { runOverview } = await import("../web/src/client/run-overview.js");
  const detail = "未載入 Skill（必要 Skill 不足） · 第 2 輪 · product / builtin / 能力不足，具體原因未知";
  const scenario = make(state => {
    state.end_reason = "paused";
    state.outcome = "partial";
    state.skill_issue = detail;
  });
  const report = buildStatusReport(scenario.fx.env.project(), RUN_ID);
  scenario.override({ show: { stdout: report } });
  const run = report.run!;
  const next = run.delivery!.next[0]!.text;
  expect(next).toContain("--selection-evidence");
  const cli = formatRunReport(run);
  expect(cli).toContain(detail);
  expect(cli).toContain(next);
  expect(show(scenario).out.data).toMatchObject({
    blockers: [{ reason: "skill_unavailable", detail }],
    next: [{ text: next }],
  });
  const web = runOverview(run, "up").map(cell => cell.text);
  expect(web[1]).toContain(detail);
  expect(web[2]).toBe(next);
});
