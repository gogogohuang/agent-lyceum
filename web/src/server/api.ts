import type { IncomingMessage, ServerResponse } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { ArgError, COMMANDS, type Body, type CommandId } from "../commands.js";
import { readEvidence } from "./evidence.js";
import type { EvalReport } from "../types.js";
import { listJobs, readJob, runShort, startJob, type CliLauncher } from "./runner.js";

export type AskQuestionView = { id: string; text: string; asker: string; options?: string[]; suggested?: { value: string; reason?: string }; answer?: string; delivered: boolean };
export type AskView = { status: "pending" | "answered"; questions: AskQuestionView[] };

export type ReportItem = { id: string; kind: "result" | "done" | "agent"; title: string; agent?: string; outcome?: string; created?: string };

export type DecisionItem = { id: string; title: string; status: "active" | "superseded"; date: string; run?: string; supersedes: string[]; supersededBy: string[]; invalid?: string };
export type DecisionGroup = { project: string; decisions: DecisionItem[]; error?: string };

export type ConsoleDeps = {
  home: string;
  cli: CliLauncher;
  /** The repo of a registered project, or undefined when the name is not registered. */
  projectDir: (name: string) => string | undefined;
  readAsk: (project: string, runId: string) => AskView | undefined;
  listReports: (project: string, runId: string) => ReportItem[] | undefined;
  readReport: (project: string, runId: string, id: string) => { id: string; title: string; markdown: string } | undefined;
  listDecisions: () => DecisionGroup[];
  readDecision: (project: string, id: string) => (DecisionItem & { markdown: string }) | undefined;
  /** Read-only eval report of a registered project; undefined when the project is unknown. */
  readEval: (project: string, opts: { window: number; playbook?: string }) => EvalReport | undefined;
  saveAnswers: (project: string, runId: string, answers: Record<string, string>, assumeDefaults: boolean) => { complete: boolean; problems: string[] };
  /** Set after a real memory tidy is accepted, so the selected run shows 「已 tidy」. */
  markRunTidy?: (project: string, runId: string) => boolean;
  shortTimeoutMs?: number;
};

const BODY_LIMIT = 256 * 1024;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/;
const EVAL_WINDOW_RE = /^[1-9][0-9]*$/;
const EVAL_WINDOW_MAX = 200;
const EVAL_WINDOW_DEFAULT = 10;
const EVAL_PLAYBOOK_MAX = 64;
const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };

class BodyTooLarge extends Error {}
class BadBody extends Error {}

function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, { ...JSON_HEADERS, ...extra });
  res.end(JSON.stringify(body));
}

function readJson(req: IncomingMessage): Promise<Body> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      reject(e);
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        // Keep draining (without buffering) and answer 413 only once the upload is consumed, so the
        // client is not reset mid-write before it can read the response.
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      if (tooLarge) return fail(new BodyTooLarge());
      settled = true;
      try {
        const value: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        if (!value || typeof value !== "object" || Array.isArray(value)) reject(new BadBody());
        else resolve(value as Body);
      } catch {
        reject(new BadBody());
      }
    });
    req.on("error", fail);
  });
}

async function body(req: IncomingMessage, res: ServerResponse): Promise<Body | undefined> {
  try {
    return await readJson(req);
  } catch (e) {
    if (e instanceof BodyTooLarge) send(res, 413, { error: "請求太大。" }, { Connection: "close" });
    else send(res, 400, { error: "請求格式不對。" });
    return undefined;
  }
}

// startJob is synchronous. Keep the reservation until the wrapper confirms exit.
const resumes = new Map<string, string>();

async function runCommand(req: IncomingMessage, res: ServerResponse, deps: ConsoleDeps, id: string): Promise<void> {
  if (!Object.hasOwn(COMMANDS, id)) return send(res, 404, { error: "沒有這個指令。" });
  const def = COMMANDS[id as CommandId];
  const b = await body(req, res);
  if (!b) return;
  let argv: string[];
  try {
    argv = def.argv(b);
  } catch (e) {
    if (e instanceof ArgError) return send(res, 400, { error: e.message, field: e.field });
    throw e;
  }
  const tier = def.tier(b);
  if (tier === "confirm" && b.confirm !== true) return send(res, 428, { need: "confirm" });
  if (tier === "typed") {
    const target = def.target(b);
    if (b.confirmText !== target) return send(res, 428, { need: "typed", target });
  }
  let cwd = deps.home;
  if (def.scope === "project") {
    const dir = deps.projectDir(String(b.project));
    if (!dir) return send(res, 404, { error: "沒有這個專案。" });
    cwd = dir;
  } else {
    // A fresh machine has no home yet (`init` creates it); spawn fails with ENOENT on a missing cwd.
    fs.mkdirSync(deps.home, { recursive: true });
  }
  if (def.mode(b) === "short") {
    const result = await runShort(deps.cli, deps.home, argv, { cwd, timeoutMs: deps.shortTimeoutMs ?? 120_000 });
    // `clear` only keeps decisions; whether to tidy them into project memory is the user's call (a dry run or a failed clear never tidies).
    let tidyJobId: string | undefined;
    if (id === "clear" && b.tidy === true && b.dryRun !== true && result.exit === 0) {
      tidyJobId = startJob(deps.cli, deps.home, path.join(deps.home, "web-jobs"), "tidy", ["tidy", "-p", String(b.project)], cwd).id;
    }
    return send(res, 200, { mode: "short", ...result, ...(tidyJobId ? { tidyJobId } : {}) });
  }
  const jobs = path.join(deps.home, "web-jobs");
  const key = id === "resume" ? JSON.stringify([deps.home, argv[2], argv[argv.indexOf("--", 3) + 1]]) : undefined;
  if (key) {
    const prior = resumes.get(key);
    if (prior && readJob(jobs, prior)?.state !== "ended") {
      return send(res, 409, { error: "尚未確認上次續跑已結束，請先檢查工作狀態。" });
    }
  }
  const job = startJob(deps.cli, deps.home, jobs, id, argv, cwd);
  if (key) resumes.set(key, job.id);
  if (id === "tidy" && typeof b.run === "string" && b.run.trim()) deps.markRunTidy?.(String(b.project), b.run.trim());
  send(res, 202, { mode: "detached", jobId: job.id, pid: job.pid });
}

