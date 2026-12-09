import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import type { Invoker, WakeResult } from "../src/adapters/index.js";
import { runTeam } from "../src/dispatcher.js";
import { readMessage } from "../src/mailbox.js";
import { outboxDir } from "../src/policy.js";
import type { ResolvedProject } from "../src/config.js";
import { buildStatusReport, formatStatusReport } from "../src/status.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, initGitRepo, makeEnv, REPLY_BODY, TASK_BODY, write, type TestEnv } from "./helpers.js";

/**
 * Byte baseline for runs that do not use `--reviewer` (plan 2026-12-07 slice 0).
 * Later slices must not refresh these snapshots to absorb a product change.
 *
 * Normalized only where the fixture confirms the value changes between runs:
 * temp root `<ROOT>` (and its realpath), ISO times and compact filename stamps
 * `<ts>`, `<stamp>-<32 hex>` ids `<runN>`, and `duration_ms`. Message ids that
 * are not listed in `keepIds` become `M1`… in journal order, then mail absent
 * from the journal sorted by to, from, type, subject, body. The same id always
 * maps to the same placeholder. In a YAML front-matter block, an `id`, `thread` or
 * `reply_to` value from that set must already be the canonical spelling: bare when
 * `YAML.parse` of the bare id returns a string, otherwise `JSON.stringify` of the bare id.
 * Any other spelling throws. A canonical value is rewritten to the bare id, then that
 * bare token becomes `M<n>`. An id in `keepIds` is not replaced.
 * CR is written as `<CR>` before any snapshot matcher, because Vitest's serializer turns
 * CRLF into LF.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.ts");
const tsx = path.join(here, "..", "node_modules", ".bin", "tsx");
const fake = path.join(here, "fixtures", "runtime", "fake-claude.mjs");

/** Outbox file the ordinary team member writes. Name, bytes, sender and mtime are fixed so the routed id is a baseline constant. */
const FINISHED_NAME = "finished.md";
const FINISHED_WHEN = new Date("2020-01-02T03:04:05.000Z");
const FINISHED_SUBJECT = "login story is implemented";
/** Id the unchanged product delivers for that file: filename, frontmatter `id` and `thread`. */
const FINISHED_REPLY_ID = "d384dbe8";

let env: TestEnv | undefined;
afterEach(() => env?.cleanup());

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };
const RUN = "run-bytes";

function scratch(): TestEnv {
  const next = makeEnv();
  initGitRepo(next.repo);
  return next;
}

function taskMail(to: string, subject: string): string {
  return `---\nto: ${to}\ntype: task\nsubject: ${subject}\n---\n\n${TASK_BODY}\n`;
}

function replyMail(to: string, subject: string): string {
  return `---\nto: ${to}\ntype: reply\nsubject: ${subject}\n---\n\n${REPLY_BODY}\n`;
}

function doneMail(to: string): string {
  return `---\nto: ${to}\ntype: done\nsubject: all done\noutcome: completed\n---\n\n${FULL_DONE}\n`;
}

function send(project: ResolvedProject, from: string, file: string, text: string): void {
  write(path.join(outboxDir(project, from), file), text);
}

interface MailRec {
  id: string;
  to: string;
  from: string;
  type: string;
  subject: string;
  body: string;
}

function walkMd(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const stack = [dir];
  let cur = stack.pop();
  while (cur) {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const abs = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(abs);
      else if (ent.isFile() && ent.name.endsWith(".md")) out.push(abs);
    }
    cur = stack.pop();
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

function inboxRecords(runDir: string): MailRec[] {
  const root = path.join(runDir, "mail", "inbox");
  const recs: MailRec[] = [];
  for (const file of walkMd(root)) {
    const msg = readMessage(file);
    recs.push({
      id: msg.meta.id,
      to: msg.meta.to,
      from: msg.meta.from,
      type: msg.meta.type,
      subject: msg.meta.subject,
      body: msg.body,
    });
  }
  return recs;
}

function journalMessageIds(runDir: string): string[] {
  const file = path.join(runDir, "mail", "journal.jsonl");
  const messages: string[] = [];
  const seen = new Set<string>();
  if (!fs.existsSync(file)) return messages;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let row: { t?: string; msg_id?: string };
    try {
      row = JSON.parse(line) as { t?: string; msg_id?: string };
    } catch {
      continue;
    }
    if (row.t !== "intent" || !row.msg_id || seen.has(row.msg_id)) continue;
    seen.add(row.msg_id);
    messages.push(row.msg_id);
  }
  return messages;
}

