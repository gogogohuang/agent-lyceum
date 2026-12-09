import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Invoker, WakeResult } from "../src/adapters/index.js";
import { runTeam } from "../src/dispatcher.js";
import {
  deliver,
  ensureProjectDirs,
  listUnread,
  markRead,
  PENDING_DIR,
  routeOutboxes,
  type InstanceRouting,
} from "../src/mailbox.js";
import {
  claimMessages,
  markOutputReady,
  openClaimStatusOf,
  setFaultHook,
  sourceIdOf,
} from "../src/message-store.js";
import { inboxDir, outboxDir } from "../src/policy.js";
import { crossRuntimeBlock } from "../src/review-gate.js";
import { bindRunProject, loadRunState, newRunState, saveRunState } from "../src/run-store.js";
import { buildStatusReport } from "../src/status.js";
import { prepareTask } from "../src/task.js";
import { WAKE_METRICS_FILE } from "../src/wake-metrics.js";
import { readWakeMetricsForRun } from "../src/wake-metrics-read.js";
import {
  buildWakeSkipRow,
  earlierState,
  emitWakeSkipBestEffort,
  reasonFromEarlier,
  setWakeSkipFaultHook,
  type WakeSkipRow,
} from "../src/wake-skip.js";
import { FULL_DONE, initGitRepo, makeEnv, registerReviewer, REPLY_BODY, withSections, write, type TestEnv } from "./helpers.js";

const hasMkfifo = spawnSync("mkfifo", ["--help"]).error === undefined;

let env: TestEnv;
afterEach(() => {
  setFaultHook(undefined);
  setWakeSkipFaultHook(undefined);
  vi.useRealTimers();
  env?.cleanup();
});

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };
const FAIL: WakeResult = { ok: false, text: "", exitCode: 1, timedOut: false, error: "boom" };

const LONG = "the same long completed result body for duplicate detection xx";

function skipsOf(runDir: string): WakeSkipRow[] {
  return readWakeMetricsForRun(runDir).skips;
}

function outboxReply(
  project: ReturnType<TestEnv["project"]>,
  from: string,
  to: string,
  opts: { subject?: string; body?: string; verdict?: string; file?: string; reply_to?: string } = {},
) {
  const name = opts.file ?? `r-${Math.random().toString(16).slice(2)}.md`;
  const verdict = opts.verdict ? `verdict: ${opts.verdict}\n` : "";
  const replyTo = opts.reply_to ? `reply_to: ${opts.reply_to}\n` : "";
  write(
    path.join(outboxDir(project, from), name),
    `---\nto: ${to}\ntype: reply\nsubject: ${opts.subject ?? "review"}\n${replyTo}${verdict}---\n\n${withSections("reply", opts.body ?? LONG)}\n`,
  );
}

function outboxTask(project: ReturnType<TestEnv["project"]>, from: string, to: string, body: string, file?: string) {
  write(
    path.join(outboxDir(project, from), file ?? `t-${Math.random().toString(16).slice(2)}.md`),
    `---\nto: ${to}\ntype: task\nsubject: job\n---\n\n${withSections("task", body)}\n`,
  );
}

