import { runtimePolicy } from "./solo-runtime-policy.js";
import { reviewReport } from "./readonly-run.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { projectForRun, type ResolvedProject } from "./config.js";
import { evaluateReviewGate, type GateFacts } from "./delivery-gate.js";
import { collectRequirements, inputDigest } from "./review-input.js";
import { criteria, digestOf } from "./review-evidence.js";
import { collectFacts } from "./review-facts.js";
import { crossRuntimeBlock, isSoloReviewPending } from "./review-gate.js";
import { ledgerPath, readLedger } from "./review-ledger.js";
import { reviewPreflight, runtimeSkipFor, supplementFor } from "./review-preflight.js";
import type { RunState } from "./run-store.js";
import { reviewStampOf } from "./solo-review-status.js";
import { replay } from "./solo-evidence-replay.js";
import { commandPassed } from "./verify.js";
import type { RunReport } from "./status.js";

export type Delivery = {
  report?: GateFacts["report"];
  state: "running" | "waiting" | "blocked" | "in_review" | "deliverable" | "stopped";
  reason: string;
  detail: string;
  next: { text: string; command?: string[] }[];
  evidence: {
    verification: "passed" | "failed" | "missing" | "stale" | "not_configured" | "unknown";
    review: "passed" | "changes_requested" | "failed" | "exhausted" | "missing" | "stale" | "not_required" | "unknown";
    gate: "passed" | "rejected" | "not_required" | "unknown";
    head?: string;
  };
  details?: {
    files?: number;
    policyUnknown?: boolean;
    gateReason?: string;
    reviewerRuntime?: string;
    checks?: { name: string; passed: boolean; result: string }[];
  };
};

export interface DeliveryFacts {
  project: string;
  run: Pick<RunReport, "run_id" | "solo_agent" | "skill_issue" | "state" | "end_reason" | "outcome_verified" | "outcome" | "quota_due_at" | "review" | "needs_human_review" | "review_recovery" | "review_failure">;
  checks?: Details["checks"];
  branch?: string;
  files?: number;
  policy: { verify_configured: boolean; review_required: boolean; in_run_review: boolean };
  gate?: GateFacts;
  problem?: { reason: string };
  verify_changed?: boolean;
  verify_unbound?: boolean;
  awaiting_review_only?: boolean;
  submit_refusal?: string;
}

const messages = {
  in_progress: ["任務正在執行", "查看最新進度"],
  waiting_answer: ["需要回答問題", "開啟任務並回答待確認的問題"],
  waiting_quota: ["等待額度恢復", "查看排定的續跑時間"],
  interrupted: ["執行程序已中斷", "確認程序已停止後再續作"],
  run_cancelled: ["任務已取消", "確認是否要重新派工"],
  run_failed: ["任務執行失敗", "查看失敗紀錄並排除原因"],
  run_blocked: ["任務無法繼續", "查看阻塞原因並補充所需資料"],
  outcome_unverified: ["缺少可信的結束紀錄", "人工核對原始任務與結果"],
  partial_result: ["只完成部分工作", "確認剩餘工作後續作"],
  not_committed: ["缺少已提交的成果", "確認成果分支與提交紀錄"],
  branch_missing: ["找不到成果分支", "確認分支是否已合併或刪除"],
  head_moved: ["成果分支已移動", "重新驗證並審查目前版本"],
  evidence_unreadable: ["無法核對交付證據", "檢查儲存庫、需求與審查紀錄"],
  completed_no_changes: ["任務完成，沒有變更", "查看任務報告"],
  verification_not_configured: ["未設定驗證", "設定驗證指令後續作"],
  verification_failed: ["驗證失敗", "修正失敗項目後重新驗證"],
  verification_missing: ["缺少驗證紀錄", "續作並執行驗證"],
  verification_unknown: ["無法確認驗證版本", "重新驗證目前版本"],
  verification_stale: ["驗證已過期", "以目前指令重新驗證"],
  review_busy: ["審查者忙碌，尚未開始本輪審查", "待釋放並取得同意後，使用 launch.mjs resume --confirm-recover 續接原 Run，不附任務，再確認交付條件"],
  review_auth: ["獨審登入失敗", "恢復登入並取得同意後，使用 launch.mjs resume --confirm-recover 續接原 Run，不附任務，再確認交付條件"],
  review_quota: ["獨審額度不足", "額度恢復並取得同意後，使用 launch.mjs resume --confirm-recover 續接原 Run，不附任務，再確認交付條件"],
  review_reconcile: ["待核對既有獨審", "取得同意後使用 launch.mjs resume --confirm-recover 核對原 Run，不附任務，勿重送審查"],
  needs_human_review: ["需要人工審查", "請人工核對變更與證據"],
  review_exhausted: ["審查輪次已用完", "請人工檢查未解決的意見"],
  review_changes_requested: ["審查要求修改", "依意見修正後重新驗證"],
  review_failed: ["審查未通過", "檢查審查意見並修正"],
  review_stale: ["審查依據已變更", "重新驗證與審查目前需求"],
  review_invalid: ["審查證據不符合政策", "檢查審查者與版本紀錄"],
  review_pending: ["尚待獨立審查", "確認目前版本的審查進度"],
  review_unavailable: ["無法提交審查", "檢查審查條件與執行環境"],
  ready: ["符合交付條件", "核對成果並安排交付"],
} as const;
type Reason = keyof typeof messages;
type Evidence = Delivery["evidence"];
type Details = NonNullable<Delivery["details"]>;

