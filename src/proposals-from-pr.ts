import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Invoker } from "./adapters/index.js";
import type { ResolvedProject } from "./config.js";
import { atomicWrite } from "./fs-util.js";
import { tidyStamp, tidyWorkDir, wakeWithRollback } from "./memory-tidy.js";
import { memoryDirs, proposalsDir, recordsDir } from "./policy.js";
import { buildFromPrPrompts } from "./prompt.js";
import { checkFromPrOutcome, earliestCommitCutoff, parseGitHubOrigin, prCommentsFile, readPrCommentState, recordIdOf, selectCandidates, treeFingerprint, type PrCandidate, type PrCommentState } from "./pr-comments.js";
import { recordsOverBudget } from "./records.js";
import { git } from "./worktree.js";

export interface FromPrOptions {
  project: ResolvedProject;
  pull: number;
  dryRun?: boolean;
  /** `gh api` arguments in, stdout/stderr out. Tests pass this; the command uses the real `gh`. */
  gh?: (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  /** Replaces `git remote get-url origin`. */
  originUrl?: string;
  invoker?: Invoker;
  signal?: AbortSignal;
  say?: (line: string) => void;
  now?: () => Date;
}

export interface FromPrResult {
  status: "listed" | "nothing" | "done" | "failed";
  candidates: number;
  recorded: number;
  skipped: number;
  already: number;
  report?: string;
  problems: string[];
  lines: string[];
}

/** Wake the lead once with pull-request comments a later commit changed. The caller holds the exclusive lock unless this is a dry run. */
export async function fromPr(o: FromPrOptions): Promise<FromPrResult> {
  const say = o.say ?? ((s: string) => console.log(s));
  const fail = (problems: string[]): FromPrResult => ({ status: "failed", candidates: 0, recorded: 0, skipped: 0, already: 0, problems, lines: [] });
  const origin = o.originUrl ?? readOrigin(o.project.dir);
  const parsed = origin ? parseGitHubOrigin(origin) : undefined;
  if (!parsed) return fail(["origin is not a GitHub repository"]);
  const preview = readPrCommentState(o.project.paths.root, parsed.owner, parsed.repo, o.pull);
  if (!preview.ok) return fail([`${path.relative(o.project.paths.root, preview.file)} is not in the right shape`]);
  const lead = o.project.agents[o.project.lead];
  if (!o.dryRun && !lead) return fail([`the lead "${o.project.lead}" is not an agent of the project`]);

  const gh = o.gh ?? realGh;
  const pullPath = `/repos/${parsed.owner}/${parsed.repo}/pulls/${o.pull}`;
  const pull = await ghJson(gh, pullPath);
  if (!pull.ok) return fail([pull.error]);
  const pullBody = firstObject(pull.pages);
  if (!pullBody) return fail(["gh api failed"]);
  const fullName = nestedString(pullBody, "base", "repo", "full_name");
  const prAuthor = nestedString(pullBody, "user", "login");
  if (!fullName || !prAuthor) return fail(["gh api failed"]);
  if (fullName.toLowerCase() !== `${parsed.owner}/${parsed.repo}`.toLowerCase()) return fail([`origin is ${parsed.owner}/${parsed.repo} but the pull request is in ${fullName}`]);
  const [apiOwner, apiRepo] = fullName.split("/") as [string, string];
  const stateRead = readPrCommentState(o.project.paths.root, apiOwner, apiRepo, o.pull);
  if (!stateRead.ok) return fail([`${path.relative(o.project.paths.root, stateRead.file)} is not in the right shape`]);

  const comments = await ghJson(gh, `${pullPath}/comments`);
  if (!comments.ok) return fail([comments.error]);
  const commentList = flatten(comments.pages);
  if (!commentList) return fail(["gh api failed"]);
  const safe: unknown[] = [];
  const dropped: string[] = [];
  for (const raw of commentList) {
    const id = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { id?: unknown }).id : undefined;
    if (typeof id === "number" && (!Number.isSafeInteger(id) || id <= 0)) dropped.push(String(id));
    else safe.push(raw);
  }
  if (dropped.length) console.error(`comment id ${dropped.join(", ")} is not a safe integer`);
  const commits = await ghJson(gh, `${pullPath}/commits`);
  if (!commits.ok) return fail([commits.error]);
  const commitList = flatten(commits.pages);
  if (!commitList) return fail(["gh api failed"]);

