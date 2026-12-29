import { fingerprint, milestone } from "../progress.js";
import { isRunControlLocked } from "../client/run-state.js";
import type { ConsoleDeps } from "./api.js";
import { compareConditions } from "./conditions.js";
import { runSource } from "./evidence.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { focus, leadCli, progressPrompt, runReport, scopeQuestion } from "./brief.js";
import type { WatchFactory, WebHub } from "./hub.js";

const BODY_LIMIT = 2048;

export async function handleSummary(
  req: IncomingMessage,
  res: ServerResponse,
  hub: WebHub,
  summarize: WatchFactory["summarize"],
  deps?: ConsoleDeps,
): Promise<void> {
  let body: unknown;
  try {
    body = parseBody(await readBody(req));
  } catch (error) {
    json(res, 400, { error: error instanceof BodyTooLarge ? "請求太大。" : "請求格式不對。" });
    return;
  }
  const project = field(body, "project");
  const runId = field(body, "runId");
  if (!project || !runId) {
    json(res, 400, { error: "請求格式不對。" });
    return;
  }
  const current = () => {
    const frame = hub.frame(project);
    const report = frame && !frame.error ? runReport(frame, runId) : undefined;
    return report?.project.name === project ? report : undefined;
  };
  const report = current();
  if (!report?.run || ![project, runId].every((id) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}$/.test(id))) {
    return json(res, 404, { error: "找不到這次任務。" });
  }
  const source = () => (deps?.projectDir(project) ? runSource(deps.home, project, runId) : undefined);
  if (field(body, "mode") === "task") {
    const text = source()?.task();
    return text ? json(res, 200, { text }) : json(res, 404, { error: "無原始需求副本。" });
  }
  if (field(body, "mode") === "pr") {
    return json(res, 200, { text: source()?.pr ?? "無可核實紀錄" });
  }
  if (!summarize || isRunControlLocked(report.run)) return json(res, 403, { error: "本任務無法使用分析。" });
  const runtime = leadCli(report.agents);
  if (!runtime) return json(res, 409, { error: "沒有可用的本機 Runtime。" });
  const question = field(body, "question");
  if ("question" in (body as object) && (!question || question.length > 240)) {
    return json(res, 400, { error: "請詢問耗時、需求偏離、交付、進度、用量或阻塞。" });
  }
  const snapshot = milestone(report.run);
  const revision = await fingerprint(snapshot);
  const unchanged = () => {
    const run = current()?.run;
    return run && milestone(run) === snapshot;
  };
  if (revision !== field(body, "revision") || !unchanged()) return json(res, 409, { error: "進度已變更。" });
  const record = source();
  const task = record?.task();
  const head = report.run.result_head ?? [];
  let resultText: string | undefined;
  const readResult = () => {
    resultText = record?.result(head);
    return resultText || head.join("\n");
  };
  const rows = question
    ? compareConditions(task || report.run.task_summary || "", readResult, question, scopeQuestion.test(question))
    : undefined;
  if (question && !rows && !focus(question).length) {
    return json(res, 400, { error: "請提出具體需求條件，或詢問耗時、交付、進度、用量或阻塞。" });
  }
  const prompt = progressPrompt(report, question, task, !!record?.pr, rows);
  const key = JSON.stringify([project, runId, revision, question ? prompt : null]);
  const cache = caches.get(hub) ?? new AnalysisCache();
  caches.set(hub, cache);
  const result = cache.get(key, () => summarize({ runtime, prompt }));
  if (!result) return json(res, 429, { error: "分析忙碌或達每分鐘上限，請稍後重試。" });
  try {
    const text = await result;
    if (!unchanged()) return json(res, 409, { error: "分析已過期，請重試。" });
    const latest = rows && source();
    if (rows && (latest?.task() !== task || latest?.result(head) !== resultText)) {
      return json(res, 409, { error: "需求或成果已變更，請重試。" });
    }
    const comparisonText = rows
      ? [
          "",
          "",
          "本機條件比對",
          ...rows,
          `僅比對${task ? "原始需求" : "需求摘要"}與${resultText ? "成果報告" : "成果節錄"}的部分文字（行號.分句），最多八項。未涵蓋或改寫的內容須人工核對，無法據此確認驗收。`,
        ].join("\n")
      : "";
    json(res, 200, { text: text + comparisonText, revision });
  } catch {
    json(res, 502, { error: "Runtime 分析失敗，請稍後重試。" });
  }
}

class AnalysisCache {
  entries = new Map<string, Promise<string>>();
  active = 0;
  calls: number[] = [];

  get(key: string, generate: () => Promise<string>) {
    const existing = this.entries.get(key);
    if (existing) return existing;
    const now = Date.now();
    this.calls = this.calls.filter((t) => now - t < 60_000);
    if (this.active >= 2 || this.calls.length >= 8) return;
    this.calls.push(now);
    this.active++;
    const result = Promise.resolve()
      .then(generate)
      .then((raw) => {
        const text = raw.trim();
        if (
          !text ||
          text.length > 1200 ||
          !/[一-鿿]/.test(text) ||
          /https?:|[A-Za-z0-9_=-]{24,}|(?:^|\s)\/\w|@|password|secret|bearer|api.key|密碼/i.test(text)
        ) {
          throw Error("invalid output");
        }
        return text;
      })
      .catch((error) => {
        this.entries.delete(key);
        throw error;
      })
      .finally(() => {
        this.active--;
      });
    this.entries.set(key, result);
    if (this.entries.size > 128) this.entries.delete(this.entries.keys().next().value!);
    return result;
  }
}

const caches = new WeakMap<WebHub, AnalysisCache>();

function field(body: unknown, key: string): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function parseBody(text: string): unknown {
  if (!text) return {};
  return JSON.parse(text) as unknown;
}

class BodyTooLarge extends Error {}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        fail(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", fail);
  });
}

function json(res: ServerResponse, status: number, body: { text?: string; revision?: string; error?: string }): void {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}