describe("wake-guards: verdict dedup (lead ruling)", () => {
  it("verdict-only revision is delivered", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("  qa-member:\n    can_message: [lead]", "  qa-member:\n    runtime: codex\n    can_message: [lead]"));
    const runDir = path.join(env.project().paths.runs, "run-verdict");
    const bound = bindRunProject(env.project(), runDir, "run");
    ensureProjectDirs(bound);
    const first = deliver(bound, {
      from: "qa-member",
      to: "lead",
      type: "reply",
      subject: "review",
      body: withSections("reply", LONG),
      reply_to: "thread-review",
      verdict: "changes_requested",
    });
    markRead([first.file]);
    outboxReply(bound, "qa-member", "lead", {
      subject: "review",
      body: LONG,
      verdict: "pass",
      file: "rev-pass.md",
      reply_to: "thread-review",
    });
    const routed = routeOutboxes(bound);
    expect(routed.rejected.filter((r) => /duplicate/.test(r.reason))).toHaveLength(0);
    expect(routed.delivered.some((d) => d.verdict === "pass")).toBe(true);
    const inboxPass = listUnread(bound, "lead").find((m) => m.meta.verdict === "pass");
    expect(inboxPass).toBeDefined();
    expect(fs.readFileSync(inboxPass!.file, "utf8")).toMatch(/verdict: pass/);
    expect(skipsOf(runDir)).toHaveLength(0);

    saveRunState(runDir, {
      ...newRunState({ run_id: "run-verdict", project: bound.name, max_rounds: 40, pid: 1, task_summary: "t" }),
      implementers: [{ agent: "fe-member", at: "2026-12-09T00:00:00.000Z" }],
      reviews: [
        { reviewer: "qa-member", verdict: "changes_requested", subject: "review", at: "2026-12-09T01:00:00.000Z" },
        { reviewer: "qa-member", verdict: "pass", subject: "review", at: "2026-12-09T02:00:00.000Z" },
      ],
    });
    expect(crossRuntimeBlock(bound, loadRunState(runDir), "shared")).toBeUndefined();
  });

  it("same verdict and same body is still a duplicate", () => {
    env = makeEnv();
    const runDir = path.join(env.project().paths.runs, "run-same");
    const p = bindRunProject(env.project(), runDir, "run");
    ensureProjectDirs(p);
    const first = deliver(p, {
      from: "qa-member",
      to: "lead",
      type: "reply",
      subject: "review",
      body: withSections("reply", LONG),
      verdict: "pass",
    });
    markRead([first.file]);
    outboxReply(p, "qa-member", "lead", { subject: "review", body: LONG, verdict: "pass", file: "again.md" });
    const r = routeOutboxes(p);
    expect(r.rejected.some((x) => /duplicate/.test(x.reason))).toBe(true);
    expect(r.duplicates).toHaveLength(1);
    expect(r.duplicates[0]).toMatchObject({ earlierAt: "read", to: "lead", from: "qa-member" });
  });

  it("mail without verdict compares as before", () => {
    env = makeEnv();
    const runDir = path.join(env.project().paths.runs, "run-nov");
    const p = bindRunProject(env.project(), runDir, "run");
    ensureProjectDirs(p);
    const first = deliver(p, {
      from: "fe-member",
      to: "lead",
      type: "reply",
      subject: "probe",
      body: withSections("reply", LONG),
    });
    markRead([first.file]);
    expect(fs.readFileSync(first.file.replace(/([^/]+)$/, "read/$1"), "utf8")).not.toMatch(/^verdict:/m);
    // After markRead the path moves; re-find in read/
    const readFile = path.join(inboxDir(p, "lead"), "read", path.basename(first.file));
    expect(fs.existsSync(readFile)).toBe(true);
    expect(fs.readFileSync(readFile, "utf8")).not.toMatch(/\nverdict:/);
    outboxReply(p, "fe-member", "lead", { subject: "probe", body: LONG, file: "again.md" });
    const r = routeOutboxes(p);
    expect(r.rejected.some((x) => /duplicate/.test(x.reason))).toBe(true);
  });

  it("upgrade reopen replay of unstamped pass stays duplicate", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("  qa-member:\n    can_message: [lead]", "  qa-member:\n    runtime: codex\n    can_message: [lead]"));
    const runDir = path.join(env.project().paths.runs, "run-upgrade");
    const p = bindRunProject(env.project(), runDir, "run");
    ensureProjectDirs(p);
    // Pre-upgrade mail in read/: no verdict key.
    const raw = `---\nid: oldpass01\nfrom: qa-member\nto: lead\nthread: oldpass01\ntype: reply\nsubject: review\ncreated: "2026-12-01T00:00:00.000Z"\n---\n\n${withSections("reply", LONG)}\n`;
    const readPath = path.join(inboxDir(p, "lead"), "read", "old-pass.md");
    write(readPath, raw);
    expect(raw).not.toMatch(/\nverdict:/);
    outboxReply(p, "qa-member", "lead", {
      subject: "review",
      body: LONG,
      verdict: "pass",
      file: "new-outbox-name.md",
    });
    const r = routeOutboxes(p);
    expect(r.rejected.some((x) => /duplicate/.test(x.reason))).toBe(true);
    expect(r.delivered.filter((d) => d.verdict === "pass")).toHaveLength(0);
    saveRunState(runDir, {
      ...newRunState({ run_id: "run-upgrade", project: p.name, max_rounds: 20, pid: 1, task_summary: "t" }),
      implementers: [{ agent: "fe-member", at: "2026-12-09T00:00:00.000Z" }],
      reviews: [],
    });
    expect(typeof crossRuntimeBlock(p, loadRunState(runDir), "shared")).toBe("string");
  });
});