function review(f: DeliveryFacts, gate: GateFacts, e: Evidence, details: Details): Reason | undefined {
  const result = evaluateReviewGate(gate);
  if (result.ok) {
    details.reviewerRuntime = result.entry.reviewer_runtime;
    e.review = e.gate = "passed";
    return;
  }
  e.gate = "rejected";
  details.gateReason = result.reason;
  switch (result.reason) {
    case "no-entry":
      if (f.policy.in_run_review || !f.policy.review_required) {
        e.review = f.policy.in_run_review ? "passed" : "not_required";
        e.gate = "not_required";
        delete details.gateReason;
        return;
      }
      e.review = "missing";
      break;
    case "wrong-version":
      e.review = "stale";
      if (gate.ledger.entries.some(r => r.impl_run_id === f.run.run_id && r.head === e.head)) return "review_stale";
      break;
    case "retry-limit": e.review = "exhausted"; return "review_exhausted";
    case "verdict-changes_requested": e.review = "changes_requested"; return "review_changes_requested";
    case "verdict-fail": e.review = "failed"; return "review_failed";
    case "verify-stale":
    case "stale-input": e.review = "stale"; return "review_stale";
    case "verify-missing": return "verification_missing";
    default: e.review = "missing"; return "review_invalid";
  }
  if (f.submit_refusal === "retry-limit") {
    e.review = "exhausted";
    return "review_exhausted";
  }
  return f.submit_refusal ? "review_unavailable" : "review_pending";
}

function assess(f: DeliveryFacts, e: Evidence, details: Details): Reason {
  const g = f.gate;
  const r = g?.run;
  if (f.problem?.reason === "not-git") return "evidence_unreadable";
  if (!g || !r?.head || !r.base || !f.branch || f.files == null) return "not_committed";
  if (!r.branchTip) return "branch_missing";
  if (r.branchTip !== r.head) {
    e.verification = e.review = "stale";
    e.gate = "rejected";
    return "head_moved";
  }
  const v = r.verify;
  e.verification = !f.policy.verify_configured ? "not_configured" : !v ? "missing" : !v.passed ? "failed"
    : f.verify_unbound || !v.diffHash || !r.headTree ? "unknown" : f.verify_changed || v.diffHash !== r.headTree ? "stale" : "passed";
  if (g.ledger.corrupt || f.problem) return "evidence_unreadable";
  if (f.files === 0 || r.head === r.base) {
    e.review = e.gate = "not_required";
    return "completed_no_changes";
  }
  const reason = review(f, g, e, details);
  if (f.run.review === "exhausted") {
    e.review = "exhausted";
    e.gate = "rejected";
    return "review_exhausted";
  }
  if (f.run.review === "skipped" && e.verification === "passed") {
    if (f.run.review_recovery === "reconcile") return "review_reconcile";
    if (f.run.review_recovery === "retry" && !f.submit_refusal) return f.run.review_failure === "busy" ? "review_busy" : f.run.review_failure === "auth" ? "review_auth" : "review_quota";
  }
  if (f.run.needs_human_review || f.run.review === "skipped") return "needs_human_review";
  if (f.run.review === "fail") return "review_failed";
  if (e.verification !== "passed") return `verification_${e.verification}`;
  if (reason) return reason;
  if (f.run.outcome === "partial" && e.gate !== "passed") return "partial_result";
  return "ready";
}