  const cutoff = earliestCommitCutoff(safe, prAuthor);
  const detailed: { sha: string; committedAt: string; files: { filename: string; patch?: string | null }[] }[] = [];
  if (cutoff) {
    const cutoffTime = Date.parse(cutoff);
    for (const raw of commitList) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const item = raw as { sha?: unknown; commit?: unknown };
      const when = commitTime(item.commit);
      if (typeof item.sha !== "string" || !when || !(Date.parse(when) > cutoffTime)) continue;
      const detail = await ghJson(gh, `/repos/${apiOwner}/${apiRepo}/commits/${item.sha}`);
      if (!detail.ok) return fail([detail.error]);
      const body = firstObject(detail.pages);
      if (!body) return fail(["gh api failed"]);
      const files = Array.isArray(body.files) ? body.files : [];
      detailed.push({
        sha: item.sha,
        committedAt: when,
        files: files.flatMap((f) => fileOf(f)),
      });
    }
  }
  const candidates = selectCandidates({ prAuthor, comments: safe, commits: detailed }).map((c) => withUrls(c, fullName, o.pull));
  const fresh = candidates.filter((c) => !handled(o.project, stateRead.state, o.pull, c.id));
  const already = candidates.length - fresh.length;
  const lines = fresh.map((c) => `${recordIdOf(o.pull, c.id)}  ${c.path}:${c.line}  ${c.author}  ${c.commits.map((x) => x.sha.slice(0, 7)).join(",")}`);
  if (o.dryRun) {
    if (lines.length === 0) lines.push("No PR comments became candidates.");
    lines.push(`Already handled: ${already}`);
    for (const line of lines) say(line);
    return { status: "listed", candidates: fresh.length, recorded: 0, skipped: 0, already, problems: [], lines };
  }
  if (fresh.length === 0) {
    say("No PR comments became candidates.");
    return { status: "nothing", candidates: 0, recorded: 0, skipped: 0, already, problems: [], lines: ["No PR comments became candidates."] };
  }

  const stamp = tidyStamp(o.now?.());
  const rDir = recordsDir(o.project);
  const pDir = proposalsDir(o.project);
  const report = path.join(pDir, ".reviews", `${stamp}.md`);
  fs.mkdirSync(rDir, { recursive: true });
  fs.mkdirSync(path.dirname(report), { recursive: true });
  const beforeRecords = treeFingerprint(rDir);
  const beforeProposals = treeFingerprint(pDir);
  const reportRel = path.relative(pDir, report).split(path.sep).join("/");
  say(`reviewing ${fresh.length} pull request comment(s) with ${o.project.lead} …`);
  const woke = await wakeWithRollback({
    project: o.project,
    agentName: o.project.lead,
    dirs: [rDir, pDir],
    allowDirs: [rDir, pDir],
    others: memoryDirs(lead!).filter((d) => fs.existsSync(d)),
    othersLabel: "not the records or the proposals",
    workDir: tidyWorkDir(o.project, stamp, `from-pr-${o.project.lead}`),
    prompts: buildFromPrPrompts(o.project, lead!, report, fullName, o.pull, fresh),
    invoker: o.invoker,
    signal: o.signal,
    fileParentsNotReadable: true,
    check: () => outcomeProblems(o.project, rDir, pDir, report, reportRel, fullName, o.pull, fresh, beforeRecords, beforeProposals),
  });
  if (!woke.ok) return { status: "failed", candidates: fresh.length, recorded: 0, skipped: 0, already, problems: woke.problems, lines: [] };

  const outcomes = outcomesOf(fresh, o.pull, rDir);
  const merged: PrCommentState = { comments: { ...stateRead.state.comments } };
  const at = (o.now?.() ?? new Date()).toISOString();
  for (const item of outcomes) merged.comments[String(item.id)] = { at, outcome: item.outcome };
  const target = prCommentsFile(o.project.paths.root, fullName, o.pull);
  if (!target) return fail(["origin is not a GitHub repository"]);
  const ordered = Object.fromEntries(Object.keys(merged.comments).sort((a, b) => Number(a) - Number(b)).map((id) => [id, merged.comments[id]]));
  atomicWrite(target, `${JSON.stringify({ comments: ordered }, null, 2)}\n`);
  const recorded = outcomes.filter((i) => i.outcome === "recorded").length;
  return { status: "done", candidates: fresh.length, recorded, skipped: outcomes.length - recorded, already, report, problems: [], lines: [] };
}

