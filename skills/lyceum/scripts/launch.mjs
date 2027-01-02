#!/usr/bin/env node
// Starts and continues Lyceum runs, and finds the run a launch or a request belongs to. The only skill script that starts agents.
import { beforeRun } from "./auto-update.mjs";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { invocation } from "./cli-bootstrap.mjs";
import { checkReady, cliBroken, cliJson, clip, exec, isMain, main, readMembers, refuse, Refusal, requireOptions, resolveProject } from "./project.mjs";

const TASK_MAX = 1024 * 1024; // the CLI's own limit for --task-file
const NAME = /^(?=.{1,30}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SECRETS = [/\bgh[pousr]_[A-Za-z0-9]{36}/, /\bgithub_pat_\w{40}/, /\bsk-(?:ant-|proj-)?[\w-]{24}/, /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/, /\bxox[abprs]-[\w-]{10}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/];

// ---- launch files: they locate a launch, they do not hold state ----

const stateDir = ctx => path.join(ctx.home, "logs", "skill");
const launchDir = (ctx, name) => path.join(stateDir(ctx), "launches", name);
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
};
/** Written beside the target and renamed, so a reader never sees half a record. */
function writeRecord(dir, record) {
  const file = path.join(dir, "launch.json");
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

// ---- reading what the user gave ----

function readTask(file) {
  if (file === undefined) refuse("usage", "Give the task as a file: --task-file <path> (template: assets/task-template.md).");
  const full = path.resolve(file);
  let content;
  try {
    const stat = fs.statSync(full);
    if (!stat.isFile() || stat.size > TASK_MAX) refuse("source_unreadable", `${full} must be a regular file of at most 1 MB.`);
    content = fs.readFileSync(full);
  } catch (e) {
    if (e instanceof Refusal) throw e;
    refuse("source_unreadable", `Cannot read the task file: ${e.message}`);
  }
  const text = content.toString("utf8");
  if (!text.trim()) refuse("source_unreadable", `The task file is empty: ${full}`);
  if (text.includes("<!-- FILL:")) refuse("task_incomplete", "The task file still has <!-- FILL: ... --> parts of the template.", { next: ["Fill them from what the user said or from a source; ask the user for what neither states."] });
  checkPrivate(text);
  return { content, text };
}
function checkPrivate(text) {
  if (SECRETS.some((re) => re.test(text))) refuse("secret_in_task", "The task file seems to hold a credential; it would be sent to the providers.", { next: ["Replace the value with the name of the variable or secret that holds it."] });
  if (/(?:^|[\s"'`(=])\/(?:Users|home)\/[^/\s]+\//m.test(text)) refuse("task_incomplete", "The task names a private path under a home directory; use paths relative to the repo.");
}

// Inspect only the selected run's immutable task snapshots, never mailbox text.
// Core must independently recheck the same chain at dispatch time.
async function priorIntent(ctx) {
  const home = fs.realpathSync(ctx.home);
  if (!/^[a-zA-Z0-9_-]+$/.test(ctx.project)) throw Error("Invalid project");
  const dir = path.join(home, "projects", ctx.project, "runs", ctx.run_id);
  const original = path.join(dir, "task.md");
  if (!fs.lstatSync(original, { throwIfNoEntry: false })) return null;
  const { readHostIntent } = await import("./intent-source.mjs");
  function readSnapshot(file) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > TASK_MAX || fs.realpathSync(file) !== file) throw Error("Unsafe snapshot");
    return fs.readFileSync(file, "utf8");
  }
  let previous = readHostIntent(readSnapshot(original), null);
  const folder = path.join(dir, "followups");
  const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (!stat) return previous;
  if (!stat.isDirectory()) throw Error("Unsafe followups");
  const files = fs.readdirSync(folder).filter(f => /^\d+\.md$/.test(f));
  const stateFile = path.join(dir, "state.json");
  const state = previous && files.length && fs.existsSync(stateFile) ? JSON.parse(readSnapshot(stateFile)) : null;
  if (state && (state.run_id !== ctx.run_id || state.reopened?.length !== files.length)) throw Error("Invalid intent history");
  for (let i = 1; i <= files.length; i++) {
    const text = readSnapshot(path.join(folder, i + ".md"));
    if (previous && state?.reopened[i - 1]?.review_fix === true) {
      const pin = JSON.parse(readSnapshot(path.join(dir, "intent-" + (i + 1) + ".json")));
      const canonical = JSON.stringify(previous.intent, (_, value) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
          : value);
      if (pin.run !== ctx.run_id || pin.reviewFix !== i ||
          pin.fingerprint !== crypto.createHash("sha256").update(canonical).digest("hex") ||
          pin.document !== crypto.createHash("sha256").update(text.trimEnd()).digest("hex")) throw Error("Invalid review history");
    } else previous = readHostIntent(text, previous);
  }
  return previous;
}

async function pinReview(ctx, root) {
  if (!root.authority.readOnly) return root.text;
  const urls = [...new Set(root.intent.request.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\b/gi) ?? [])];
  if (!urls.length) {
    if (/https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\//i.test(root.intent.request))
      refuse("task_incomplete", "The PR URL must include its number.");
    return root.text;
  }
  if (urls.length !== 1) refuse("task_incomplete", "Review one PR per task.");
  const url = urls[0];
  let refs;
  try {
    const result = await exec("gh", ["pr", "view", url, "--json", "baseRefOid,headRefOid"],
      { cwd: ctx.cwd, timeout: 20000, env: { ...process.env, GH_PROMPT_DISABLED: "1" } });
    if (result.code === 0) refs = JSON.parse(result.stdout);
  } catch {}
  const base = refs?.baseRefOid, head = refs?.headRefOid;
  const valid = value => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
  if (!valid(base) || !valid(head) || base.length !== head.length)
    refuse("source_unreadable", "Cannot pin the PR base and head. Check gh access before launching.");
  const fields = { review_base: base, review_head: head, review_url: url };
  let text = root.text;
  if (!/^---\r?\n/.test(text)) text = "---\n---\n" + text;
  const end = text.indexOf("\n---", 3);
  if (end < 0) refuse("task_incomplete", "Invalid task frontmatter.");
  const lines = text.slice(0, end).split(/\r?\n/);
  for (const [key, value] of Object.entries(fields)) {
    const existing = lines.find(line => line.startsWith(key + ":"));
    if (existing && existing.slice(key.length + 1).trim().replace(/^['"]|['"]$/g, "") !== value)
      refuse("task_incomplete", "PR version changed. Refresh the review target.");
    lines[existing ? lines.indexOf(existing) : lines.length] = key + ": " + JSON.stringify(value);
  }
  return lines.join("\n") + text.slice(end);
}

// Only the outer Host chooses a policy. Keep legacy task bytes intact when
// flags are absent. Core treats missing metadata as unresolved.
const policyHeading = /^#{1,2}[ \t]+review policy[ \t]*$/im;
function withReviewPolicy(input, opts, agent) {
  const policy = opts["review-policy"];
  const source = opts["policy-source"];
  if (policy === undefined && source === undefined) return input;
  if (!input || !agent || !["required", "inherit", "unknown"].includes(policy) ||
      !source || /\s/u.test(source) || policyHeading.test(input.text))
    refuse("task_incomplete", "Provide one Solo review policy and its source.");
  const text = input.text + "\n## Review policy\ncross_runtime: " + policy + "\nsource: " + source + "\n";
  if (Buffer.byteLength(text) > TASK_MAX) refuse("task_incomplete", "Task with policy exceeds the size limit.");
  return { ...input, text, content: Buffer.from(text), policy, source };
}

async function hostTask(input, file, ctx, place, members, agent) {
  try {
    // A plain legacy task needs no contract module. On resume the saved
    // document determines whether plain input would drop existing limits.
    const previous = ctx.run_id ? await priorIntent(ctx) : null;
    if (!previous && !input?.text.includes("##")) return input;
    const { readHostIntent, location } = await import("./intent-source.mjs");
    const root = input ? readHostIntent(input.text, previous) : previous;
    if (input?.policy && (root ? !root.authority.sources.some(s => s.id === input.source) : input.source !== "task"))
      refuse("task_incomplete", "Unknown review policy source.");
    if (!root) return input;
    // Match IntentSession.resolve for a fresh Solo wake with no scheduler.
    // On resume only Core knows the saved workflow and its active stage.
    if (agent && !ctx.run_id) {
      const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(root.text);
      const units = root.intent.contract.units;
      if (!/^workflow\s*:/m.test(header?.[1] ?? "") &&
          units.every(u => u.role === agent && u.phase !== "edit" && (u.action === "read" || u.action === "verify")) &&
          new Set(units.map(u => u.phase)).size > 1) {
        refuse("task_incomplete", "Read-only Solo units in an unscheduled wake must share one phase.", {
          next: ["For a single design stage, keep read and verify as separate actions in the same phase. Preserve all restrictions. Stop if separate stages are required."],
        });
      }
    }
    const roles = new Set(members.map(m => m.name));
    const mismatch = root.intent.contract.units.findIndex(u => !roles.has(u.role) || (agent && agent !== u.role));
    if (mismatch !== -1) {
      const expected = agent ? "the selected Solo member" : "a member of the current Team";
      // Do not echo the task, the invalid role, configuration paths or runtime details.
      const candidates = [...roles].filter(name => (!agent || name === agent) &&
        /^[a-zA-Z0-9_-]+$/.test(name) && !SECRETS.some(re => re.test(name))).map(name => ({ agent: name }));
      refuse("task_incomplete", `Intent ${location("units", mismatch, root.intent.contract.units[mismatch].id)}.role must exactly match ${expected}.`, {
        candidates,
        next: [ctx.run_id
          ? "Check the original Run roster and saved assignments. Preserve the Run ID and all previous restrictions. Stop if they conflict."
          : "Check project.resolve data.members[].name and the selected mode. Correct the private Host input only where the assignment is confirmed. Preserve scope and consent."],
      });
    }
    if (!input) return undefined;
    const issue = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/(\d+)\/?$/i.exec(root.intent.request.trim());
    if (issue && (root.authority.sources[0]?.text !== root.intent.request ||
        !root.authority.sources.slice(1).some(s => s.id === "issue" + issue[1] && s.text.trim() !== issue[0] && !s.decision) ||
        root.intent.contract.units.some(u => u.sourceId === "issue" + issue[1] && u.action.startsWith("write-")))) {
      refuse("task_incomplete", "The issue link lacks a versioned requirement snapshot.", {
        next: ["Read the issue and include sanitized requirements as issue" + issue[1] + " with updatedAt. Keep the original request first."],
      });
    }
    const real = fs.realpathSync(file);
    if (fs.lstatSync(file).isSymbolicLink() || !input.content.equals(Buffer.from(input.text)) ||
        [ctx.home, place.dir, place.git_root].some(dir => dir && real.startsWith(fs.realpathSync(dir) + path.sep)))
      throw Error("Expected a private Host input");
    if (ctx.run_id && !previous) throw Error("Missing prior intent");
    checkPrivate(JSON.stringify(root.authority));
    checkPrivate(root.text);
    let text = await pinReview(ctx, root);
    if (agent && !policyHeading.test(text)) {
      // A missing Host decision is explicit even when the caller omitted the flags.
      text = withReviewPolicy({ text }, { "review-policy": "unknown", "policy-source": root.authority.sources[0].id }, agent).text;
    }
    const content = Buffer.from(text);
    if (content.length > TASK_MAX) throw Error("Task too large");
    return { text, content, readOnly: root.authority.readOnly };
  } catch (error) {
    if (error instanceof Refusal) throw error;
    const intent = await import("./intent-source.mjs").catch(() => null);
    const message = intent && error instanceof intent.IntentError
      ? error.message : "Cannot verify Intent and Intent Authority against the original scope.";
    refuse("task_incomplete", message, {
      next: ["Rebuild the Host task from trusted sources and the same run’s prior revision. Preserve all restrictions."],
    });
  }
}
const sectionWarnings = (text) =>
  [["Acceptance criteria", /^#{1,6}\s.*(?:acceptance|驗收)/im], ["Verification", /^#{1,6}\s.*(?:verification|驗證)/im]].filter(([, re]) => !re.test(text)).map(([name]) => `The task has no ${name} section: say so to the user instead of inventing one.`);

/** Unique and valid for `run --name`: words of the title, then 8 random hex digits. */
function newName(text) {
  const title = text.split("\n").find((l) => /^#\s/.test(l)) ?? text.trim().split("\n")[0];
  const words = title.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 22).replace(/^-+|-+$/g, "").slice(0, 21).replace(/-+$/, "");
  return `${words || "task"}-${crypto.randomBytes(4).toString("hex")}`;
}

// ---- runs ----

async function listRuns(ctx) {
  ctx.statusFlags ??= await requireOptions(ctx, "status", ["--project", "--task-list", "--task-id", "--json"]);
  const { runs, project } = await cliJson(ctx, ["status", "--task-list", "--json", "-p", ctx.project]);
  if (project?.name !== ctx.project || !Array.isArray(runs) || runs.some((r) => !/^[a-zA-Z0-9_-]+$/.test(r?.run_id ?? "") || !["running", "waiting", "interrupted", "ended"].includes(r.state))) refuse("cli_failed", "Invalid status or wrong project.");
  return runs;
}
const brief = (r) => Object.fromEntries(["run_id", "name", "state", "end_reason", "outcome", "solo_agent", "task_summary", "started_at", "ended_at"].flatMap((k) => (r[k] === undefined ? [] : [[k, r[k]]])));
/** What a request for this run may do next. */
const actionFor = (r) =>
  r.state === "running" ? "report only" : r.state === "waiting" ? "answer its questions" : r.state === "ended" && r.end_reason === "done" ? "resume with the follow-up" : "confirm recovery first";
const bind = (ctx, r) => Object.assign(ctx, { run_id: r.run_id, name: r.name ?? null });

/** By full id or name, else by unique prefix. */
function findRun(ctx, runs, query) {
  if (!query.trim()) refuse("usage", "Give a non-empty run ID or name.");
  const exact = runs.filter((r) => r.run_id === query || r.name === query);
  const found = exact.length ? exact : runs.filter((r) => r.run_id.startsWith(query) || r.name?.startsWith(query));
  if (!found.length) refuse("run_not_found", `Project ${ctx.project} has no run "${query}".`, { next: ["Check the project, or look for the task with: launch.mjs match --query-file <path>"] });
  if (found.length > 1) refuse("ambiguous_run", `"${query}" matches several runs.`, { candidates: found.map(brief), next: ["Ask the user which one is meant and pass its run_id."] });
  bind(ctx, found[0]);
  return found[0];
}
const statusCommand = (ctx) => [...ctx.cli.command, "--home", ctx.home, "status", "--task-id", ctx.run_id, "--json", "-p", ctx.project];

// ---- starting ----

const milliseconds = (value, fallback) => {
  if (value === undefined) return fallback;
  return /^\d{1,7}$/.test(value) && Number(value) > 0 ? Number(value) : refuse("usage", "--wait-ms and --poll-ms take a positive number of milliseconds.");
};

// Preview logs the ordinal under the run lock. The line precedes persistence,
// so also check the numbered file against this launch's private submission.
function previewProof(ctx, log, follow) {
  const label = ctx.name ? `${ctx.name} (${ctx.run_id})` : ctx.run_id;
  const prefix = `Reopening run ${label} (follow-up `;
  let fd;
  try {
    fd = fs.openSync(log, "r");
    const buffer = Buffer.alloc(16384);
    const length = fs.readSync(fd, buffer);
    const line = buffer.toString("utf8", 0, length).split("\n").find(l => l.startsWith(prefix));
    const ordinal = line && /^([1-9]\d*)\): /.exec(line.slice(prefix.length))?.[1];
    if (!ordinal) return false;
    const file = path.join(ctx.home, "projects", ctx.project, "runs", ctx.run_id, "followups", ordinal + ".md");
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > TASK_MAX + 1) return false;
    const saved = fs.readFileSync(file);
    return saved.equals(follow.content) || saved.equals(Buffer.from(follow.text.trimEnd() + "\n"));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Start the CLI detached and find out which run it became.
 * `spec`: { sub, args, dir, record, matches(run), input?, file? }. With --detach the CLI answers with a receipt, otherwise the run is looked up.
 * Three ends: bound (returned), refused by the CLI (the claim is given back), or `launch_unknown`. It never starts a second time.
 */
async function start(ctx, spec, opts) {
  const { dir } = spec;
  const wait = milliseconds(opts["wait-ms"], 90_000);
  const poll = milliseconds(opts["poll-ms"], 1000);
  const log = path.join(dir, "output.log");
  const receiptFile = path.join(dir, "receipt.json");
  const call = invocation(ctx.handle, [spec.sub, ...spec.args, ...(spec.core ? ["--detach", "--json"] : [])]);
  const record = { ...spec.record, home: ctx.home, project: ctx.project, run_id: ctx.run_id, core: spec.core, pid: null, started_at: new Date().toISOString() };
  const release = spec.input
    ? await claim(ctx, spec, opts["new-run"])
    : () => {};
  let logFd, outFd, child, ended;
  try {
    makeLaunchDir(dir);
    if (spec.input) fs.writeFileSync(spec.file, spec.input.content, { flag: "wx", mode: 0o600 });
    writeRecord(dir, record);
    logFd = fs.openSync(log, "ax", 0o600);
    outFd = spec.core ? fs.openSync(receiptFile, "ax", 0o600) : logFd;
    ctx.handle.retain();
    child = spawn(call.file, call.args, { cwd: call.cwd, env: call.env, shell: false, detached: true, stdio: ["ignore", outFd, logFd] });
    child.on("exit", (code) => (ended = { code }));
    await new Promise((resolve, reject) => child.once("spawn", resolve).once("error", reject));
  } catch (e) {
    release();
    if (!child && outFd === undefined) refuse("launch_failed", "Cannot prepare private launch files. Check permissions and disk space before retrying.");
    return cliBroken(ctx, e);
  } finally {
    if (logFd !== undefined) fs.closeSync(logFd);
    if (spec.core && outFd !== undefined) fs.closeSync(outFd);
  }
  child.unref();
  writeRecord(dir, { ...record, pid: child.pid });

  const lookup = async () => {
    try {
      return { run: (await listRuns(ctx)).find(spec.matches) };
    } catch (e) {
      return { failed: e };
    }
  };
  const accepted = (run, more) => {
    bind(ctx, run);
    const { pid } = more;
    return {
      accepted: true, mode: run.solo_agent ? "solo" : "team", agent: run.solo_agent ?? spec.lead ?? null, state: run.state, ...(run.outcome ? { outcome: run.outcome } : {}),
      launch_dir: dir, log, ...more, commands: { status: statusCommand(ctx), cancel: pid ? ["kill", "-TERM", String(pid)] : null },
    };
  };
  const failed = (code, message, next = []) => {
    release();
    const renewal = spec.sub === "run" && /local (?:verification )?approval (?:required|changed)/i.test(message)
      ? ["Use setup detect. Show previous and current commands and hooks, compare .npmrc privately and request explicit approval before retrying."] : [];
    return refuse(code, message, { next: [...next, ...renewal, `Log: ${log}`] });
  };

  const deadline = Date.now() + wait;
  for (;;) {
    const gone = ended; // read before the lookup: a run registered just before the exit must still be seen
    const receipt = spec.core && gone ? readJson(receiptFile) : undefined;
    if (receipt?.ok === false && receipt.status !== "unknown") {
      const code = ["lock_conflict", "cancelled"].includes(receipt.status) ? receipt.status : "launch_failed";
      const same = receipt.schema_version === 1 && receipt.home === ctx.home && receipt.project === ctx.project &&
        (receipt.name == null || receipt.name === record.name);
      if (!same) return unknown(ctx, record.name, log);
      // Core refuses a resume with these before it saves the follow-up, and names the run. Any other failure may come after the save.
      const conflict = receipt.status === "lock_conflict";
      if (spec.sub === "resume" && (conflict || (receipt.status === "failed" && receipt.error?.code === "spawn_failed"))) {
        if (receipt.run_id !== ctx.run_id) return unknown(ctx, record.name, log);
        const retry = conflict && spec.input ? ["The follow-up was not saved. When the run or project is free, send the same file again with the same resume command."] : [];
        return failed(code, receipt.error?.message ?? "The CLI refused without a reason.", [...(receipt.next ?? []), ...retry]);
      }
      if (receipt.run_id || receipt.error?.code === "died_after_start") {
        const childLog = receipt.log || log;
        if (spec.sub === "resume" && receipt.run_id !== ctx.run_id) return unknown(ctx, record.name, log);
        ctx.run_id = receipt.run_id ?? ctx.run_id;
        ctx.name = record.name;
        writeRecord(dir, { ...record, pid: child.pid, run_id: ctx.run_id, log: childLog });
        return refuse(code, receipt.error?.message ?? "Check the interrupted run.", {
          next: [...(receipt.next ?? []), `Log: ${childLog}`, `Check before retrying: node scripts/launch.mjs reconcile --name ${record.name}`],
        });
      }
      if (receipt.run_id !== null) return unknown(ctx, record.name, log);
      return failed(code, receipt.error?.message ?? "The CLI refused without a reason.", receipt.next);
    }
    const { run, failed: unreadable } = spec.core && !gone && Date.now() < deadline ? {} : await lookup();
    if (run) {
      const trusted = receipt?.schema_version === 1 && receipt.ok === true && receipt.status === "accepted" && receipt.home === ctx.home && receipt.project === ctx.project && receipt.run_id === run.run_id && receipt.name === (run.name ?? null) && Number.isSafeInteger(receipt.pid) && receipt.pid > 1;
      if (spec.sub === "resume" && spec.core && !trusted) return unknown(ctx, record.name, log);
      if (spec.sub === "resume" && spec.input) {
        if (!spec.core && !previewProof(ctx, log, spec.input)) {
          return unknown(ctx, record.name, log, " The run changed but this follow-up is unconfirmed.");
        }
        // Only this invocation's verified receipt or Preview proof can acknowledge these bytes.
        writeRecord(dir, { ...record, pid: child.pid, delivered: hash(spec.input.content), log: receipt?.log ?? log });
      }
      return accepted(run, trusted ? { receipt: "core", pid: receipt.pid ?? null, log: receipt.log ?? log } : { receipt: "lookup", pid: spec.core ? null : child.pid });
    }
    if (gone && !spec.core && gone.code !== 0 && !unreadable) {
      // Core saves the follow-up before the run state: an unchanged run does not prove that nothing arrived.
      if (spec.input && spec.sub === "resume" && previewProof(ctx, log, spec.input)) {
        return unknown(ctx, record.name, log, ` The CLI failed (${gone.code === null ? "stopped by a signal" : `exit code ${gone.code}`}) after it saved this follow-up.`);
      }
      const said = clip(fs.readFileSync(log, "utf8").trim());
      return failed(/only one can be active|is still running|needs the project to itself|holds it\. Try again|just took it/.test(said) ? "lock_conflict" : "launch_failed", said || `The CLI ended with exit code ${gone.code}.`);
    }
    if (Date.now() >= deadline || (gone && !unreadable)) {
      return unknown(ctx, record.name, log, unreadable ? ` The status could not be read: ${unreadable.message}` : "");
    }
    await sleep(Math.min(poll, Math.max(1, deadline - Date.now())));
  }
}

function unknown(ctx, name, log, why = "") {
  return refuse("launch_unknown", `It is not known whether "${name}" started: no run could be bound to it yet.${why} Log: ${log}`, {
    name,
    next: [`Look again, without starting anything: node scripts/launch.mjs reconcile --name ${name}`, "Do not resend while delivery is uncertain, even with --new-run."],
  });
}

// Exclusive creation distinguishes a competing owner from our own partial write.
function reserve(file, owner) {
  let fd;
  try {
    fd = fs.openSync(file, "wx", 0o600);
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  }
  try {
    try {
      fs.writeFileSync(fd, owner);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (e) {
    fs.unlinkSync(file);
    throw e;
  }
}

/**
 * One launch per content: the first caller owns the claim file, a later one is told what became of the first.
 * Returns a function that gives the claim back (only for a launch that certainly started nothing).
 */
async function claim(ctx, spec, again) {
  const { sub, dir, record: { name } } = spec;
  const digest = hash(spec.input.content);
  const resume = sub === "resume";
  const key = resume ? [sub, ctx.run_id, digest] : [sub, digest];
  const claims = path.join(stateDir(ctx), "claims");
  fs.mkdirSync(claims, { recursive: true, mode: 0o700 });
  const file = path.join(claims, hash(JSON.stringify([ctx.home, ctx.project, ...key])));
  const owner = JSON.stringify({ name, dir });
  const release = () => {
    if (readJson(file)?.dir === dir) fs.unlinkSync(file);
  };

  if (reserve(file, owner)) return release;
  const prior = readJson(file);
  if (!prior?.dir || !prior.name) refuse("launch_unknown", "Another launch is reserving this task. Check status before retrying.");
  const record = readJson(path.join(prior.dir, "launch.json"));
  const log = record?.log ?? path.join(prior.dir, "output.log");
  if (resume && (record?.run_id !== ctx.run_id || record.delivered !== digest)) {
    return unknown(ctx, prior.name, log, " Delivery of this follow-up is unconfirmed.");
  }
  const run = (await listRuns(ctx)).find((r) => (record?.run_id ? r.run_id === record.run_id : r.name === prior.name));
  if (!run) {
    if (record?.run_id) ctx.run_id = record.run_id;
    return unknown(ctx, prior.name, log);
  }
  if (again && run.state === "ended" && run.end_reason === "done") {
    // Serialize repeat requests and recheck ownership after the asynchronous status lookup.
    const next = file + ".next";
    if (!reserve(next, owner)) return unknown(ctx, prior.name, log);
    try {
      if (readJson(file)?.dir !== prior.dir) return unknown(ctx, prior.name, log);
      fs.renameSync(next, file);
      return release;
    } catch (e) {
      fs.unlinkSync(next);
      throw e;
    }
  }
  bind(ctx, run);
  if (run.state === "running") refuse("run_active", `This was already sent and ${run.run_id} is running.`, { next: ["Report its progress (references/status.md)."] });
  refuse("already_launched", `This was already sent: run ${run.run_id} is ${run.state}.`, { candidates: [brief(run)], next: ["Report that run, or continue it with launch.mjs resume.", "Only if the user wants the same work done again: --new-run."] });
}
/** Without the core receipt our child is the run itself: once it is gone and no run exists, nothing started. */
const startedNothing = (record) => !!record && !record.core && !!record.pid && !alive(record.pid);

function makeLaunchDir(dir) {
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}

// ---- operations ----

async function run(ctx, opts) {
  const input = readTask(opts["task-file"]);
  if (opts.team && opts.agent) refuse("usage", "--team and --agent exclude each other.");
  const place = await resolveProject(ctx, opts.project);
  const { members, lead, solo_default, review, solo_cross_runtime_required } = await readMembers(ctx);
  const candidates = members.map((m) => ({ agent: m.name, runtime: m.runtime }));
  if (opts.agent !== undefined && !members.some((m) => m.name === opts.agent)) refuse("agent_not_found", `"${opts.agent}" is not a member of project ${ctx.project}.`, { candidates });
  const agent = opts.team ? undefined : (opts.agent ?? solo_default ?? undefined);
  if (agent === undefined && !opts["allow-team"]) {
    refuse("team_consent_required", `Project ${ctx.project} would start its Team (${members.length} members), which costs much more than one agent.`, { candidates, next: ["Ask the user: one member (--agent <name>) or the whole Team (--allow-team)."] });
  }
  const task = await hostTask(withReviewPolicy(input, opts, agent), opts["task-file"], ctx, place, members, agent);
  if (agent && review.solo_pipeline && review.reviewer &&
      (opts["review-policy"] === "required" || solo_cross_runtime_required)) {
    const reviewer = members.find(m => m.name === review.reviewer);
    if (reviewer && reviewer.runtime === members.find(m => m.name === agent)?.runtime)
      refuse("config_invalid", "The selected Solo writer and pipeline reviewer share a runtime. Cross-runtime review is required.");
  }
  const who = agent === undefined ? ["--team"] : ["--agent", agent]; // always said out loud: a changed default cannot turn it into a Team
  const has = await requireOptions(ctx, "run", ["--project", "--task-file", "--name", who[0]]);
  const existing = await listRuns(ctx);
  const warnings = [...place.warnings, ...sectionWarnings(task.text), ...(await checkReady(ctx, members, agent))];

  const update = await beforeRun(ctx);
  if (typeof update === "string") warnings.push(update);
  else if (update?.changed) {
    // Nothing has been dispatched. Reload all modules in a clean process exactly once.
    ctx.handle.close();
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, process.argv.slice(1), {
        stdio: "inherit", env: { ...process.env, LYCEUM_SKILL_AUTO_UPDATE: "0" },
      });
      child.once("error", reject);
      child.once("exit", (code) => resolve(code ?? 1));
    }).then(code => process.exit(code));
  }
  const name = newName(task.text);
  if (existing.some((r) => r.name === name)) refuse("ambiguous_run", "Launch name already exists.");
  const dir = launchDir(ctx, name);
  const file = path.join(dir, "task.md");
  const spec = {
    sub: "run", args: ["-p", ctx.project, "--task-file", file, "--name", name, ...who], core: has.has("--detach") && has.has("--json"),
    dir, lead, file, input: task, record: { op: "run", name }, matches: (r) => r.name === name,
  };
  let ignoredBaseline;
  if (task.readOnly) {
    const { hostSnapshot } = await import("./intent-scope.mjs");
    try {
      ignoredBaseline = hostSnapshot(ctx.cwd);
    } catch {
      ignoredBaseline = null;
      warnings.push("No ignored-file baseline. Keep read-only delivery unknown.");
    }
  }
  return { ...(await start(ctx, spec, opts)), task_file: file, warnings, ignoredBaseline };
}
const hash = (content) => crypto.createHash("sha256").update(content).digest("hex");

async function resume(ctx, opts) {
  if (!opts.run) refuse("usage", "Name the run: --run <id or name>.");
  let follow = opts["task-file"] === undefined ? undefined : readTask(opts["task-file"]);
  const place = await resolveProject(ctx, opts.project);
  const before = findRun(ctx, await listRuns(ctx), opts.run);
  const id = before.run_id;
  if (before.state === "running") refuse("run_active", `Run ${id} is still running; it cannot take a follow-up now.`, { next: ["Report its progress (references/status.md) and send the follow-up when it has ended."] });
  if (before.state === "waiting") {
    refuse("waiting_answer", `Run ${id} waits for ${before.ask?.unanswered ?? "some"} answer(s)${before.ask?.path ? ` in ${before.ask.path}` : ""}.`, { next: ["Show the user the questions, write their answers into that file, then continue as in references/recovery.md."] });
  }
  const finished = before.state === "ended" && before.end_reason === "done";
  const retryReview = finished && !follow && before.solo_agent && before.review === "skipped" && before.review_retryable === true;
  if (retryReview && !opts["confirm-recover"]) refuse("needs_resume_confirmation", "Confirm recovery of this interrupted independent review before retrying.");
  if (finished && !follow && !retryReview) refuse("usage", `Run ${id} has finished; give the follow-up with --task-file.`);
  if (!finished && !opts["confirm-recover"]) {
    const quota = before.quota_due_at ? ` It waits for a quota reset at ${before.quota_due_at}.` : "";
    refuse("needs_resume_confirmation", `Run ${id} did not finish (${before.end_reason ?? before.state}).${quota}`, { next: ["Read why it stopped (references/recovery.md) and ask the user; if they agree, repeat with --confirm-recover."] });
  }
  if (!before.solo_agent && !opts["allow-team"]) refuse("team_consent_required", "This resumes the Team. Get consent before passing --allow-team.");
  const has = await requireOptions(ctx, "resume", ["--project", "--task-file"]);
  const { members, lead } = await readMembers(ctx);
  follow = await hostTask(withReviewPolicy(follow, opts, before.solo_agent), opts["task-file"], ctx, place, members, before.solo_agent);
  const warnings = [...place.warnings, ...(follow ? sectionWarnings(follow.text) : []), ...(await checkReady(ctx, members, before.solo_agent))];

  // The CLI takes a follow-up only for a finished run: an unfinished one is continued first, on its own.
  const deliver = finished && !!follow;
  const dir = path.join(launchDir(ctx, NAME.test(ctx.name ?? "") ? ctx.name : id), `resume-${crypto.randomBytes(4).toString("hex")}`);
  const args = [id, "-p", ctx.project];
  if (opts["selection-evidence"] !== undefined) {
    if (!has.has("--selection-evidence")) refuse("unsupported_cli", "This CLI cannot accept selection evidence.");
    if (!opts["confirm-recover"] || follow || !before.solo_agent || before.end_reason !== "paused" || opts.run !== id)
      refuse("usage", "Selection evidence requires confirmed recovery of the exact paused Solo run without a follow-up.");
    const file = path.resolve(opts["selection-evidence"]);
    if (fs.realpathSync(file) !== file || [ctx.home, place.dir, place.git_root].some(dir => dir && file.startsWith(fs.realpathSync(dir) + path.sep)))
      refuse("usage", "Use a private source outside the checkout and Home.");
    readTask(file);
    args.push("--selection-evidence", file);
  }
  if (opts["local-receipt"] !== undefined) {
    if (!opts["confirm-recover"] || follow || before.end_reason !== "lead_failed" || !opts["local-receipt"].startsWith(id + ":")) {
      refuse("usage", "Local reconciliation requires the exact stopped Solo run and separate confirmation, without a follow-up.");
    }
    args.push("--local-receipt", opts["local-receipt"]);
  }
  const file = path.join(dir, "followup.md");
  if (deliver) args.push("--task-file", file);
  const moved = (r) => r.run_id === id && (r.state !== before.state || r.ended_at !== before.ended_at || r.rounds !== before.rounds || (retryReview && r.review !== before.review));
  const approval = opts["approve-dependencies"];
  if (approval !== undefined) {
    if (!/^[0-9a-f]{64}$/.test(approval) || !opts["confirm-recover"] || follow || !before.solo_agent ||
        before.end_reason !== "paused" || opts.run !== id) refuse("usage", "Dependency approval requires the full paused Solo run ID without follow-up.");
    const preview = await cliJson(ctx, ["status", "--dependencies", "--task-id", id, "-p", ctx.project, "--json"]);
    if (preview?.schema !== "dependency-consent/1" || preview.project !== ctx.project || preview.run_id !== id ||
        preview.approved !== false || preview.token !== approval)
      refuse("usage", "Inspect the current dependency request again before approval.");
    args.push("--approve-dependencies", approval);
  }
  const spec = { sub: "resume", args, file, input: deliver ? follow : undefined, core: has.has("--detach") && has.has("--json"), dir, lead, record: { op: "resume", name: ctx.name ?? id }, matches: moved };
  const data = await start(ctx, spec, opts);
  const next = follow && !deliver ? ["The follow-up was NOT delivered: this only continues the unfinished work. When the run has ended with done, send the same resume command again without --confirm-recover."] : [];
  return { ...data, followup_delivered: deliver, next, warnings };
}

/** Words of three letters or more, numbers, and pairs of CJK characters. */
function tokens(text) {
  const out = new Set(text.toLowerCase().match(/[a-z][a-z0-9_]{2,}|\d+/g) ?? []);
  for (const [run] of text.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu)) for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2));
  return out;
}

async function match(ctx, opts) {
  const query = opts["query-file"] === undefined ? opts.query : readTask(opts["query-file"]).text;
  if ((opts.run === undefined) === (query === undefined)) refuse("usage", "Give either --run <id or name>, or --query <text> / --query-file <path>.");
  await resolveProject(ctx, opts.project);
  const runs = (await listRuns(ctx)).filter((r) => !r.tidy);
  const show = (r) => ({ ...brief(r), action: actionFor(r) });
  if (opts.run !== undefined) return { match: "exact", candidates: [show(findRun(ctx, runs, opts.run))] };

  const wanted = tokens(query);
  const shared = (r) => {
    const has = tokens(`${r.name ?? ""} ${r.task_summary ?? ""}`);
    // Against the shorter side: a long follow-up may name a short task, and the other way round.
    return [...wanted].filter((t) => has.has(t)).length / Math.max(1, Math.min(wanted.size, has.size));
  };
  const candidates = runs.map((r) => ({ r, score: shared(r) })).filter((c) => c.score >= 0.3).sort((a, b) => b.score - a.score).slice(0, 10).map((c) => show(c.r));
  if (candidates.length > 1) refuse("ambiguous_run", "Several earlier tasks could be meant.", { candidates, next: ["Ask the user which one, or whether this is a new task; start nothing before that."] });
  if (!candidates.length) return { match: "none", candidates };
  bind(ctx, candidates[0]);
  return { match: "likely", candidates, next: ["Tell the user which task this is taken for before continuing it."] };
}

async function reconcile(ctx, opts) {
  if (!opts.name || !NAME.test(opts.name)) refuse("usage", "Give the launch name: --name <name>.");
  const dir = launchDir(ctx, opts.name);
  const record = readJson(path.join(dir, "launch.json"));
  if (record && (record.home !== ctx.home || (opts.project && opts.project !== record.project))) refuse("ambiguous_project", "Use the original home and project to reconcile.");
  if (opts.project === undefined && record) ctx.project = record.project;
  else await resolveProject(ctx, opts.project);
  ctx.name = opts.name;
  const matching = (await listRuns(ctx)).filter((r) => r.name === opts.name);
  if (matching.length > 1) refuse("ambiguous_run", "Several runs share the name.", { candidates: matching.map(brief) });
  const [found] = matching;
  const log = record?.log ?? path.join(dir, "output.log");
  if (record?.run_id && found?.run_id !== record.run_id) {
    ctx.run_id = record.run_id;
    return unknown(ctx, opts.name, log);
  }
  if (found) {
    bind(ctx, found);
    return { ...brief(found), action: actionFor(found), ...(record ? { log } : {}), commands: { status: statusCommand(ctx) } };
  }
  if (!record) refuse("run_not_found", `No launch and no run is named "${opts.name}".`);
  if (startedNothing(record)) refuse("launch_failed", `"${opts.name}" ended without creating a run: ${clip(fs.readFileSync(log, "utf8").trim())}`, { next: ["Fix the cause; the task can then be sent again."] });
  return unknown(ctx, opts.name, log);
}

async function source(_ctx, opts) {
  if (!/^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/issues\/\d+$/.test(opts.issue ?? "")) refuse("usage", "Give an issue link: --issue https://github.com/<owner>/<repo>/issues/<number>.");
  const next = ["Tell the user the issue could not be read. Ask for its text or for access; do not guess its content or acceptance criteria."];
  let r;
  try {
    r = await exec("gh", ["issue", "view", opts.issue, "--json", "number,title,body,url,state,comments,updatedAt"], { timeout: 60_000 });
  } catch (e) {
    return refuse("source_unreadable", e.code === "ENOENT" ? "The GitHub CLI (gh) is not installed." : e.message, { next });
  }
  if (r.code !== 0) refuse("source_unreadable", `gh could not read ${opts.issue}: ${clip(r.stderr.trim())}`, { next });
  let issue;
  try {
    issue = JSON.parse(r.stdout);
  } catch {
    return refuse("source_unreadable", "gh gave no JSON for the issue.", { next });
  }
  const { number, title, body, url, state } = issue;
  const comments = (issue.comments ?? []).map((c) => c.body);
  return { number, title, body, url, state, updatedAt: issue.updatedAt, comments, states_acceptance: /acceptance criteria|驗收/i.test([body, ...comments].join("\n")) };
}

const text = { type: "string" };
const flag = { type: "boolean" };
const waiting = { "wait-ms": text, "poll-ms": text };
if (isMain(import.meta.url)) {
  await main("launch", {
    run: { options: { "task-file": text, "review-policy": text, "policy-source": text, agent: text, team: flag, "allow-team": flag, "new-run": flag, ...waiting }, action: run },
    resume: { options: { run: text, "approve-dependencies": text, "allow-team": flag, "task-file": text, "review-policy": text, "policy-source": text, "confirm-recover": flag, "local-receipt": text, "selection-evidence": text, "new-run": flag, ...waiting }, action: resume },
    match: { options: { run: text, query: text, "query-file": text }, action: match },
    reconcile: { options: { name: text }, action: reconcile },
    source: { options: { issue: text }, local: true, action: source },
  });
}