function decision(f: DeliveryFacts, e: Evidence, details: Details): Reason {
  const r = f.run;
  if (r.state === "running") return "in_progress";
  if (r.state === "waiting") return "waiting_answer";
  if (r.quota_due_at) return "waiting_quota";
  if (r.state === "interrupted") return "interrupted";
  if (!r.outcome_verified || !r.end_reason || !r.outcome) return "outcome_unverified";
  switch (r.outcome) {
    case "failed": return "run_failed";
    case "blocked": return "run_blocked";
    case "cancelled": return "run_cancelled";
    case "waiting": return "waiting_answer";
    case "partial":
      if (f.gate?.run?.verify?.passed === false) {
        e.verification = "failed";
        return "verification_failed";
      }
      if (!f.awaiting_review_only) return "partial_result";
      break;
    case "completed": break;
    default: return "outcome_unverified";
  }
  return r.end_reason === "done" ? assess(f, e, details) : "outcome_unverified";
}

const states: Partial<Record<Reason, Delivery["state"]>> = {
  in_progress: "running", waiting_answer: "waiting", waiting_quota: "waiting", review_pending: "in_review",
  ready: "deliverable", interrupted: "stopped", outcome_unverified: "stopped", run_cancelled: "stopped",
  run_failed: "stopped", branch_missing: "stopped", completed_no_changes: "stopped",
};

export function deriveDelivery(f: DeliveryFacts): Delivery {
  const head = f.gate?.run?.head;
  const evidence: Evidence = { verification: "unknown", review: "unknown", gate: "unknown", ...(head ? { head } : {}) };
  const details: Details = {};
  if (head && f.files != null) details.files = f.files;
  // A completed negative verdict supersedes a prior reviewer launch failure.
  if (f.run.skill_issue && f.run.review !== "exhausted" && f.run.review !== "fail") {
    const next = f.run.end_reason === "done" ? "請檢查 Skill 選取與載入紀錄，排除原因後追加任務重新驗證與審查"
      : f.run.end_reason === "paused" && f.run.solo_agent ? "檢查選取紀錄，補足必要 Skill、修復環境或以 --selection-evidence 補入版本化原文後續跑原 Run。條件未變時請勿重試，仍須完整驗證、獨審及 Gate"
      : f.run.end_reason === "paused" ? "請檢查 Skill 選取與載入紀錄，排除原因後續跑"
      : "請檢查 Skill 選取與載入紀錄及目前執行狀態";
    return { state: "blocked", reason: "skill_unavailable", detail: f.run.skill_issue,
      next: [{ text: next }], evidence };
  }
  const report = f.gate?.report;
  if (report && f.run.state === "ended" && f.run.outcome_verified) {
    const changes = report.changes === "passed" ? "通過" : report.changes === "rejected" ? "未通過" : "未知";
    const version = report.version === "changed" ? "版本已變" : report.version === "unknown" ? "版本無法確認" : "";
    const detail = [report.complete ? "唯讀審查完成" : "唯讀審查未完成", version, "受審變更" + changes,
      report.tests === "not_run" ? "測試未執行" : "測試狀態未知"].filter(Boolean).join(" · ");
    if (report.complete) {
      evidence.gate = evidence.review = "not_required";
      delete evidence.head;
    }
    return { report, detail, evidence, state: report.complete ? "stopped" : "blocked",
      reason: report.complete ? "readonly_completed" : "readonly_incomplete",
      next: [{ text: report.complete ? "查看審查報告" : "確認版本並重新審查" }] };
  }
  const reason = decision(f, evidence, details);
  if (f.checks?.length && (evidence.verification === "passed" || evidence.verification === "failed")) {
    details.checks = f.checks;
  }
  if (f.gate?.unknownPolicy && (reason === "review_invalid" || reason === "needs_human_review")) {
    return { state: "blocked", reason, detail: "缺少已確認的 Runtime 審查政策", evidence,
      details: { ...details, policyUnknown: true }, next: [{ text: "對照原始需求與決策，用 review.mjs resolve-policy 記錄判讀" }] };
  }
  const [detail, text] = messages[reason];
  const command = reason === "review_pending" ? ["agent-lyceum", "review", "gate", f.run.run_id, "-p", f.project] : undefined;
  return { ...(Object.keys(details).length ? { details } : {}), state: states[reason] ?? "blocked", reason, detail, next: [{ text, ...(command ? { command } : {}) }], evidence };
}