function outcomeProblems(
  project: ResolvedProject,
  recordsRoot: string,
  proposalsRoot: string,
  report: string,
  reportRel: string,
  fullName: string,
  pull: number,
  candidates: readonly PrCandidate[],
  beforeRecords: ReadonlyMap<string, string>,
  beforeProposals: ReadonlyMap<string, string>,
): string[] {
  let reportText = "";
  try {
    reportText = fs.readFileSync(report, "utf8");
  } catch {
    reportText = "";
  }
  const problems = checkFromPrOutcome({
    fullName,
    pull,
    candidates,
    report: reportText,
    recordsRoot,
    proposalsRoot,
    beforeRecords,
    afterRecords: treeFingerprint(recordsRoot),
    beforeProposals,
    afterProposals: treeFingerprint(proposalsRoot),
    reportRel,
  });
  const recorded = candidates.filter((c) => recordExists(recordsRoot, pull, c.id));
  if (recorded.length) for (const over of recordsOverBudget(project)) problems.push(`records/${over.kind} hold ${over.bytes} bytes of active entries, over the budget`);
  return problems;
}

function outcomesOf(candidates: readonly PrCandidate[], pull: number, recordsRoot: string): { id: number; outcome: "recorded" | "skipped" }[] {
  return candidates.map((c) => ({ id: c.id, outcome: recordExists(recordsRoot, pull, c.id) ? "recorded" : "skipped" }));
}

function recordExists(recordsRoot: string, pull: number, id: number): boolean {
  const name = `${recordIdOf(pull, id)}.md`;
  return fs.existsSync(path.join(recordsRoot, "lessons", name)) || fs.existsSync(path.join(recordsRoot, "decisions", name));
}

function handled(project: ResolvedProject, state: PrCommentState, pull: number, id: number): boolean {
  if (state.comments[String(id)]) return true;
  const name = `${recordIdOf(pull, id)}.md`;
  const records = recordsDir(project);
  if (fs.existsSync(path.join(records, "lessons", name)) || fs.existsSync(path.join(records, "decisions", name))) return true;
  const archive = path.join(records, ".archive");
  let stamps: string[] = [];
  try {
    stamps = fs.readdirSync(archive);
  } catch {
    return false;
  }
  return stamps.some((stamp) => fs.existsSync(path.join(archive, stamp, "lessons", name)) || fs.existsSync(path.join(archive, stamp, "decisions", name)));
}

function withUrls(c: PrCandidate, fullName: string, pull: number): PrCandidate {
  const url = (id: number, given: string) => given || `https://github.com/${fullName}/pull/${pull}#discussion_r${id}`;
  return { ...c, url: url(c.id, c.url), replies: c.replies.map((r) => ({ ...r, url: url(r.id, r.url) })) };
}

function readOrigin(dir: string): string | undefined {
  try {
    return git(dir, ["remote", "get-url", "origin"]).trim();
  } catch {
    return undefined;
  }
}

function fileOf(f: unknown): { filename: string; patch: string | null }[] {
  if (!f || typeof f !== "object" || typeof (f as { filename?: unknown }).filename !== "string") return [];
  const file = f as { filename: string; patch?: unknown };
  return [{ filename: file.filename, patch: typeof file.patch === "string" ? file.patch : null }];
}

function commitTime(commit: unknown): string | undefined {
  if (!commit || typeof commit !== "object") return undefined;
  const body = commit as { committer?: { date?: unknown }; author?: { date?: unknown } };
  return typeof body.committer?.date === "string" ? body.committer.date : typeof body.author?.date === "string" ? body.author.date : undefined;
}

function nestedString(value: unknown, ...keys: string[]): string | undefined {
  let cur = value;
  for (const key of keys) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === "string" && cur.length > 0 ? cur : undefined;
}

function firstObject(pages: unknown[]): Record<string, unknown> | undefined {
  const page = pages[0];
  return page && typeof page === "object" && !Array.isArray(page) ? page as Record<string, unknown> : undefined;
}

function flatten(pages: unknown[]): unknown[] | undefined {
  const out: unknown[] = [];
  for (const page of pages) {
    if (!Array.isArray(page)) return undefined;
    out.push(...page);
  }
  return out;
}

async function ghJson(gh: NonNullable<FromPrOptions["gh"]>, apiPath: string): Promise<{ ok: true; pages: unknown[] } | { ok: false; error: string }> {
  const result = await gh(["api", "--paginate", "--slurp", apiPath]);
  if (!result.ok) return { ok: false, error: result.stderr.trim().split("\n").find((line) => line.trim()) || "gh api failed" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return { ok: false, error: "gh api failed" };
  }
  if (!Array.isArray(parsed)) return { ok: false, error: "gh api failed" };
  return { ok: true, pages: parsed };
}

function realGh(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("gh", args, { maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout ?? "", stderr: stderr ?? (err ? err.message : "") });
    });
  });
}