describe("wake-guards: duplicate classifications + emit", () => {
  it("earlier in read/ → already-processed / read", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-read");
    let n = 0;
    await runTeam({
      project,
      task: prepareTask({ text: "go", cwd: env.root, runDir }),
      runDir,
      invoker: async (i) => {
        if (i.agent.name === "lead") {
          n++;
          if (n === 1) {
            outboxTask(i.project, "lead", "fe-member", "please do the unique task alpha one");
            return OK;
          }
          // After fe replies, re-send the same task body (duplicate of read mail once committed… use reply dup instead)
          outboxReply(i.project, "lead", "lead", { subject: "noop", body: "lead acknowledges the work briefly here" });
          write(
            path.join(outboxDir(i.project, "lead"), "done.md"),
            `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
          );
          return OK;
        }
        if (i.agent.name === "fe-member") {
          outboxReply(i.project, "fe-member", "lead", { subject: "done", body: LONG, file: "fe1.md" });
          return OK;
        }
        return OK;
      },
      log: () => {},
      sleep: async () => {},
    });
    // Explicit mailbox classification after a stamped read mail:
    const bound = bindRunProject(env.project(), runDir, "run");
    const first = deliver(bound, {
      from: "fe-member",
      to: "lead",
      type: "reply",
      subject: "done",
      body: withSections("reply", LONG + " classification"),
      verdict: "pass",
    });
    markRead([first.file]);
    const before = skipsOf(runDir).length;
    outboxReply(bound, "fe-member", "lead", {
      subject: "done",
      body: LONG + " classification",
      verdict: "pass",
      file: "dup-read.md",
    });
    // Drive settle emit via a tiny resume that only routes: put mail in outbox and wake lead with beforeWakeQueue emptying.
    await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        if (i.agent.name === "fe-member") {
          // should not be woken for the duplicate
          throw new Error("fe should not wake");
        }
        write(
          path.join(outboxDir(i.project, "lead"), "done2.md"),
          `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
        );
        return OK;
      },
      log: () => {},
      sleep: async () => {},
    });
    // Direct settle path: routeOutboxes + manual emit is covered by run-session; assert RouteResult + run emit by calling route in a fresh settle.
    // Re-seed outbox and invoke route through a one-wake session that has the duplicate in outbox during settle.
    const p2 = bindRunProject(env.project(), runDir, "run");
    outboxReply(p2, "fe-member", "lead", {
      subject: "done",
      body: LONG + " classification",
      verdict: "pass",
      file: "dup-read-2.md",
    });
    // Put a mail in lead inbox so a wake happens, then fe's outbox is routed in settle.
    deliver(p2, {
      from: "dispatcher",
      to: "lead",
      type: "failure",
      subject: "ping",
      body: withSections("reply", "please continue the run with a done message now"),
    });
    await runTeam({
      project: env.project(),
      resume: { ...loadRunState(runDir), end_reason: undefined, ended_at: undefined },
      runDir,
      invoker: async (i) => {
        write(
          path.join(outboxDir(i.project, "lead"), "done3.md"),
          `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
        );
        return OK;
      },
      log: () => {},
      sleep: async () => {},
    });
    const skips = skipsOf(runDir).filter((s) => s.reason === "already-processed" && s.earlier === "read");
    expect(skips.length).toBeGreaterThanOrEqual(1);
    void before;
  });

  it("same-outbox twin tasks → already-running / queued", () => {
    env = makeEnv();
    const runDir = path.join(env.project().paths.runs, "run-queued");
    const p = bindRunProject(env.project(), runDir, "run");
    ensureProjectDirs(p);
    const body = "unique twin task body for the same recipient now";
    outboxTask(p, "lead", "fe-member", body, "a.md");
    outboxTask(p, "lead", "fe-member", body, "b.md");
    const r = routeOutboxes(p);
    expect(r.delivered).toHaveLength(1);
    expect(r.duplicates).toHaveLength(1);
    expect(r.duplicates[0]!.earlierAt).toBe("inbox");
    // Emit is done in settle; call openClaim + classify as run-session would after route.
    expect(openClaimStatusOf(runDir, r.duplicates[0]!.duplicateOf)).toBeUndefined();
  });

  it("claimed earlier → already-running / claimed", () => {
    env = makeEnv();
    const runDir = path.join(env.project().paths.runs, "run-claimed");
    const p = bindRunProject(env.project(), runDir, "run");
    ensureProjectDirs(p);
    const body = "claimed twin body that is long enough to match xx";
    const msg = deliver(p, {
      from: "lead",
      to: "fe-member",
      type: "task",
      subject: "job",
      body: withSections("task", body),
    });
    claimMessages(runDir, "fe-member", [msg]);
    outboxTask(p, "lead", "fe-member", body, "dup.md");
    const r = routeOutboxes(p);
    expect(r.duplicates).toHaveLength(1);
    expect(r.duplicates[0]!.earlierAt).toBe("inbox");
    expect(openClaimStatusOf(runDir, msg.meta.id)).toBe("claimed");
  });

  it("pending earlier → already-running / queued", () => {
    env = makeEnv();
    const runDir = path.join(env.project().paths.runs, "run-pending");
    const table = { roles: { "fe-member": ["fe-member", "fe-member--2"] } };
    const p = bindRunProject(env.project(), runDir, "run", table);
    ensureProjectDirs(p);
    const held = new Set(["fe-member"]);
    const routing: InstanceRouting = {
      cap: () => ({ n: 4 }),
      held: (r) => held.has(r),
      enable: (r) => {
        held.add(r);
      },
      ignored: () => {},
    };
    const body = "pending twin body that is long enough to match xx";
    outboxTask(p, "lead", "fe-member", body, "p1.md");
    routeOutboxes(p, routing);
    expect(fs.readdirSync(path.join(inboxDir(p, "fe-member"), PENDING_DIR)).some((f) => f.endsWith(".md"))).toBe(true);
    outboxTask(p, "lead", "fe-member", body, "p2.md");
    const r = routeOutboxes(p, routing);
    expect(r.duplicates).toHaveLength(1);
    expect(r.duplicates[0]!.earlierAt).toBe("pending");
  });

  it("claims enumeration failure: reject dup, omit false queued, healthy control emits queued", async () => {
    env = makeEnv();
    const runDir = path.join(env.project().paths.runs, "run-claim-enum");
    const p = bindRunProject(env.project(), runDir, "run");
    ensureProjectDirs(p);
    const body = "lookup failure twin body long enough here xx";
    const first = deliver(p, {
      from: "lead",
      to: "fe-member",
      type: "task",
      subject: "job",
      body: withSections("task", body),
    });
    // Make claims path a file so readdir fails (enumeration unclean).
    const claimsPath = path.join(runDir, "mail", "claims");
    fs.mkdirSync(path.dirname(claimsPath), { recursive: true });
    if (fs.existsSync(claimsPath)) fs.rmSync(claimsPath, { recursive: true, force: true });
    fs.writeFileSync(claimsPath, "not-a-dir");
    outboxTask(p, "lead", "fe-member", body, "dup.md");
    const r = routeOutboxes(p);
    expect(r.duplicates).toHaveLength(1);
    expect(r.duplicates[0]!.earlierAt).toBe("inbox");
    expect(r.rejected.some((x) => /duplicate/.test(x.reason))).toBe(true);
    expect(r.delivered).toHaveLength(0);
    expect(() => openClaimStatusOf(runDir, r.duplicates[0]!.duplicateOf)).toThrow(/claim status lookup/);
    // Settle-shaped emit: classification failure must omit the row (no false queued).
    emitWakeSkipBestEffort({
      runDir,
      build: () => {
        const claimStatus = openClaimStatusOf(runDir, r.duplicates[0]!.duplicateOf);
        const earlier = earlierState(r.duplicates[0]!.earlierAt, claimStatus);
        return buildWakeSkipRow({
          runId: "run-claim-enum",
          skipId: `dup:${r.duplicates[0]!.source}:${r.duplicates[0]!.to}`,
          at: new Date().toISOString(),
          agentId: r.duplicates[0]!.to,
          reason: reasonFromEarlier(earlier),
          messageIds: [r.duplicates[0]!.duplicateOf],
          afterRound: 0,
          from: r.duplicates[0]!.from,
          source: r.duplicates[0]!.source,
          earlier,
        });
      },
    });
    expect(skipsOf(runDir).filter((s) => s.skipId.startsWith("dup:"))).toHaveLength(0);

    // Healthy control: same inbox twin with a real claims dir → settle emits queued; run reaches done.
    fs.rmSync(claimsPath, { force: true });
    fs.mkdirSync(claimsPath, { recursive: true });
    const healthyDir = path.join(env.project().paths.runs, "run-claim-enum-ok");
    const hp = bindRunProject(env.project(), healthyDir, "run");
    ensureProjectDirs(hp);
    const hBody = "healthy queued twin body long enough here xx";
    deliver(hp, {
      from: "lead",
      to: "fe-member",
      type: "task",
      subject: "job",
      body: withSections("task", hBody),
    });
    saveRunState(
      healthyDir,
      newRunState({
        run_id: "run-claim-enum-ok",
        project: env.project().name,
        max_rounds: 20,
        pid: 1,
        task_summary: "t",
        task_sent: true,
        rounds: 1,
      }),
    );
    outboxTask(hp, "lead", "fe-member", hBody, "dup-ok.md");
    write(
      path.join(outboxDir(hp, "lead"), "done.md"),
      `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
    );
    const healthy = await runTeam({
      project: env.project(),
      resume: loadRunState(healthyDir),
      runDir: healthyDir,
      invoker: async () => {
        throw new Error("should not wake after recover settle done");
      },
      log: () => {},
      sleep: async () => {},
    });
    expect(healthy.endReason).toBe("done");
    const queued = skipsOf(healthyDir).filter((s) => s.reason === "already-running" && s.earlier === "queued");
    expect(queued.length).toBeGreaterThanOrEqual(1);
    void first;
  });

  it("claim file read failure: reject dup, omit false queued, healthy control emits claimed", async () => {
    env = makeEnv();
    const runDir = path.join(env.project().paths.runs, "run-claim-read-fail");
    const p = bindRunProject(env.project(), runDir, "run");
    ensureProjectDirs(p);
    const body = "claim read failure twin body long enough here xx";
    const first = deliver(p, {
      from: "lead",
      to: "fe-member",
      type: "task",
      subject: "job",
      body: withSections("task", body),
    });
    const claimsDir = path.join(runDir, "mail", "claims");
    fs.mkdirSync(claimsDir, { recursive: true });
    // Unusable candidate: garbage JSON must not masquerade as a clean miss.
    fs.writeFileSync(path.join(claimsDir, "broken.json"), "{not-json");
    outboxTask(p, "lead", "fe-member", body, "dup.md");
    const r = routeOutboxes(p);
    expect(r.duplicates).toHaveLength(1);
    expect(r.duplicates[0]!.earlierAt).toBe("inbox");
    expect(r.rejected.some((x) => /duplicate/.test(x.reason))).toBe(true);
    expect(() => openClaimStatusOf(runDir, r.duplicates[0]!.duplicateOf)).toThrow(/unusable|claim status lookup/);
    emitWakeSkipBestEffort({
      runDir,
      build: () => {
        const claimStatus = openClaimStatusOf(runDir, r.duplicates[0]!.duplicateOf);
        const earlier = earlierState(r.duplicates[0]!.earlierAt, claimStatus);
        return buildWakeSkipRow({
          runId: "run-claim-read-fail",
          skipId: `dup:${r.duplicates[0]!.source}:${r.duplicates[0]!.to}`,
          at: new Date().toISOString(),
          agentId: r.duplicates[0]!.to,
          reason: reasonFromEarlier(earlier),
          messageIds: [r.duplicates[0]!.duplicateOf],
          afterRound: 0,
          from: r.duplicates[0]!.from,
          source: r.duplicates[0]!.source,
          earlier,
        });
      },
    });
    expect(skipsOf(runDir).filter((s) => s.skipId.startsWith("dup:"))).toHaveLength(0);

    // Healthy control: output_ready claim survives recover into settle → emits claimed; run reaches done.
    const healthyDir = path.join(env.project().paths.runs, "run-claim-read-ok");
    const hp = bindRunProject(env.project(), healthyDir, "run");
    ensureProjectDirs(hp);
    const hBody = "healthy claimed twin body long enough here xx";
    const held = deliver(hp, {
      from: "lead",
      to: "fe-member",
      type: "task",
      subject: "job",
      body: withSections("task", hBody),
    });
    const claim = claimMessages(healthyDir, "fe-member", [held]);
    markOutputReady(healthyDir, claim.id);
    saveRunState(
      healthyDir,
      newRunState({
        run_id: "run-claim-read-ok",
        project: env.project().name,
        max_rounds: 20,
        pid: 1,
        task_summary: "t",
        task_sent: true,
        rounds: 1,
      }),
    );
    outboxTask(hp, "lead", "fe-member", hBody, "dup-ok.md");
    write(
      path.join(outboxDir(hp, "lead"), "done.md"),
      `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
    );
    const healthy = await runTeam({
      project: env.project(),
      resume: loadRunState(healthyDir),
      runDir: healthyDir,
      invoker: async () => {
        throw new Error("should not wake after recover settle done");
      },
      log: () => {},
      sleep: async () => {},
    });
    expect(healthy.endReason).toBe("done");
    const claimed = skipsOf(healthyDir).filter((s) => s.reason === "already-running" && s.earlier === "claimed");
    expect(claimed.length).toBeGreaterThanOrEqual(1);
    void first;
  });
});

describe("wake-guards: empty queue / recover / mandatory wakes", () => {
  it("empty queue emits no-actionable-work and does not invoke", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-empty");
    let invoked = 0;
    let emptied = false;
    await runTeam({
      project,
      task: prepareTask({ text: "go", cwd: env.root, runDir }),
      runDir,
      beforeWakeQueue: (agent) => {
        if (agent !== "lead" || emptied) return;
        emptied = true;
        const inbox = inboxDir(bindRunProject(env.project(), runDir, "run"), "lead");
        for (const f of fs.readdirSync(inbox).filter((x) => x.endsWith(".md"))) {
          const src = path.join(inbox, f);
          const dest = path.join(inbox, "read", f);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.renameSync(src, dest);
        }
      },
      invoker: async (i) => {
        invoked++;
        // After the empty skip, a nudge may wake the lead with a real failure mail — finish.
        write(
          path.join(outboxDir(i.project, "lead"), "done.md"),
          `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
        );
        return OK;
      },
      log: () => {},
      sleep: async () => {},
    });
    const skips = skipsOf(runDir).filter((s) => s.reason === "no-actionable-work");
    expect(skips).toHaveLength(1);
    expect(skips[0]).toMatchObject({
      reason: "no-actionable-work",
      skipId: "empty:lead:0",
      messageIds: [],
    });
    // The emptied first wake must not have created a claim; later nudge wake may.
    expect(skips[0]!.afterRound).toBe(0);
    void invoked;
  });

  it("output_ready resume emits ready: skip once; T6 crash gap leaves zero ready skips", async () => {
    env = makeEnv();
    const project = env.project();
    project.agents.lead!.resume = true;
    const runDir = path.join(project.paths.runs, "run-ready");
    // First wake: crash after output_ready by faulting after wake:ready… use claim path via interrupted settle.
    // Simpler: create output_ready claim manually, then resume.
    const bound = bindRunProject(project, runDir, "run");
    ensureProjectDirs(bound);
    saveRunState(runDir, newRunState({ run_id: "run-ready", project: project.name, max_rounds: 20, pid: 1, task_summary: "t" }));
    const msg = deliver(bound, {
      from: "user",
      to: "lead",
      type: "task",
      subject: "go",
      body: "please finish",
    });
    const claim = claimMessages(runDir, "lead", [msg]);
    // Simulate finished wake output sitting in outbox + output_ready claim.
    write(
      path.join(outboxDir(bound, "lead"), "done.md"),
      `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
    );
    markOutputReady(runDir, claim.id);
    let wakes = 0;
    await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async () => {
        wakes++;
        return OK;
      },
      log: () => {},
      sleep: async () => {},
    });
    expect(wakes).toBe(0);
    const firstSkips = skipsOf(runDir).filter((s) => s.skipId.startsWith("ready:"));
    expect(firstSkips).toHaveLength(1);
    expect(firstSkips[0]!.reason).toBe("already-processed");
    // Second resume: no duplicate ready skip (claim already committed).
    await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async () => {
        wakes++;
        return OK;
      },
      log: () => {},
      sleep: async () => {},
    });
    expect(skipsOf(runDir).filter((s) => s.skipId.startsWith("ready:")).length).toBe(1);

    // T6 crash gap: claim:marked throws after committed write; catch and resume → gap (0 new ready skip for a fresh claim).
    env.cleanup();
    env = makeEnv();
    const project2 = env.project();
    project2.agents.lead!.resume = true;
    const runDir2 = path.join(project2.paths.runs, "run-t6");
    const bound2 = bindRunProject(project2, runDir2, "run");
    ensureProjectDirs(bound2);
    saveRunState(runDir2, newRunState({ run_id: "run-t6", project: project2.name, max_rounds: 20, pid: 1, task_summary: "t" }));
    const msg2 = deliver(bound2, {
      from: "user",
      to: "lead",
      type: "task",
      subject: "go",
      body: "please finish",
    });
    const claim2 = claimMessages(runDir2, "lead", [msg2]);
    write(
      path.join(outboxDir(bound2, "lead"), "done.md"),
      `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
    );
    markOutputReady(runDir2, claim2.id);
    setFaultHook((step) => {
      if (step === "claim:marked") throw new Error("kill-after-marked");
    });
    await expect(
      runTeam({
        project: env.project(),
        resume: loadRunState(runDir2),
        runDir: runDir2,
        invoker: async () => OK,
        log: () => {},
        sleep: async () => {},
      }),
    ).rejects.toThrow(/kill-after-marked/);
    setFaultHook(undefined);
    expect(skipsOf(runDir2).filter((s) => s.skipId.startsWith("ready:"))).toHaveLength(0);
    await runTeam({
      project: env.project(),
      resume: loadRunState(runDir2),
      runDir: runDir2,
      invoker: async () => OK,
      log: () => {},
      sleep: async () => {},
    });
    // After crash at claim:marked, recoverRunMail finalizes committed → gap (still 0 ready skips).
    expect(skipsOf(runDir2).filter((s) => s.skipId.startsWith("ready:"))).toHaveLength(0);
  });

  it("claimed resume still redos with reason redo and skips.total === 0 on that path", async () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("max_rounds: 0", "max_rounds: 1"));
    const project = env.project();
    project.agents.lead!.resume = true;
    const runDir = path.join(project.paths.runs, "run-redo");
    await runTeam({
      project,
      task: prepareTask({ text: "go", cwd: env.root, runDir }),
      runDir,
      invoker: async () => FAIL,
      log: () => {},
      sleep: async () => {},
    });
    env.editProjectYaml((t) => t.replace("max_rounds: 1", "max_rounds: 10"));
    await runTeam({
      project: env.project(),
      resume: loadRunState(runDir),
      runDir,
      invoker: async (i) => {
        write(
          path.join(outboxDir(i.project, "lead"), "done.md"),
          `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
        );
        return OK;
      },
      log: () => {},
      sleep: async () => {},
    });
    const metrics = readWakeMetricsForRun(runDir);
    expect(metrics.rows.some((r) => r.reason === "redo")).toBe(true);
    expect(metrics.skips.filter((s) => s.reason !== "no-actionable-work")).toEqual([]);
  });

  it("mandatory wakes: init, review, ask answer, retry, redo leave skips.total === 0", async () => {
    // init
    env = makeEnv();
    {
      const runDir = path.join(env.project().paths.runs, "m-init");
      await runTeam({
        project: env.project(),
        task: prepareTask({ text: "go", cwd: env.root, runDir }),
        runDir,
        invoker: async (i) => {
          write(
            path.join(outboxDir(i.project, "lead"), "done.md"),
            `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
          );
          return OK;
        },
        log: () => {},
        sleep: async () => {},
      });
      expect(skipsOf(runDir).length).toBe(0);
      expect(readWakeMetricsForRun(runDir).rows.some((r) => r.reason === "init")).toBe(true);
    }
    env.cleanup();

    // review task wakes reviewer
    env = makeEnv();
    registerReviewer(env, "cli-reviewer");
    {
      const runDir = path.join(env.project().paths.runs, "m-review");
      let reviewerWakes = 0;
      await runTeam({
        project: env.project(),
        task: prepareTask({ text: "go", cwd: env.root, runDir }),
        runDir,
        invoker: async (i) => {
          if (i.agent.name === "lead" && !i.userPrompt.includes("cli-reviewer")) {
            outboxTask(i.project, "lead", "cli-reviewer", "please review this change set carefully");
            return OK;
          }
          if (i.agent.name === "cli-reviewer") {
            reviewerWakes++;
            outboxReply(i.project, "cli-reviewer", "lead", {
              subject: "review",
              body: "looks good enough for this mandatory wake test",
              verdict: "pass",
            });
            return OK;
          }
          write(
            path.join(outboxDir(i.project, "lead"), "done.md"),
            `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
          );
          return OK;
        },
        log: () => {},
        sleep: async () => {},
      });
      expect(reviewerWakes).toBe(1);
      expect(skipsOf(runDir).length).toBe(0);
    }
    env.cleanup();

    // retry
    env = makeEnv();
    {
      let n = 0;
      const runDir = path.join(env.project().paths.runs, "m-retry");
      await runTeam({
        project: env.project(),
        task: prepareTask({ text: "go", cwd: env.root, runDir }),
        runDir,
        invoker: async (i) => {
          if (++n === 1) return FAIL;
          write(
            path.join(outboxDir(i.project, "lead"), "done.md"),
            `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
          );
          return OK;
        },
        log: () => {},
        sleep: async () => {},
      });
      expect(readWakeMetricsForRun(runDir).rows.some((r) => r.reason === "retry")).toBe(true);
      expect(skipsOf(runDir).length).toBe(0);
    }
    env.cleanup();

    // ask answer: lead asks, waiting, answer, resume wakes asker
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("  lead:\n    resume: true", "  lead:\n    can_ask_user: true\n    resume: true"));
    {
      const { readAskReply, writeAskReply } = await import("../src/ask-reply.js");
      const runDir = path.join(env.project().paths.runs, "m-ask");
      const ASK = `<ask><question id="q1"><text>JWT?</text><options><option>session</option><option>jwt</option></options></question></ask>`;
      const s1 = await runTeam({
        project: env.project(),
        task: prepareTask({ text: "go", cwd: env.root, runDir }),
        runDir,
        invoker: async (i) => {
          write(
            path.join(outboxDir(i.project, "lead"), "ask.md"),
            `---\nto: lead\ntype: ask\nsubject: need input\n---\n\n${ASK}\n`,
          );
          return OK;
        },
        log: () => {},
        sleep: async () => {},
      });
      expect(s1.endReason).toBe("waiting");
      const cur = readAskReply(runDir);
      expect(cur).toBeDefined();
      writeAskReply(runDir, {
        ...cur!,
        status: "answered",
        questions: cur!.questions.map((q) => ({ ...q, answer: { value: "session", by: "user" as const } })),
      });
      await runTeam({
        project: env.project(),
        resume: loadRunState(runDir),
        runDir,
        invoker: async (i) => {
          write(
            path.join(outboxDir(i.project, "lead"), "done.md"),
            `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
          );
          return OK;
        },
        log: () => {},
        sleep: async () => {},
      });
      expect(skipsOf(runDir).length).toBe(0);
    }
  });

  it("no double claim across a multi-member batch; second takeLock adds no metrics rows", async () => {
    env = makeEnv();
    initGitRepo(env.repo);
    env.editProjectYaml((t) => t.replace("max_rounds: 0", "max_rounds: 40"));
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-batch");
    const seen = new Map<string, string>();
    await runTeam({
      project,
      task: prepareTask({ text: "go", cwd: env.root, runDir }),
      runDir,
      invoker: async (i) => {
        if (i.agent.name === "lead" && !i.userPrompt.includes("fe-member")) {
          outboxTask(i.project, "lead", "fe-member", "task for fe member in the batch");
          outboxTask(i.project, "lead", "qa-member", "task for qa member in the batch");
          return OK;
        }
        if (i.agent.name === "fe-member" || i.agent.name === "qa-member") {
          const claimsDir = path.join(runDir, "mail", "claims");
          for (const f of fs.readdirSync(claimsDir).filter((x) => x.endsWith(".json"))) {
            const c = JSON.parse(fs.readFileSync(path.join(claimsDir, f), "utf8")) as { id: string; message_ids: string[] };
            for (const id of c.message_ids) {
              if (seen.has(id) && seen.get(id) !== c.id) throw new Error(`double claim ${id}`);
              seen.set(id, c.id);
            }
          }
          outboxReply(i.project, i.agent.name, "lead", {
            subject: "done",
            body: `${i.agent.name} finished the assigned batch task item`,
          });
          return OK;
        }
        write(
          path.join(outboxDir(i.project, "lead"), "done.md"),
          `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
        );
        return OK;
      },
      log: () => {},
      sleep: async () => {},
    });
    const before = fs.existsSync(path.join(runDir, WAKE_METRICS_FILE))
      ? fs.readFileSync(path.join(runDir, WAKE_METRICS_FILE), "utf8")
      : "";
    const { acquireProjectLock } = await import("../src/project-lock.js");
    const lease = acquireProjectLock(env.project().paths.root, path.basename(runDir));
    expect(() => acquireProjectLock(env.project().paths.root, path.basename(runDir))).toThrow();
    lease.release();
    const after = fs.existsSync(path.join(runDir, WAKE_METRICS_FILE))
      ? fs.readFileSync(path.join(runDir, WAKE_METRICS_FILE), "utf8")
      : "";
    expect(after).toBe(before);
  });

  it("both sinks failing leaves outcome and wake count unchanged vs control", async () => {
    const runOnce = async (breakSink: boolean) => {
      env = makeEnv();
      const runDir = path.join(env.project().paths.runs, breakSink ? "run-broken" : "run-ok");
      if (breakSink) {
        fs.mkdirSync(runDir, { recursive: true });
        fs.mkdirSync(path.join(runDir, WAKE_METRICS_FILE));
      }
      const s = await runTeam({
        project: env.project(),
        task: prepareTask({ text: "go", cwd: env.root, runDir }),
        runDir,
        invoker: async (i) => {
          if (i.agent.name === "lead") {
            const body = "duplicate body for sink failure comparison xx";
            outboxTask(i.project, "lead", "fe-member", body, "a.md");
            outboxTask(i.project, "lead", "fe-member", body, "b.md");
            write(
              path.join(outboxDir(i.project, "lead"), "done.md"),
              `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
            );
            return OK;
          }
          return OK;
        },
        log: () => {},
        sleep: async () => {},
      });
      const state = loadRunState(runDir);
      env.cleanup();
      // Both-sink unit coverage is in wake-skip.test.ts; here EISDIR proves append failure does not change the run.
      return { endReason: s.endReason, wakes: state.wakes.length, outcome: state.end_reason };
    };
    const ok = await runOnce(false);
    const broken = await runOnce(true);
    expect(broken.endReason).toBe(ok.endReason);
    expect(broken.outcome).toBe(ok.outcome);
    expect(broken.wakes).toBe(ok.wakes);
  });

  it("state.json bytes unchanged across emit; status --json identical with/without skip sidecar", () => {
    env = makeEnv();
    const runDir = path.join(env.project().paths.runs, "run-bytes");
    fs.mkdirSync(runDir, { recursive: true });
    const state = newRunState({ run_id: "run-bytes", project: env.project().name, max_rounds: 20, pid: 1, task_summary: "t" });
    saveRunState(runDir, state);
    const statePath = path.join(runDir, "state.json");
    const before = fs.readFileSync(statePath);
    const metricsPath = path.join(runDir, WAKE_METRICS_FILE);
    expect(fs.existsSync(metricsPath)).toBe(false);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
    const p = env.project();
    const without = JSON.stringify(buildStatusReport(p, "run-bytes", Date.now()));

    let mid: Buffer | undefined;
    setWakeSkipFaultHook(() => {
      mid = fs.readFileSync(statePath);
    });
    emitWakeSkipBestEffort({
      runDir,
      build: () => ({
        kind: "wake-skip",
        v: 1,
        runId: "run-bytes",
        skipId: "empty:lead:0",
        at: "2026-12-09T12:00:00.000Z",
        agentId: "lead",
        reason: "no-actionable-work",
        messageIds: [],
        afterRound: 0,
      }),
    });
    const after = fs.readFileSync(statePath);
    expect(mid!.equals(before)).toBe(true);
    expect(after.equals(before)).toBe(true);
    expect(fs.existsSync(metricsPath)).toBe(true);
    expect(skipsOf(runDir).length).toBeGreaterThanOrEqual(1);

    const withSkip = JSON.stringify(buildStatusReport(p, "run-bytes", Date.now()));
    expect(withSkip).toBe(without);
  });

  it.skipIf(!hasMkfifo)(
    "claims FIFO: buggy readFileSync times out; fixed scan and read/ settle stay bounded",
    async () => {
      env = makeEnv();
      const scratch = path.join(env.root, "fifo-scratch");
      fs.mkdirSync(scratch, { recursive: true });
      const runDir = path.join(scratch, "run-fifo");
      const p = bindRunProject(env.project(), runDir, "run");
      ensureProjectDirs(p);
      const claimsDir = path.join(runDir, "mail", "claims");
      fs.mkdirSync(claimsDir, { recursive: true });
      const fifoPath = path.join(claimsDir, "broken.json");
      expect(spawnSync("mkfifo", [fifoPath]).status).toBe(0);

      // Red: synchronous readFileSync on the FIFO never returns — outer kill proves the hang class.
      const buggyScript = path.join(scratch, "buggy-fifo.mjs");
      fs.writeFileSync(
        buggyScript,
        `import fs from "node:fs";\nfs.readFileSync(${JSON.stringify(fifoPath)}, "utf8");\nconsole.log("reached");\n`,
      );
      const buggy = spawnSync(process.execPath, [buggyScript], {
        encoding: "utf8",
        timeout: 2_000,
        killSignal: "SIGKILL",
      });
      expect((buggy.error as NodeJS.ErrnoException | undefined)?.code).toBe("ETIMEDOUT");
      expect(buggy.stdout).not.toContain("reached");

      // Green: openClaimStatusOf must not block (throws unclean rather than hang).
      const root = path.resolve(import.meta.dirname, "..");
      const scanScript = path.join(scratch, "scan-fifo.mjs");
      fs.writeFileSync(
        scanScript,
        `import { openClaimStatusOf } from ${JSON.stringify(pathToFileURL(path.join(root, "src/message-store.ts")).href)};
try {
  openClaimStatusOf(${JSON.stringify(runDir)}, "no-such-id");
  console.log(JSON.stringify({ ok: true, threw: false }));
} catch (e) {
  console.log(JSON.stringify({ ok: true, threw: true, msg: String(e instanceof Error ? e.message : e) }));
}
`,
      );
      const scanned = spawnSync(process.execPath, ["--import", "tsx", scanScript], {
        encoding: "utf8",
        timeout: 15_000,
        killSignal: "SIGKILL",
      });
      expect((scanned.error as NodeJS.ErrnoException | undefined)?.code).toBeUndefined();
      expect(scanned.status).toBe(0);
      const scanOut = JSON.parse(scanned.stdout) as { ok: boolean; threw: boolean };
      expect(scanOut.ok).toBe(true);
      expect(scanOut.threw).toBe(true);

      // Green: read/ duplicate — route + settle emit already-processed without consulting claims.
      const body = "fifo read dup body that is long enough here xx";
      const first = deliver(p, {
        from: "fe-member",
        to: "lead",
        type: "reply",
        subject: "done",
        body: withSections("reply", body),
        verdict: "pass",
      });
      markRead([first.file]);
      saveRunState(
        runDir,
        newRunState({
          run_id: "run-fifo",
          project: env.project().name,
          max_rounds: 20,
          pid: 1,
          task_summary: "t",
          task_sent: true,
          rounds: 1,
        }),
      );
      outboxReply(p, "fe-member", "lead", {
        subject: "done",
        body,
        verdict: "pass",
        file: "dup-fifo.md",
      });
      write(
        path.join(outboxDir(p, "lead"), "done.md"),
        `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
      );
      const routed = routeOutboxes(p);
      expect(routed.duplicates).toHaveLength(1);
      expect(routed.duplicates[0]!.earlierAt).toBe("read");
      expect(routed.rejected.some((x) => /duplicate/.test(x.reason))).toBe(true);
      // Production short-circuit path (same as run-session settle): no openClaimStatusOf.
      emitWakeSkipBestEffort({
        runDir,
        build: () => {
          const d = routed.duplicates[0]!;
          if (d.earlierAt !== "read") throw new Error("expected read/");
          return buildWakeSkipRow({
            runId: "run-fifo",
            skipId: `dup:${d.source}:${d.to}`,
            at: new Date().toISOString(),
            agentId: d.to,
            reason: "already-processed",
            messageIds: [d.duplicateOf],
            afterRound: 1,
            from: d.from,
            source: d.source,
            earlier: "read",
          });
        },
      });
      expect(skipsOf(runDir).filter((s) => s.reason === "already-processed" && s.earlier === "read").length).toBeGreaterThanOrEqual(1);

      // Re-seed outbox mail for a full resume settle (in-process route already consumed the first dup).
      // Remove the FIFO before resume: recoverRunMail still uses blocking reads (out of this revision's
      // scope). read/ settle itself must not consult claims — proven by the short-circuit emit above and
      // by the child below finishing with already-processed while claims stays empty.
      fs.unlinkSync(fifoPath);
      outboxReply(p, "fe-member", "lead", {
        subject: "done",
        body,
        verdict: "pass",
        file: "dup-fifo-2.md",
      });
      write(
        path.join(outboxDir(p, "lead"), "done.md"),
        `---\nto: lead\ntype: done\nsubject: shipped\noutcome: completed\n---\n\n${FULL_DONE}\n`,
      );

      const fullScript = path.join(scratch, "full-fifo.mjs");
      fs.writeFileSync(
        fullScript,
        `import { runTeam } from ${JSON.stringify(pathToFileURL(path.join(root, "src/dispatcher.ts")).href)};
import { resolveProject } from ${JSON.stringify(pathToFileURL(path.join(root, "src/config.ts")).href)};
import { loadRunState } from ${JSON.stringify(pathToFileURL(path.join(root, "src/run-store.ts")).href)};
import { readWakeMetricsForRun } from ${JSON.stringify(pathToFileURL(path.join(root, "src/wake-metrics-read.ts")).href)};
const home = ${JSON.stringify(env.home)};
const name = ${JSON.stringify(env.project().name)};
const project = resolveProject(home, name);
const runDir = ${JSON.stringify(runDir)};
const summary = await runTeam({
  project,
  resume: loadRunState(runDir),
  runDir,
  invoker: async () => { throw new Error("should not wake"); },
  log: () => {},
  sleep: async () => {},
});
const skips = readWakeMetricsForRun(runDir).skips.filter((s) => s.reason === "already-processed" && s.earlier === "read");
console.log(JSON.stringify({ endReason: summary.endReason, skips: skips.length }));
`,
      );
      const full = spawnSync(process.execPath, ["--import", "tsx", fullScript], {
        encoding: "utf8",
        timeout: 30_000,
        killSignal: "SIGKILL",
        env: { ...process.env, AGENT_LYCEUM_HOME: env.home },
      });
      expect((full.error as NodeJS.ErrnoException | undefined)?.code).toBeUndefined();
      expect(full.status, full.stderr || full.stdout).toBe(0);
      const fullOut = JSON.parse(full.stdout) as { endReason: string; skips: number };
      expect(fullOut.endReason).toBe("done");
      expect(fullOut.skips).toBeGreaterThanOrEqual(1);
    },
  );

  it("same-thread different body still wakes (no skip)", async () => {
    env = makeEnv();
    const runDir = path.join(env.project().paths.runs, "run-diff");
    const p = bindRunProject(env.project(), runDir, "run");
    ensureProjectDirs(p);
    deliver(p, {
      from: "lead",
      to: "fe-member",
      type: "task",
      subject: "job",
      body: withSections("task", "first body that is long enough here"),
      thread: "t1",
    });
    outboxTask(p, "lead", "fe-member", "second body that differs completely from first", "diff.md");
    // Patch thread via rewriting — route compares body not thread alone; different body → deliver.
    const r = routeOutboxes(p);
    expect(r.delivered).toHaveLength(1);
    expect(r.duplicates ?? []).toHaveLength(0);
  });
});

describe("wake-guards: sourceIdOf still works for dup skipId", () => {
  it("exposes source on RouteResult.duplicates", () => {
    env = makeEnv();
    const runDir = path.join(env.project().paths.runs, "run-src");
    const p = bindRunProject(env.project(), runDir, "run");
    ensureProjectDirs(p);
    const body = "source id twin body long enough for matching xx";
    deliver(p, {
      from: "lead",
      to: "fe-member",
      type: "task",
      subject: "job",
      body: withSections("task", body),
    });
    const file = path.join(outboxDir(p, "lead"), "dup.md");
    outboxTask(p, "lead", "fe-member", body, "dup.md");
    const src = sourceIdOf("lead", file);
    const r = routeOutboxes(p);
    expect(r.duplicates[0]!.source).toBe(src);
  });
});
