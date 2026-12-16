import fs from "node:fs";
import path from "node:path";
import type { Invoker, WakeInput, WakeResult } from "../src/adapters/index.js";
import { parseRaw } from "../src/mailbox.js";
import { outboxDir } from "../src/policy.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, initGitRepo, makeEnv, withSections, write, type TestEnv } from "./helpers.js";

/** Shared by the solo reviewer run tests (spec 31): the two people of the plan, fe-member (implementer) and qa-member (reviewer). */

export const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };

/** The verdict reply a reviewer writes; `n` makes each one's text its own. */
export const verdictMail = (v: string, n: number) =>
  `---\nto: fe-member\ntype: reply\nsubject: review ${n}\nverdict: ${v}\n---\n\n${withSections("reply", `Finding ${n}: ${v} because of the login check.`)}\n`;
/** The implementer's done: the same bytes every time (Review Focus 3). */
export const doneMail = (outcome = "completed") => `---\ntype: done\nsubject: login page\noutcome: ${outcome}\n---\n\n${FULL_DONE}\n`;

/** The attempt outbox the reviewer's prompt names. */
export function reviewerOutbox(i: WakeInput): string {
  const m = /`([^`]*attempts[^`]*outbox)`/.exec(i.systemPrompt);
  if (!m) throw new Error("the reviewer prompt names no attempt outbox");
  return m[1]!;
}

/** A git repo (so the run gets worktrees) and the run "run-rev" of "build the login page". */
export function reviewSetup(opts: { feResume?: boolean; verify?: string; maxRounds?: number } = {}) {
  const env = makeEnv();
  initGitRepo(env.repo);
  if (opts.feResume) env.editProjectYaml((t) => t.replace("  fe-member:\n    can_message: [lead]", "  fe-member:\n    resume: true\n    can_message: [lead]"));
  if (opts.maxRounds) env.editProjectYaml((t) => t.replace("max_rounds: 0", `max_rounds: ${opts.maxRounds}`));
  if (opts.verify) env.editProjectYaml((t) => `${t}\nverify:\n  max_rejections: 2\n  commands:\n    - { name: test, run: ${JSON.stringify(opts.verify)} }\n`);
  const project = env.project();
  const runDir = path.join(project.paths.runs, "run-rev");
  const task = prepareTask({ text: "build the login page", cwd: env.root, runDir });
  return { env, project, runDir, task };
}

export interface Script {
  /** What the implementer does on its n-th wake (1-based); default: change a file and send a completed done. */
  impl?: (i: WakeInput, n: number) => void;
  /** The verdict of the reviewer's n-th wake; undefined writes nothing. */
  review?: (n: number, i: WakeInput) => string | undefined;
}

/** A fake invoker that plays both people. Its counters live across a crash and the resume, like the agents themselves. */
export function scripted(env: TestEnv, s: Script) {
  const woken: string[] = [];
  const implInputs: WakeInput[] = [];
  const reviewInputs: WakeInput[] = [];
  const invoker: Invoker = async (i) => {
    woken.push(i.agent.name);
    if (i.agent.name === "fe-member") {
      implInputs.push(i);
      const n = implInputs.length;
      if (s.impl) s.impl(i, n);
      else {
        write(path.join(i.workspace?.dir ?? env.repo, "src", "login.ts"), `export const v = ${n};\n`);
        write(path.join(outboxDir(i.project, "fe-member"), "done.md"), doneMail());
      }
      return { ...OK, sessionId: "impl-session" };
    }
    reviewInputs.push(i);
    const v = s.review?.(reviewInputs.length, i);
    if (v) write(path.join(reviewerOutbox(i), "verdict.md"), verdictMail(v, reviewInputs.length));
    return OK;
  };
  return { invoker, woken, implInputs, reviewInputs };
}

/** Every mail an agent got, read or not, parsed. */
export function inboxOf(runDir: string, agent: string): { meta: Record<string, unknown>; body: string; name: string }[] {
  const dir = path.join(runDir, "mail", "inbox", agent);
  const out: { meta: Record<string, unknown>; body: string; name: string }[] = [];
  for (const d of [dir, path.join(dir, "read")]) {
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d).filter((x) => x.endsWith(".md"))) {
      const p = parseRaw(fs.readFileSync(path.join(d, f), "utf8"));
      out.push({ meta: p.data, body: p.body, name: f });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The route journal's planned deliveries to `to`, by source key. */
export function journalIntents(runDir: string, to: string): string[] {
  const file = path.join(runDir, "mail", "journal.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { t: string; source: string; to: string })
    .filter((j) => j.t === "intent" && j.to === to)
    .map((j) => j.source);
}