/** Replace a bare `token` with `place`. A surrounding quote is not part of the match. */
function replaceToken(text: string, token: string, place: string): string {
  const q = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`(?<![0-9a-fA-F])${q}(?![0-9a-fA-F])`, "g"), place);
}

const MESSAGE_ID_FIELD = /^(id|thread|reply_to): (.*)$/gm;

function bareId(raw: string): string {
  return raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
}

/** Spelling `YAML.stringify` must emit for `bare`, computed with the yaml parser rather than the product serializer. */
function canonicalIdSpelling(bare: string): string {
  return typeof YAML.parse(bare) === "string" ? bare : JSON.stringify(bare);
}

/** Throw when an id field's raw spelling is not canonical, and rewrite a canonical value to the bare id. */
function rewriteIdFields(text: string, ids: ReadonlySet<string>): string {
  return text.replace(MESSAGE_ID_FIELD, (line, field: string, raw: string) => {
    const bare = bareId(raw);
    if (!ids.has(bare)) return line;
    const canonical = canonicalIdSpelling(bare);
    if (raw !== canonical) throw new Error(`YAML id spelling mismatch: ${field}: ${raw} (expected ${canonical})`);
    return `${field}: ${bare}`;
  });
}

/**
 * Same field step as `rewriteIdFields`, limited to a closed block of `key: value` lines
 * between `---` delimiters. Prompt text repeats `id:` and `thread:` outside those blocks
 * (`src/prompt.ts`), and a markdown `---` is not a block of keys.
 */
function rewriteFrontMatterIds(text: string, ids: ReadonlySet<string>): string {
  const lines = text.split("\n");
  const keyLine = /^[A-Za-z0-9_]+: /;
  let i = 0;
  while (i < lines.length) {
    if (lines[i] !== "---") {
      i += 1;
      continue;
    }
    let j = i + 1;
    let keyed = false;
    let closed = false;
    while (j < lines.length) {
      const line = lines[j] ?? "";
      if (line === "---") {
        closed = true;
        break;
      }
      if (line !== "" && !keyLine.test(line)) {
        keyed = false;
        break;
      }
      if (line !== "") keyed = true;
      j += 1;
    }
    if (!closed || !keyed) {
      i += 1;
      continue;
    }
    for (let k = i + 1; k < j; k += 1) lines[k] = rewriteIdFields(lines[k] ?? "", ids);
    i = j + 1;
  }
  return lines.join("\n");
}

function replaceBareIds(text: string, ids: readonly string[]): string {
  let out = text;
  ids.forEach((id, n) => {
    out = replaceToken(out, id, `M${n + 1}`);
  });
  return out;
}

/** Field spelling on every id line in `text`, then bare-token replacement. The direct checks call this. */
function normalizeMessageIds(text: string, ids: readonly string[]): string {
  return replaceBareIds(rewriteIdFields(text, new Set(ids)), ids);
}

function normalize(text: string, root: string, runDir: string, keepIds: readonly string[] = []): string {
  const keep = new Set(keepIds);
  const prefixes = [root];
  try {
    const real = fs.realpathSync(root);
    if (real !== root) prefixes.push(real);
  } catch {
    /* root is the temp directory makeEnv just created */
  }
  prefixes.sort((a, b) => b.length - a.length);
  let out = text.replaceAll("\r", "<CR>");
  for (const p of prefixes) out = out.split(p).join("<ROOT>");

  const runs = new Map<string, string>();
  out = out.replace(/\d{8}T\d{9}Z-[0-9a-f]{32}/g, (s) => {
    const hit = runs.get(s);
    if (hit) return hit;
    const place = `<run${runs.size + 1}>`;
    runs.set(s, place);
    return place;
  });

  const messages = journalMessageIds(runDir);
  const seen = new Set(messages);
  const extras = inboxRecords(runDir)
    .filter((r) => !seen.has(r.id) && !keep.has(r.id))
    .sort((a, b) => a.to.localeCompare(b.to) || a.from.localeCompare(b.from) || a.type.localeCompare(b.type) || a.subject.localeCompare(b.subject) || a.body.localeCompare(b.body));
  const ids = messages.filter((id) => !keep.has(id)).concat(extras.map((rec) => rec.id));
  out = rewriteFrontMatterIds(out, new Set(ids));
  out = replaceBareIds(out, ids);

  out = out.replace(/\d{8}T\d{9}Z/g, "<ts>");
  out = out.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<ts>");
  out = out.replace(/"duration_ms": \d+/g, '"duration_ms": 0');
  return out;
}