function branches(project: ResolvedProject) {
  const refs = new Map<string, { branchTip: string; headTree: string }>();
  const output = execFileSync("git", ["for-each-ref", "--format=%(refname:strip=2) %(objectname) %(tree)", "refs/heads"], {
    cwd: project.dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024,
  });
  for (const line of output.split("\n")) {
    const [name, branchTip, headTree] = line.split(" ");
    if (name && branchTip && headTree) refs.set(name, { branchTip, headTree });
  }
  return refs;
}

// Cache only the final projection, never the diff or task text. Match the Solo gate's five-minute backstop.
const recent = new Map<string, { stamp: string; at: number; delivery: Delivery }>();
function inputs(dir: string, root = true): string {
  const entries = fs.readdirSync(dir);
  const paths = root ? entries.filter(n => /^(state\.json|task\.md|result\.md|review-ledger\.jsonl|review-policy-.*\.json|review-attempt|wake-metrics\.jsonl|evidence-.*\.json|followups|reviews|evidence)$/.test(n)) : entries;
  return JSON.stringify(paths.map(n => {
    const file = path.join(dir, n);
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) throw new Error("Unstable evidence path");
    return [n, st.ino, st.size, st.ctimeMs, st.mtimeMs, st.isDirectory() ? inputs(file, false) : null];
  }));
}

// Reuse only the digest while the committed instructions and run inputs are unchanged.
const requirements = new Map<string, { key: string; digest: string; cross: boolean; unknown: boolean; at: number }>();
function currentDigest(project: ResolvedProject, id: string, head: string, state: RunState) {
  const dir = path.join(project.paths.runs, id);
  const key = JSON.stringify([project.dir, head, inputs(dir)]);
  const hit = requirements.get(dir);
  if (hit?.key === key && Date.now() - hit.at < 300_000) return hit;
  const { parts } = collectRequirements(dir, project.dir, head);
  if (!criteria(parts).length) return undefined;
  const digest = inputDigest(parts);
  if (requirements.size >= 512) requirements.delete(requirements.keys().next().value!);
  const policy = runtimePolicy(project, state, parts);
  const snapshot = { key, digest, at: Date.now(), cross: policy.required, unknown: policy.intent === "unknown" };
  requirements.set(dir, snapshot);
  return snapshot;
}

function reviewed(project: ResolvedProject, facts: DeliveryFacts, stamp?: string): Delivery {
  const implRunId = facts.run.run_id;
  const dir = path.join(project.paths.runs, implRunId);
  const key = stamp && JSON.stringify([
    stamp, inputs(dir), digestOf([project.verify, project.pipeline]), facts.policy,
    facts.verify_unbound, facts.verify_changed, facts.run.outcome, facts.run.skill_issue, facts.run.review_recovery, facts.run.review_failure, facts.run.needs_human_review, facts.gate?.run,
  ]);
  const hit = recent.get(dir);
  if (key && hit?.stamp === key && Date.now() - hit.at < 300_000) return hit.delivery;
  const c = collectFacts({ home: project.home, project: project.name, implRunId });
  if (c.state?.solo_agent) facts.policy.review_required ||= c.policy.crossRuntimeRequired;
  if (c.state?.verify_done) {
    const archive = replay(dir);
    if (!("matrix" in archive) || archive.status !== "PASS" || archive.sourceSha !== c.head ||
      archive.matrix.mandatory !== "PASS") {
      return deriveDelivery({ ...facts, gate: c.facts, problem: { reason: "archive" } });
    }
    facts.policy.review_required ||= archive.matrix.review.required;
  }
  const check = c.facts.run && reviewPreflight(c, c.facts.run, ledgerPath(project.home, project.name), facts.run.review_failure === "busy");
  const pendingSkip = runtimeSkipFor(c);
  const run = pendingSkip || (c.state?.runtime_skip && evaluateReviewGate(c.facts).ok)
    ? { ...facts.run, review: undefined, needs_human_review: false } : facts.run;
  const delivery = deriveDelivery({ ...facts, run, gate: c.facts, problem: c.problem, verify_changed: facts.verify_changed || (!!c.verifyError && c.facts.run?.verify?.passed),
    submit_refusal: check && !check.ok ? check.reason : undefined });
  if (pendingSkip && delivery.reason === "review_pending") {
    delivery.detail = "原審查因 Runtime 政策而略過，此版本尚無審查結果";
    delivery.next = [{ text: "用 review.mjs candidates 查詢可用人選，取得授權後審查同一版本" }];
  }
  if (delivery.reason === "review_invalid" && delivery.details?.gateReason === "runtime-policy" && supplementFor(c)) {
    delivery.detail = "原審查與寫入使用相同 Runtime，仍需跨 Runtime 獨審";
    delivery.next = [{ text: "用 review.mjs candidates 查詢可用人選，取得授權後補審同一版本" }];
  }
  if (key) {
    if (recent.size >= 512) recent.delete(recent.keys().next().value!);
    recent.set(dir, { stamp: key, at: Date.now(), delivery });
  }
  return delivery;
}