function answersOf(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 50) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (typeof v !== "string" || v.length > 20_000 || !NAME_RE.test(k)) return undefined;
    out[k] = v;
  }
  return out;
}

export async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL, deps: ConsoleDeps): Promise<boolean> {
  const p = url.pathname;
  if (!p.startsWith("/api/")) return false;
  const jobsDir = path.join(deps.home, "web-jobs");
  try {
    if (req.method === "POST" && p.startsWith("/api/cmd/")) {
      await runCommand(req, res, deps, p.slice("/api/cmd/".length));
    } else if (req.method === "GET" && p === "/api/evidence") {
      const project = url.searchParams.get("project");
      const run = url.searchParams.get("run");
      if (url.searchParams.size !== 2 || !project || !run || !NAME_RE.test(project) || !NAME_RE.test(run)) {
        send(res, 400, { error: "請指定唯一的 project 和 run。" });
      } else if (!deps.projectDir(project)) {
        send(res, 404, { error: "找不到專案。" });
      } else {
        const result = await readEvidence(deps.home, project, run, deps.projectDir(project));
        send(res, result.status, result.body);
      }
    } else if (req.method === "GET" && p === "/api/jobs") {
      send(res, 200, { jobs: listJobs(jobsDir) });
    } else if (req.method === "GET" && p.startsWith("/api/jobs/")) {
      const job = readJob(jobsDir, p.slice("/api/jobs/".length));
      if (job) send(res, 200, job);
      else send(res, 404, { error: "找不到這個任務。" });
    } else if (req.method === "GET" && p === "/api/ask") {
      const project = url.searchParams.get("project") ?? "";
      const run = url.searchParams.get("run") ?? "";
      if (!NAME_RE.test(project) || !NAME_RE.test(run)) {
        send(res, 400, { error: "請求格式不對。" });
        return true;
      }
      const ask = deps.readAsk(project, run);
      if (ask) send(res, 200, ask);
      else send(res, 404, { error: "這次任務沒有待回答的問題。" });
    } else if (req.method === "GET" && (p === "/api/reports" || p === "/api/report")) {
      const project = url.searchParams.get("project") ?? "";
      const run = url.searchParams.get("run") ?? "";
      if (!NAME_RE.test(project) || !NAME_RE.test(run)) {
        send(res, 400, { error: "請求格式不對。" });
        return true;
      }
      if (p === "/api/reports") {
        const reports = deps.listReports(project, run);
        if (reports) send(res, 200, { reports });
        else send(res, 404, { error: "找不到這次任務。" });
      } else {
        const report = deps.readReport(project, run, url.searchParams.get("id") ?? "");
        if (report) send(res, 200, report);
        else send(res, 404, { error: "找不到這份報告。" });
      }
    } else if (req.method === "GET" && p === "/api/decisions") {
      send(res, 200, { projects: deps.listDecisions() });
    } else if (req.method === "GET" && p === "/api/decision") {
      const project = url.searchParams.get("project") ?? "";
      const decision = deps.readDecision(project, url.searchParams.get("id") ?? "");
      if (decision) send(res, 200, decision);
      else send(res, 404, { error: "找不到這個決策。" });
    } else if (req.method === "GET" && p === "/api/eval") {
      const project = url.searchParams.get("project") ?? "";
      const windowParam = url.searchParams.get("window");
      const playbook = url.searchParams.get("playbook");
      const size = windowParam === null ? EVAL_WINDOW_DEFAULT : EVAL_WINDOW_RE.test(windowParam) ? Number(windowParam) : 0;
      if (!NAME_RE.test(project) || size < 1 || size > EVAL_WINDOW_MAX || (playbook !== null && (playbook.length > EVAL_PLAYBOOK_MAX || !NAME_RE.test(playbook)))) {
        send(res, 400, { error: "請求格式不對。" });
        return true;
      }
      const report = deps.projectDir(project) ? deps.readEval(project, { window: size, ...(playbook !== null ? { playbook } : {}) }) : undefined;
      if (report) send(res, 200, report);
      else send(res, 404, { error: "沒有這個專案。" });
    } else if (req.method === "POST" && p === "/api/ask/answers") {
      const b = await body(req, res);
      if (!b) return true;
      const project = typeof b.project === "string" ? b.project : "";
      const run = typeof b.run === "string" ? b.run : "";
      const answers = answersOf(b.answers);
      if (!NAME_RE.test(project) || !NAME_RE.test(run) || !answers || (b.assumeDefaults !== undefined && typeof b.assumeDefaults !== "boolean")) {
        send(res, 400, { error: "請求格式不對。" });
        return true;
      }
      send(res, 200, deps.saveAnswers(project, run, answers, b.assumeDefaults === true));
    } else {
      send(res, 404, { error: "沒有這個 API。" });
    }
  } catch (e) {
    console.error("[web] api error:", e);
    send(res, 500, { error: "伺服器出錯。" });
  }
  return true;
}