/** Real CLI process. Stdout and stderr are the raw strings from the child, including their trailing newlines. */
function cliSync(home: TestEnv, args: string[], script?: { calls: { agent: string; result?: string }[] }): { code: number | null; out: string; err: string } {
  const bin = path.join(home.root, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const claude = path.join(bin, "claude");
  if (!fs.existsSync(claude)) fs.writeFileSync(claude, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  const vars: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
  if (script) {
    const scriptFile = path.join(home.root, "script.json");
    fs.writeFileSync(scriptFile, JSON.stringify(script));
    vars.FAKE_SCRIPT = scriptFile;
  }
  const r = spawnSync(tsx, [cli, "--home", home.home, ...args], { encoding: "utf8", env: vars, cwd: home.repo, stdio: ["ignore", "pipe", "pipe"] });
  if (r.error) throw r.error;
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

function renderInbox(runDir: string): string {
  const root = path.join(runDir, "mail", "inbox");
  const files = walkMd(root);
  const blocks = files.map((file) => `--- ${path.relative(runDir, file)} ---\n${fs.readFileSync(file, "utf8")}`);
  return `files: ${files.length}\n${blocks.join("\n")}`;
}

function teamRows(project: ResolvedProject): string {
  const text = formatStatusReport(buildStatusReport(project), Date.now(), false);
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.startsWith("成員"));
  if (start < 0) throw new Error("status team table is missing from formatStatusReport");
  const rows: string[] = [];
  for (let i = start; i < lines.length; i += 1) {
    if (i > start && lines[i] === "") break;
    rows.push(lines[i] ?? "");
  }
  return `${rows.join("\n")}\n`;
}

async function runSolo(home: TestEnv): Promise<{ runDir: string; system: string; user: string }> {
  const project = home.project();
  const runDir = path.join(project.paths.runs, RUN);
  const task = prepareTask({ text: "clarify the login story", cwd: home.root, runDir });
  let system = "";
  let user = "";
  const invoker: Invoker = async (i) => {
    system = i.systemPrompt;
    user = i.userPrompt;
    send(i.project, "fe-member", "all-done.md", doneMail("fe-member"));
    return OK;
  };
  const summary = await runTeam({ project, task, runDir, soloAgent: "fe-member", invoker, log: () => {} });
  expect(summary.endReason).toBe("done");
  expect(summary.outcome).toBe("completed");
  return { runDir, system, user };
}

async function runOrdinaryTeam(home: TestEnv): Promise<string> {
  const project = home.project();
  const runDir = path.join(project.paths.runs, RUN);
  const task = prepareTask({ text: "clarify the login story", cwd: home.root, runDir });
  let leadWakes = 0;
  const invoker: Invoker = async (i) => {
    if (i.agent.name === "lead") {
      leadWakes += 1;
      if (leadWakes === 1) send(i.project, "lead", "job.md", taskMail("fe-member", "implement the login story"));
      else send(i.project, "lead", "all-done.md", doneMail("lead"));
    } else if (i.agent.name === "fe-member") {
      const file = path.join(outboxDir(i.project, "fe-member"), FINISHED_NAME);
      write(file, replyMail("lead", FINISHED_SUBJECT));
      fs.utimesSync(file, FINISHED_WHEN, FINISHED_WHEN);
    }
    return OK;
  };
  const summary = await runTeam({ project, task, runDir, invoker, log: () => {} });
  expect(summary.endReason).toBe("done");
  expect(summary.outcome).toBe("completed");
  return runDir;
}

describe("solo review byte baseline", () => {
  it("bytes: a quoted number-like id normalizes to a bare placeholder", () => {
    expect(normalizeMessageIds('id: "12345678"\n', ["12345678"])).toBe("id: M1\n");
  });

  it("bytes: a quoted plain-scalar id is a spelling mismatch", () => {
    expect(() => normalizeMessageIds('id: "a1b2c3"\n', ["a1b2c3"])).toThrow('YAML id spelling mismatch: id: "a1b2c3" (expected a1b2c3)');
  });

  it("bytes: solo run without reviewer — inbox files, system prompt, user prompt", async () => {
    const home = scratch();
    env = home;
    const { runDir, system, user } = await runSolo(home);
    const text = normalize(`inbox\n${renderInbox(runDir)}\n\nsystem\n${system}\n\nuser\n${user}\n`, home.root, runDir);
    expect(text).toMatchInlineSnapshot(`
      "inbox
      files: 1
      --- mail/inbox/fe-member/read/<ts>-user-M1.md ---
      ---
      id: M1
      from: user
      to: fe-member
      thread: M1
      type: task
      subject: clarify the login story
      created: <ts>
      run_id: run-bytes
      ---

      clarify the login story


      system
      # Frontend member

      You implement frontend work assigned by the lead: components, pages, styling, client-side logic.

      - Read the lead's message carefully and restate the acceptance criteria to yourself before editing.
      - Keep changes small and focused; run the project's own checks (lint, type-check, tests) when they exist.
      - When the task says \`playbook: investigate\` or \`read_only: true\`, do not edit the repo.
      - Fill the standard reply headings: list changed files under Changes, how you checked them under Verification, and note anything unfinished or risky.

      ---

      # Solo protocol (injected by agent-lyceum)

      You are **fe-member**, working alone: there is no team, no lead and nobody to mail, and you cannot ask the user questions. You work in \`<ROOT>/home/projects/demo/worktrees/run-bytes/fe-member\`.

      ## Finishing
      When the job is finished, create a Markdown file (any name ending in \`.md\`) directly inside \`<ROOT>/home/projects/demo/runs/run-bytes/mail/outbox/fe-member\` with this exact shape:

      \`\`\`
      ---
      type: done
      subject: <short subject>
      outcome: completed|partial|blocked|failed
      ---

      ## Result
      ## Files
      ## Verification
      ## Not done
      \`\`\`

      That ends the run. \`## Result\` is the actual deliverable or conclusion (not just "done"), \`## Files\` the paths you created or changed, \`## Verification\` what you ran or checked and what it showed, \`## Decisions\` the choices you made that the task did not specify and the assumptions you relied on (or \`None\`). Hold one \`### <short decision title>\` block per decision, each with the labelled lines \`**Context:**\` (why a choice was needed), \`**Decision:**\` (what was chosen), \`**Alternatives:**\` (what was rejected and why) and \`**Consequences:**\` (what follows from the choice: trade-offs, things to watch); leave follow-ups to \`## Not done\`, \`## Not done\` anything skipped or unverified (or \`None\`). Only \`completed\` means success and it needs all five headings; it should also carry \`## Spot-check\` (which sources you re-opened and what they showed) and \`## Quiz\` (questions the user should be able to answer if they read your work), which are not enforced but flagged when missing; if work remains or is blocked say \`partial\`/\`blocked\`/\`failed\` (those need only \`## Result\` and \`## Not done\`). A summary in your reply text is never delivered: without a \`done\` mail the run ends as idle with no report. Add the frontmatter line \`open_pr: true\` to \`done\` only when the user's task explicitly asks for a pull request; otherwise leave it out. It only has an effect when the run ends \`completed\` with changes on its own branch, and agent-lyceum (not you) then pushes the branch and opens the pull request. Keep agent and role names out of the report, because it becomes the pull request description.

      ## Handoff for follow-ups
      This task may be reopened later with a follow-up request, and the agents woken then start with fresh sessions. Before you send \`done\`, write what they need to carry on into \`<ROOT>/home/projects/demo/task-memory/run-bytes/_shared\`: keep a \`MEMORY.md\` index there (one line per entry, pointing at a file) and record the decisions made and why, the interfaces agreed, the current state, what is left and what to do next, and the pitfalls met. Your teammates can read this folder but cannot write it; if a report from a teammate holds something worth keeping, add it yourself. Only the index is shown in prompts, and only the first 8 KB of it, so keep it short. These notes are about this task only; lessons that outlive it belong in your project or global memory.

      ## Memory
      - global (all projects): \`<ROOT>/home/agents/fe-member/memory\`
      - task (this task only, isolated): \`<ROOT>/home/projects/demo/task-memory/run-bytes/fe-member\`
      Keep a \`MEMORY.md\` index in each memory directory (one line per entry, pointing at a file). Its contents are shown in your prompt on every wake-up. You may also write \`<ROOT>/home/projects/demo/agents/fe-member/\`.
      Use memory only for durable lessons that stay true across tasks; never record task-specific details there.

      ## Proposals
      You cannot write the project's decisions or lessons. When you learn something that stays true across tasks and would change how the next run should work, write it as a proposal: one Markdown file \`bytes-<slug>.md\` in \`<ROOT>/home/projects/demo/proposals/lessons/\` or \`<ROOT>/home/projects/demo/proposals/decisions/\`. The prefix \`bytes\` is fixed for this run (never derive another one); the slug uses only lowercase letters, digits and \`-\`.
      Start the file with \`status: proposed\`, \`date\`, \`title\`, \`proposed_by\`, \`run\` and at least one \`evidence\` entry. Each entry is a mapping with exactly one key, never a bare string: \`- path: src/a.ts:42 @ <commit sha>\`, \`- commit: <sha>\`, \`- mail: <id or subject>\` or \`- output: <command and its key output>\`. Put \`repo\` when the evidence is in a different repository than the project. Quote any YAML value that contains \`: \`. Write the facts you observed first, then your guess about the cause, and mark it as a guess.
      Never edit an existing proposal of another run, and never set \`status\` to anything but \`proposed\`. The lead decides.
      Where things go: a proposal is for lessons and decisions that outlive this task; the handoff notes are for the state, next steps and pitfalls of this task only; your memory is for habits that matter to you alone.

      ## Rules
      - The shared team context is in \`<ROOT>/home/projects/demo/shared/common/COMMON.md\` (read-only). Project records are decisions in \`<ROOT>/home/projects/demo/shared/common/records/decisions/\` and lessons in \`<ROOT>/home/projects/demo/shared/common/records/lessons/\`. The file name without \`.md\` is the entry id (lowercase letters, digits, \`-\`). Each file starts with YAML frontmatter between \`---\` lines: \`status: active|superseded\`, \`date: YYYY-MM-DD\`, \`title: <one line>\`, optionally \`run: <run id>\` and \`supersedes: [<ids of entries of the same kind>]\`; a lesson's body is the lesson and its reason. A decision record's body uses the sections \`## Context\`, \`## Decision\`, \`## Alternatives\`, \`## Consequences\`. Prompts show only effective-active entries (\`status: active\` and not named in another entry's \`supersedes\`), newest first, up to 12 KB per kind, and list what does not fit as one line each. When an entry becomes outdated, mark it \`status: superseded\` or name it in a new entry's \`supersedes\`. Both are read-only.
      - You may write your project agent directory \`<ROOT>/home/projects/demo/agents/fe-member/\`. Creating \`AGENT.md\` there makes it this project's persona on the next run; the global persona file stays read-only.
      - Never edit another agent's AGENT.md, a global \`AGENT.md\`, or the repository's own \`CLAUDE.md\`/\`AGENTS.md\`.
      - Never touch another agent's memory, inbox or outbox, or the configuration files of agent-lyceum (\`project.yaml\`, \`team.yaml\`, \`runs/\`).
      - If you open a pull request, end its description with a line saying it was opened by agent-lyceum (e.g. \`🤖 Opened by agent-lyceum\`). Do not name any agent or role in it.
      - Never start a server, daemon or watcher (pm2, \`serve\`, \`dev\`, \`--watch\`) in the foreground of a command, and never leave one running. Run it in the background, bound every such command with \`timeout 60\`, stop what you started before you finish, and if it cannot start (e.g. a sandbox denies binding a port) report that as unverified instead of retrying.

      user
      <shared_context source="COMMON.md">
      # demo — shared team context

      (The lead maintains this file. Goal, architecture decisions, conventions. Keep it under 8 KB.)
      </shared_context>

      <memory scope="global" dir="<ROOT>/home/agents/fe-member/memory" index="MEMORY.md">
      (no MEMORY.md yet — create one when you have something worth keeping)
      </memory>

      <memory scope="task" dir="<ROOT>/home/projects/demo/task-memory/run-bytes/fe-member" index="MEMORY.md">
      (no MEMORY.md yet — create one when you have something worth keeping)
      </memory>

      <messages count="1">
      <message>
      id: M1
      from: user
      type: task
      thread: M1
      subject: clarify the login story

      clarify the login story
      </message>
      </messages>
      "
    `);
  }, 30_000);

  it("bytes: team run — inbox files and status team rows", async () => {
    const home = scratch();
    env = home;
    const runDir = await runOrdinaryTeam(home);
    const hits = walkMd(path.join(runDir, "mail", "inbox")).flatMap((file) => {
      const msg = readMessage(file);
      if (msg.meta.from !== "fe-member" || msg.meta.subject !== FINISHED_SUBJECT) return [];
      return [{ file, raw: fs.readFileSync(file, "utf8"), meta: msg.meta }];
    });
    expect(hits).toHaveLength(1);
    const reply = hits[0];
    if (!reply) throw new Error("finished.md was not delivered");
    expect(path.basename(reply.file)).toMatch(new RegExp(`^\\d{8}T\\d{9}Z-fe-member-${FINISHED_REPLY_ID}\\.md$`));
    expect(reply.meta.id).toBe(FINISHED_REPLY_ID);
    expect(reply.meta.thread).toBe(FINISHED_REPLY_ID);
    expect(reply.meta.from).toBe("fe-member");
    expect(reply.raw).toContain(`id: ${FINISHED_REPLY_ID}\n`);
    expect(reply.raw).toContain(`thread: ${FINISHED_REPLY_ID}\n`);
    expect(normalize("kept\r\n", home.root, runDir, [FINISHED_REPLY_ID])).toBe("kept<CR>\n");
    const text = normalize(`inbox\n${renderInbox(runDir)}\n\nteam rows\n${teamRows(home.project())}`, home.root, runDir, [FINISHED_REPLY_ID]);
    expect(text).toMatchInlineSnapshot(`
      "inbox
      files: 3
      --- mail/inbox/fe-member/read/<ts>-lead-M1.md ---
      ---
      id: M1
      from: lead
      to: fe-member
      thread: M1
      type: task
      subject: implement the login story
      created: <ts>
      run_id: run-bytes
      ---

      ## Goal
      x
      ## Acceptance criteria
      - \`npm test\`
      ## Scope
      None
      ## Upstream
      None

      --- mail/inbox/lead/read/<ts>-user-M2.md ---
      ---
      id: M2
      from: user
      to: lead
      thread: M2
      type: task
      subject: clarify the login story
      created: <ts>
      run_id: run-bytes
      ---

      clarify the login story

      --- mail/inbox/lead/read/<ts>-fe-member-d384dbe8.md ---
      ---
      id: d384dbe8
      from: fe-member
      to: lead
      thread: d384dbe8
      type: reply
      subject: login story is implemented
      created: <ts>
      run_id: run-bytes
      ---

      ## Changes
      None
      ## Verification
      None
      ## Open items
      None
      ## Risks
      None


      team rows
      成員         執行環境     未讀  上次喚醒
      -----------  -----------  ----  -----------------------------
      lead (lead)  claude-code  0     成功 <ts>
      fe-member    claude-code  0     成功 <ts>
      qa-member    claude-code  0     -
      "
    `);
  }, 30_000);

  it("bytes: call (non-review) — stdout answer, trailing newline, result file, inbox", () => {
    const home = scratch();
    env = home;
    const answer = "it is a demo repo";
    const r = cliSync(home, ["call", "fe-member", "what is in this repo?", "--dir", home.repo], { calls: [{ agent: "fe-member", result: answer }] });
    expect(r.code).toBe(0);
    expect(r.out).toBe(`${answer}\n`);
    const marked = /^Call (\S+): (\S+)$/m.exec(r.err);
    if (!marked) throw new Error(`call diagnostic is missing from stderr:\n${r.err}`);
    const callDir = marked[2];
    if (!callDir) throw new Error("call diagnostic has no directory");
    expect(fs.readFileSync(path.join(callDir, "result.md"), "utf8")).toBe(`${answer}\n`);
    expect(renderInbox(callDir)).toBe("files: 0\n");
    expect(normalize(`stderr:\n${r.err}`, home.root, callDir)).toBe("stderr:\nCalling fe-member in <ROOT>/repo (call <run1>)\nCall <run1>: <ROOT>/home/calls/<run1>\n");
  }, 60_000);

  it("bytes: status --json without reviewer", async () => {
    const home = scratch();
    env = home;
    await runSolo(home);
    const r = cliSync(home, ["status", "--json", "-p", "demo"]);
    expect(r.code).toBe(0);
    const indented = "{\n  \"schema_version\": ";
    expect(r.out.slice(0, indented.length)).toBe(indented);
    expect(r.out.endsWith("}\n")).toBe(true);
    expect(normalize(r.out, home.root, path.join(home.project().paths.runs, RUN))).toMatchInlineSnapshot(`
      "{
        "schema_version": 1,
        "project": {
          "name": "demo",
          "dir": "<ROOT>/repo",
          "lead": "lead"
        },
        "agents": [
          {
            "name": "lead",
            "runtime": "claude-code",
            "lead": true,
            "unread": 0,
            "can_message": [
              "fe-member",
              "qa-member"
            ]
          },
          {
            "name": "fe-member",
            "runtime": "claude-code",
            "lead": false,
            "unread": 0,
            "can_message": [
              "lead"
            ],
            "last_wake": {
              "at": "<ts>",
              "ok": true
            }
          },
          {
            "name": "qa-member",
            "runtime": "claude-code",
            "lead": false,
            "unread": 0,
            "can_message": [
              "lead"
            ]
          }
        ],
        "run": {
          "run_id": "run-bytes",
          "dir": "<ROOT>/home/projects/demo/runs/run-bytes",
          "state": "ended",
          "live": false,
          "end_reason": "done",
          "outcome": "completed",
          "outcome_verified": true,
          "verification": "npm test: passed",
          "started_at": "<ts>",
          "ended_at": "<ts>",
          "rounds": 1,
          "max_rounds": 0,
          "output_tokens": 0,
          "cache_read_tokens": 0,
          "cache_write_tokens": 0,
          "task_source": "text",
          "task_summary": "clarify the login story",
          "current_step": null,
          "active": {},
          "queue": [],
          "wakes": [
            {
              "round": 1,
              "agent": "fe-member",
              "at": "<ts>",
              "duration_ms": 0,
              "ok": true,
              "handling": [
                {
                  "from": "user",
                  "type": "task",
                  "subject": "clarify the login story",
                  "brief": "clarify the login story",
                  "digest": [
                    {
                      "label": "摘要",
                      "lines": [
                        "clarify the login story"
                      ]
                    }
                  ]
                }
              ],
              "sent": [
                {
                  "to": "(done)",
                  "type": "done",
                  "subject": "all done"
                }
              ]
            }
          ],
          "notes": [
            "shared-not-updated: the lead did not write handoff notes (<ROOT>/home/projects/demo/task-memory/run-bytes/_shared/MEMORY.md) in this segment, so a follow-up will start without handoff notes."
          ],
          "blocked_integrations": [],
          "result_path": "<ROOT>/home/projects/demo/runs/run-bytes/result.md",
          "result_head": [
            "# all done",
            "**Outcome:** completed",
            "> [agent-lyceum] Format warning: this report has no \`## Spot-check\`, \`## Quiz\` section (advisory; the report was accepted).",
            "## Result"
          ],
          "mail_layout": "run",
          "workspace_mode": "worktree",
          "last_wake": {
            "fe-member": {
              "at": "<ts>",
              "ok": true
            }
          }
        }
      }
      "
    `);
  }, 60_000);
});
