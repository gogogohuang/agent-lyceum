import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { maskCredentials } from "./redaction.js";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import { digestOf } from "./review-evidence.js";
import type { RunState, VerifyRecord } from "./run-store.js";
import { blockingGaps, selectionOutcome, type MissingCapability, type SemanticNeed, type SemanticSnapshot, type SemanticResult } from "./semantic-contract.js";

type Unit = Omit<SemanticSnapshot, "candidates">;

// Only the confirmed Host can supply a missing, versioned excerpt. It is
// projected as evidence, never used to construct Intent, mail or Skill directives.
export function recoverySource(file: string, run: string, revision: number): SemanticSnapshot["sources"][number] {
  try {
    if (!path.isAbsolute(file) || fs.realpathSync(file) !== file || (fs.statSync(file).mode & 0o077)) throw Error();
    const read = readRegularFileCappedNoFollow(file, 16384, { singleLink: true });
    if (!read.ok || read.truncated) throw Error();
    const data = z.strictObject({
      run: z.literal(run), revision: z.literal(revision),
      id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
      version: z.string().trim().min(1).max(128), text: z.string().min(1).max(12000),
    }).parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(read.buf)));
    const raw = JSON.stringify(data);
    if (!data.text.trim() || maskCredentials(data.text) !== data.text || maskCredentials(raw) !== raw ||
        /(?:AKIA|ASIA)[A-Z0-9]{16}|\/(?:Users|home)\/[^/]+\//.test(raw)) throw Error();
    return { kind: "evidence", id: "supplement:" + data.id, version: data.version, text: data.text, at: Date.now() };
  } catch {
    throw Error("Cannot read selection evidence. Check private file, sanitized source, run ID and intent revision.");
  }
}

// Only report the observed class of output. No paths, values, command
// strings, suggested fixes or free-form output may reach selection.
export function failureSignal(tail: string): VerifyRecord["selection_signal"] {
  if (/\berror TS\d{4,5}:/.test(tail)) return "compiler";
  if (/\bAssertionError\b/.test(tail)) return "assertion";
  if (/\b(?:EACCES|EPERM)\b/.test(tail)) return "permission";
  if (/\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b/.test(tail)) return "missing_dependency";
  return undefined;
}

const signals = {
  compiler: "compiler diagnostic; inspect code and configuration before editing",
  assertion: "assertion failure; inspect expected and actual behavior before editing",
  permission: "permission error; check environment then reverify",
  missing_dependency: "module not found; check dependencies then reverify",
};

// The notification is not authority. Bind the exact rejected record before
// notifying, and only project a closed vocabulary from its failing command.
export function rejectionKey(run: string, record: VerifyRecord) {
  return digestOf([run, record.source, record.at, record.diff_hash, record.input_digest,
    record.commands_digest, record.selection_signal, record.commands.map(c => [c.name, c.command_digest, c.fingerprint, c.exit, c.timed_out, !!c.error])]);
}

export function verificationSource(state: RunState, tree: string | undefined, requirements: string | undefined,
  commands: string, now: number): SemanticSnapshot["sources"][number] | undefined {
  const record = state.verify?.at(-1);
  if (!record || record.passed || !state.verify_rejected?.includes(record.source)) return;
  const at = Date.parse(record.at);
  const index = record.commands.findIndex(c => c.timed_out || c.error || c.exit !== 0);
  const failed = record.commands[index];
  if (!failed || !tree || !requirements || tree !== record.diff_hash || requirements !== record.input_digest ||
      commands !== record.commands_digest || !Number.isSafeInteger(at) || at < 0 || at > now ||
      record.selection_key !== rejectionKey(state.run_id, record)) return;
  const name = maskCredentials(failed.name) === failed.name && /^[a-zA-Z][\w.-]{0,47}$/.test(failed.name) ? failed.name : "#" + (index + 1);
  const signal = record.selection_signal && Object.hasOwn(signals, record.selection_signal)
    ? signals[record.selection_signal] : "diagnose before deciding whether a code change is required";
  const result = failed.timed_out ? "timeout; reverify after checking environment"
    : failed.error ? "launch failed; restore environment then reverify"
    : "exit " + (Number.isInteger(failed.exit) ? failed.exit : "unknown") + "; " + signal;
  return { kind: "evidence", id: "dispatcher:verify", version: record.selection_key, at,
    text: "Solo verification failed: " + name + " (" + result + "). Cause unknown. No new permissions." };
}

const reasons = new Map([
  ["missing-capability", "必要能力不足"], ["missing-requirements", "證據不足，缺需求原文"],
  ["missing-confirmation", "證據不足，缺確認事項"], ["missing-verification", "證據不足，缺驗證結果"],
]);