/** A lazy, frame-local snapshot. No git for active/failed runs; one ref listing for ordinary completed runs. */
export function deliveryCollector(project: ResolvedProject, sharedStamp?: string) {
  const configured = !!project.verify?.commands.length;
  let refs: ReturnType<typeof branches> | undefined;
  let ledger: ReturnType<typeof readLedger> | undefined;
  let stamp = sharedStamp;
  return (run: RunReport, state: RunState): Delivery => {
    const rb = state.result_branch;
    const v = state.verify?.at(-1);
    const awaiting = isSoloReviewPending(state.outcome_note);
    const policy = { verify_configured: configured, review_required: !!(awaiting || state.review || (state.solo_agent && (state.solo_task_cross || state.solo_project_cross || project.pipeline.enabled || project.crossRuntimeSetting || project.verify?.require_solo_review))), in_run_review: false };
    const gate: GateFacts = {
      report: reviewReport(state),
      verifyRequired: policy.verify_configured, crossRuntimeRequired: policy.review_required,
      ledger: { entries: [], corrupt: false },
      run: { id: run.run_id, outcome: run.outcome, base: rb?.base, head: rb?.head, verify: v && { passed: v.passed, diffHash: v.diff_hash } },
    };
    const facts: DeliveryFacts = { run, project: project.name, policy, gate, branch: rb?.branch, files: rb?.files, awaiting_review_only: awaiting };
    if (gate.report) return deriveDelivery(facts);
    if (v && (!v.head || v.head === rb?.head)) {
      facts.checks = v.commands.map(c => ({
        name: c.name, passed: commandPassed(c),
        result: c.error ? "無法啟動" : c.timed_out ? "逾時" : c.exit === null ? "遭中止" : "exit " + c.exit,
      }));
    }
    if (!rb || run.end_reason !== "done" || !run.outcome_verified || !(run.outcome === "completed" || (run.outcome === "partial" && awaiting))) return deriveDelivery(facts);
    try {
      ledger ??= readLedger(ledgerPath(project.home, project.name));
      gate.ledger = ledger;
      if (!state.solo_agent) {
        const team = { ...project, solo: undefined };
        const required = !!crossRuntimeBlock(team, { ...state, reviews: [] }, "worktree");
        policy.review_required ||= required;
        policy.in_run_review = required && !crossRuntimeBlock(team, state, "worktree") && (!state.review_target || state.review_target.head === rb.head);
      }
      if (v) {
        const commands = projectForRun(project, state).verify?.commands ?? [];
        facts.verify_unbound = !v.commands_digest || v.commands.some(c => !c.command_digest) ||
          (!!state.solo_agent && (!v.head || !v.input_digest));
        facts.verify_changed = v.commands_digest !== digestOf(commands) || v.commands.length !== commands.length ||
          v.commands.some((c, i) => !commandPassed(c) || c.name !== commands[i]?.name || c.command_digest !== digestOf(commands[i]));
      }
      if (state.runtime_skip || state.verify_done || ledger.entries.some(e => e.impl_run_id === run.run_id) || (policy.review_required && !policy.in_run_review)) {
        stamp ??= reviewStampOf(project);
        return reviewed(project, facts, stamp);
      }
      refs ??= branches(project);
      Object.assign(gate.run!, refs.get(rb.branch));
      if (state.solo_agent && v?.passed && !facts.verify_unbound && !facts.verify_changed && gate.run!.branchTip === rb.head) {
        const current = currentDigest(project, run.run_id, rb.head, state);
        facts.verify_changed = v.head !== rb.head || v.input_digest !== current?.digest;
        if (current?.unknown) gate.unknownPolicy = true;
        if (current?.cross) policy.review_required = gate.crossRuntimeRequired = true;
      }
      return deriveDelivery(facts);
    } catch {
      return deriveDelivery({ ...facts, problem: { reason: "not-git" } });
    }
  };
}
