import fs from "node:fs";
import path from "node:path";
import { criteriaFor } from "./solo-evidence-criteria.js";
import { enabledEvidencePolicy, refuseEvidence } from "./solo-evidence-admission.js";
import { absPath } from "./paths.js";

export const TASK_FILE_MAX = 1024 * 1024;
export const TASK_INLINE_MAX = 16 * 1024;

export interface PreparedTask {
  evidence?: boolean;
  source: "text" | "file";
  /** Original file path when source is "file". */
  sourcePath?: string;
  /** Read-only copy kept in the run dir. */
  copyPath: string;
  content: string;
  inline: boolean;
  bytes: number;
}

/** The `persona:` line of a task's leading `---` block (`none` turns the automatic persona choice off), if it has one. */
export function parseTaskPersona(content: string): string | undefined {
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  return block ? /^persona:[ \t]*([A-Za-z0-9_-]+)[ \t]*$/m.exec(block[1]!)?.[1] : undefined;
}

const READ_ONLY_TEXT = [
  /(?:唯讀|只讀)的?(?:任務|模式|分析|估算|評估|調查|查詢|盤點|審查)/,
  /^[ \t#>*-]*(?:唯讀|只讀)[ \t]*(?:[。，、,.;；:：]|$)/m,
  // Only a blanket ban: "do not edit foo.ts, edit bar.ts" is not a read-only task.
  /(?:勿|不要|不得|禁止|不可)(?:修|更)?改動?(?:任何)?(?:檔案?|程式碼)[ \t]*(?:[。，、,.;；)）]|$)/m,
  /\bread-only (?:task|analysis|estimate|investigation|review|audit)\b/i,
  /^[ \t#>*-]*read-only[ \t]*(?:[.,;:]|$)/im,
  /\b(?:do not|don't|never) (?:modify|edit|change) (?:any )?(?:files?|code)[ \t]*(?:[.,;)]|$)/im,
];

/** Whether the task itself says that nothing in the repository may change. The classifier's guess does not count. */
export function isReadOnlyTask(content: string): boolean {
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (block && /^(?:read_only:[ \t]*true|playbook:[ \t]*investigate)[ \t]*(?:#.*)?$/m.test(block[1]!)) return true;
  const body = block ? content.slice(block[0].length) : content;
  return READ_ONLY_TEXT.some((re) => re.test(body));
}

const CHANGE = String.raw`(?:\b(?:diffs?|PRs?|pull requests?|commits?|branch(?:es)?|patch(?:es)?)\b|差異|分支)`;
/** Once the run has done work, these can mean that work. In a first task they say nothing about a change that exists. */
const OWN_CHANGE = String.raw`(?:\bchang(?:es?|ed)\b|\bwhat you(?:'ve| have)? (?:did|done|made|wrote|written|built|fixed)\b|\byour (?:work|edits?|fix(?:es)?|implementation)\b|改動|變更|修改|剛才|剛剛)`;
/** What says there is no change, or bans making one. Removed before looking for a change the task does name. */
const noChange = (change: string): RegExp[] => {
  // "PR 12", "commit abc1234" and "branch feat/x" are a change to look at, whatever stands before them.
  const unnamed = String.raw`(?!\s*(?:#?\d|[0-9a-f]{7,40}\b|[\w.-]+/[\w.-]))`;
  const verb = String.raw`(?:(?:have|create|open|make|push|submit|raise|start)\s+|(?:建立|開啟|開|建|發|送|推送|提交|產生)\s*)?`;
  const which = String.raw`(?:(?:any|an?|open|existing|new|related)\s+|(?:任何|新的|新|相關的?)\s*)*`;
  const item = `${verb}${which}${change}${unnamed}`;
  const list = String.raw`${item}(?:(?:\s*,\s*${item})*\s*,?\s*(?:\bor\b|\bnor\b)\s*${item}|(?:\s*[、或和與及/]\s*${item})*)`;
  // "if there is no diff" and "有無 diff" do not say there is none.
  const certain = String.raw`(?<!(?:如果|若|假如|\bif\b|\bwhen\b|\bunless\b)[^。.;；\n]{0,16})(?<!有|不是|並非)`;
  const not = String.raw`(?:\b(?:no|without|do not|don't|never|must not)\s+|(?:沒有|没有|尚無|並無|無|不含|不涉及|不要|不得|禁止|不可|勿)\s*)`;
  return [
    new RegExp(`${certain}${not}${list}`, "gi"),
    new RegExp(String.raw`${change}\s*[:：]\s*(?:無|沒有|没有|none\b|n/a\b)`, "gi"),
  ];
};

/**
 * A read-only task that names no existing change (a PR, a commit, a diff): there is nothing a review skill could look at.
 * `afterWork`: the text is a follow-up, so the run's own work counts as a change it may name.
 */
export function hasNoDiff(content: string, afterWork = false): boolean {
  if (!isReadOnlyTask(content)) return false;
  const change = afterWork ? `(?:${CHANGE}|${OWN_CHANGE})` : CHANGE;
  // "Do not change any files" bans a change, it does not name one.
  const bans = afterWork ? READ_ONLY_TEXT.map((re) => new RegExp(re.source, `${re.flags}g`)) : [];
  return !new RegExp(change, "i").test([...bans, ...noChange(change)].reduce((text, re) => text.replace(re, " "), content));
}

/** Walks `text` outside quotes. A `#` after whitespace (or at the start) begins a YAML comment and ends the line; the pieces are the top-level comma-separated parts. */
function scanFlowList(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = "";
  for (const c of text) {
    if (quote) {
      if (c === quote) quote = "";
      cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === "#" && (cur === "" || /\s$/.test(cur))) break;
    else if (c === ",") {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out;
}

/** The `skills:` line of a task's leading `---` block: `[a, "b"]` or `a, b`, with an optional trailing comment. Names are looked up in the config's skill folders. */
export function parseTaskSkills(content: string): string[] {
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  const line = block ? /^skills:[ \t]*(.*)$/m.exec(block[1]!)?.[1] : undefined;
  if (line === undefined) return [];
  const parts = scanFlowList(line).map((n) => n.trim());
  if (parts[0]?.startsWith("[")) parts[0] = parts[0].slice(1).trim();
  const last = parts.length - 1;
  if (parts[last]?.endsWith("]")) parts[last] = parts[last]!.slice(0, -1).trim();
  return parts.map((n) => n.replace(/^(["'])(.*)\1$/, "$2")).filter(Boolean);
}

/**
 * What a task asks for besides its text: the original task's `persona:` and `skills:`, with every follow-up added in order.
 * The latest `persona:` line wins; skills accumulate (each name once). A follow-up with no front matter changes nothing.
 */
export function taskDirectives(original: string, followups: readonly string[] = []): { persona: string | undefined; skills: string[] } {
  const all = [original, ...followups];
  return {
    persona: all.map(parseTaskPersona).reduce<string | undefined>((acc, p) => p ?? acc, undefined),
    skills: [...new Set(all.flatMap(parseTaskSkills))],
  };
}

export function readTaskFile(file: string): string {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    throw new Error(`Task file not found: ${file}`);
  }
  if (!st.isFile()) throw new Error(`Task file is not a regular file: ${file}`);
  if (st.size === 0) throw new Error(`Task file is empty: ${file}`);
  if (st.size > TASK_FILE_MAX) {
    throw new Error(`Task file is ${st.size} bytes; the limit is ${TASK_FILE_MAX} (1 MB). Shorten it or split the work.`);
  }
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new Error(`Task file is not readable: ${file} (${(e as Error).message})`);
  }
  if (!text.trim()) throw new Error(`Task file is empty: ${file}`);
  return text;
}

/** Resolve CLI input into a task; never modifies the source file. */
export function prepareTask(opts: { text?: string; file?: string; cwd: string; runDir: string; evidenceChecks?: string[] }): PreparedTask {
  const hasText = opts.text !== undefined && opts.text.trim() !== "";
  if (hasText && opts.file) throw new Error('Give either a task text or --task-file, not both.');
  if (!hasText && !opts.file) throw new Error('No task given. Use `run "<task>"` or `run --task-file <path>`.');

  let content: string;
  let sourcePath: string | undefined;
  if (opts.file) {
    sourcePath = absPath(opts.file, opts.cwd);
    content = readTaskFile(sourcePath);
  } else {
    content = opts.text!.trim();
  }
  const policy = opts.evidenceChecks && enabledEvidencePolicy(content, opts.evidenceChecks);
  if (policy && opts.evidenceChecks) {
    if (!opts.file) {
      content = opts.text!;
      if (!enabledEvidencePolicy(content, opts.evidenceChecks)) throw Error("Invalid verify_done header");
    }
    criteriaFor([content], opts.evidenceChecks);
  } else refuseEvidence(content);
  const bytes = Buffer.byteLength(content);
  const copyPath = path.join(opts.runDir, "task.md");
  fs.mkdirSync(opts.runDir, { recursive: true });
  fs.writeFileSync(copyPath, (policy || content.endsWith("\n")) ? content : content + "\n", { mode: 0o444 });
  return {
    source: opts.file ? "file" : "text",
    ...(policy && { evidence: true }),
    sourcePath,
    copyPath,
    content,
    inline: bytes <= TASK_INLINE_MAX,
    bytes,
  };
}

/** First words of the dispatcher's pointer-only task body (cheap gate before an exact rebuild). */
export const TASK_POINTER_PREFIX = "The task is large (";

/** The mail subject of a user's task: its first non-empty line without Markdown heading marks. */
export function taskSubject(content: string): string {
  // A leading `---` block (persona:/skills:) is directives, not a title.
  const text = content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
  const first = text.split("\n").find((l) => l.trim()) ?? "Task";
  return first.replace(/^#+\s*/, "").replace(/\r$/, "").slice(0, 80);
}

export function taskMessageBody(task: PreparedTask): { subject: string; body: string } {
  const subject = taskSubject(task.content);
  if (task.inline) return { subject, body: task.content };
  return {
    subject,
    body:
      `${TASK_POINTER_PREFIX}${task.bytes} bytes), so it is not inlined here. Read it from \`${task.copyPath}\` before doing anything else.\n\n` +
      `First lines:\n\n${task.content.split("\n").slice(0, 10).join("\n")}\n`,
  };
}

const FOLLOWUP_HEAD = "## Goal\n";
const FOLLOWUP_ACCEPTANCE = "\n\n## Acceptance criteria\n";
const FOLLOWUP_UPSTREAM = "\n\n## Scope\nThis run's earlier work and files.\n\n## Upstream\nThe previous final report is in `";

/** The mail body that wraps a user's follow-up in the required task sections. */
export function followupMessageBody(f: { text: string; acceptance: string; taskFile: string; reportFile: string; handoffLine: string; hasSteps: boolean }): string {
  const progress = f.hasSteps
    ? "\n## Progress\nThe earlier checklist stays in the progress; your `## Steps` lists only this follow-up's steps, which are shown after it.\n"
    : "";
  return `${FOLLOWUP_HEAD}${f.text.trimEnd()}${FOLLOWUP_ACCEPTANCE}${f.acceptance}${FOLLOWUP_UPSTREAM}${f.reportFile}\`; the original task is in \`${f.taskFile}\`.${f.handoffLine}\n${progress}`;
}

/** The user's own text inside a `followupMessageBody`, or undefined when `body` is not one. */
export function followupText(body: string): string | undefined {
  // Last occurrences: the text itself may quote an earlier follow-up.
  const upstream = body.lastIndexOf(FOLLOWUP_UPSTREAM);
  const acceptance = upstream < 0 ? -1 : body.lastIndexOf(FOLLOWUP_ACCEPTANCE, upstream);
  return body.startsWith(FOLLOWUP_HEAD) && acceptance >= 0 ? body.slice(FOLLOWUP_HEAD.length, acceptance) : undefined;
}

/** Warn-only lint for task FILES: does it say how the work is checked? Headings only; fenced code does not count. */
export function lintTaskContent(content: string): string[] {
  const headings: string[] = [];
  let fence: string | undefined;
  for (const line of content.split(/\r?\n/)) {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (f) {
      const mark = f[1]![0]!;
      if (fence === undefined) fence = mark;
      else if (fence === mark) fence = undefined;
      continue;
    }
    if (fence !== undefined) continue;
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) headings.push(h[1]!.toLowerCase());
  }
  const has = (...words: string[]) => headings.some((h) => words.some((w) => h.includes(w)));
  const out: string[] = [];
  if (!has("acceptance", "驗收")) out.push("has no Acceptance criteria section: say how the work is checked, or the lead cannot tell when it is done. See docs/task-template.md.");
  if (!has("verification", "驗證")) out.push("has no Verification section: give the exact command(s) that must pass. See docs/task-template.md.");
  return out;
}