const capabilities: Record<MissingCapability["capability"], string> = {
  implementation: "實作", testing: "測試", documentation: "文件", verification: "驗證", investigation: "調查", review: "審查",
  "named-skill": "指定的 Skill", "external-access": "外部工具或存取權", "domain-expertise": "專門知識", other: "其他能力",
};
const needs: Record<MissingCapability["need"], string> = { required: "必要", unknown: "必要性未知", native: "未能確認可自行完成" };

const gapDetail = (gaps: { capability: MissingCapability["capability"]; need: MissingCapability["need"]; ref: string }[]) =>
  "（" + (gaps.map(g => [capabilities[g.capability], needs[g.need], "來源 " + g.ref].join("，")).join("；") || "缺少的能力與來源未知") + "）";

function blockReason(unknown: boolean, basis = "", gaps: Parameters<typeof gapDetail>[0]) {
  const reason = reasons.get(basis) ?? (unknown ? "證據不足，具體原因未知"
    : gaps.length ? "必要能力不足" : "能力不足，具體原因未知");
  return reason + (gaps.length || basis === "missing-capability" ? gapDetail(gaps) : "");
}

const causes = { missing: "不在候選清單", unselected: "未被選取", failed: "載入失敗" };
const kinds: Record<SemanticNeed["kind"], MissingCapability["capability"]> = {
  change: "implementation", test: "testing", verify: "verification", review: "review",
  investigate: "investigation", document: "documentation", other: "other",
};
const safeUnit = (unit: string | undefined) =>
  unit && maskCredentials(unit) === unit && /^[\w.-]{1,64}$/.test(unit) ? unit : unit ? digestOf(unit).slice(0,12) : "unknown";

/** A directive names its Skill outside the semantic sources, so it has no unit and its source is unknown. */
export const directiveGap = (cause: "missing" | "unselected" | "failed") => ({
  unit: "task", stage: "delivery", outcome: "insufficient" as const,
  reason: "任務指定的 Skill 未載入（" + causes[cause] + "，來源未知）",
  missing: [{ capability: "named-skill" as const, need: "required" as const, ref: "unknown" }],
});

/** A method that the evaluation requires for one unit but that is not in the prompt. */
export function requiredGap(unit: string, cause: "unselected" | "failed", need: SemanticNeed | null | undefined) {
  const capability = need ? kinds[need.kind] : "other";
  const ref = need?.ref ?? "unknown";
  return {
    unit: safeUnit(unit), stage: "delivery", outcome: "insufficient" as const,
    reason: "必要 Skill 未載入（" + [need ? capabilities[capability] : "能力未知", causes[cause], need ? "來源 " + ref : "來源未知"].join("，") + "）",
    missing: [{ capability, need: "required" as const, ref }],
  };
}

export function selectionTrace(units: readonly Unit[], results: SemanticResult[], stages: {stage: string}[]) {
  const rows: SemanticResult[] = results.length ? results : Array.from({length: units.length || 1}, () =>
    ({ binding: null, evaluation: null, selection: null, receipts: [], gap: "snapshot" }));
  return rows.map((r, i) => {
    const b = r.binding;
    const outcome = selectionOutcome(r, true) ?? r.gap ?? "unknown";
    // Closed labels and existing refs only. Never the model's wording.
    const missing = outcome === "insufficient" || outcome === "unknown"
      ? blockingGaps(r).map(({ capability, need, source }) => ({ capability, need, ref: source })) : undefined;
    const reason = missing ? blockReason(outcome === "unknown", r.selection?.basis, missing)
      : r.gap === "snapshot" ? "來源快照無效"
      : r.gap ? r.reason === "invalid or missing response" || r.reason === "missing receipt"
        ? "回覆讀取失敗，原因未知" : "執行環境錯誤"
      : undefined;
    const fallback = !results.length ? units[i] : units.length === 1 ? units[0] : undefined;
    const unit = b?.unitId ?? fallback?.unitId;
    return { unit: safeUnit(unit),
      stage: stages[i]?.stage ?? "snapshot", outcome, reason, revision: b?.revision ?? fallback?.revision,
      sources: b?.sources.map(s => ({ ref:s.ref, kind:s.kind, digest:s.digest, identity:digestOf([s.id,s.version]) })) ??
        fallback?.sources.map(s => ({ kind:s.kind, identity:digestOf([s.id,s.version]) })),
      cites: r.selection?.cites, ...(missing ? { missing: missing.length ? missing : "unknown" as const } : {}) };
  });
}
