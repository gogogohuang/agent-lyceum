import fs from "node:fs";
import path from "node:path";

const LIMIT = 4 * 1024 * 1024;

function snapshot(home: string, project: string, run: string) {
  let dir = home;
  for (const part of ["projects", project, "runs", run]) {
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isDirectory()) throw Error("Invalid directory");
  }
  const file = path.join(dir, "state.json");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > LIMIT) throw Error("Invalid state");
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) break;
      offset += n;
    }
    if (offset !== stat.size) throw Error("Unstable state");
    return bytes.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

function evaluate(bytes: Buffer, project: string, run: string) {
  const state = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (state?.project !== project || state.run_id !== run || typeof state.solo_agent !== "string" || !state.solo_agent.trim()) {
    throw Error("Invalid Solo target");
  }
  // Replace with the read-only manifest evaluator when available.
  if (state.schema_version === 6) return "尚未接上驗證清單，無法確認交付。";
  const version = state.schema_version === undefined ? 1 : state.schema_version;
  if (![1, 2, 3, 4, 5].includes(version) || "verify_done" in state) throw Error("Invalid version");
  if (version === 5) {
    // Mirror WorkflowState until the CLI supplies the evaluator across the web package boundary.
    const stages = new Map([
      ["investigate", ["evidence", "cause-report"]],
      ["fix", ["reproduction", "repair", "regression"]],
      ["feature", ["requirements", "design", "implementation", "acceptance"]],
      ["refactor", ["baseline", "refactor", "behavior-checks"]],
    ]).get(state.workflow?.name);
    const accepted = state.workflow?.accepted;
    if (!stages || !Array.isArray(accepted) || accepted.length > stages.length) throw Error("Invalid workflow");
    const seen = new Set<string>();
    for (const [index, entry] of accepted.entries()) {
      if (entry?.stage !== stages[index] || typeof entry.source !== "string" || !entry.source || seen.has(entry.source) ||
          typeof entry.evidence !== "string" || !entry.evidence.trim()) throw Error("Invalid stage");
      seen.add(entry.source);
    }
    const violation = state.workflow.readOnlyViolation;
    if (violation !== undefined && (typeof violation !== "string" || !violation)) throw Error("Invalid violation");
  } else if ("workflow" in state) throw Error("Unexpected workflow");
  return undefined;
}

export function readEvidence(home: string, project: string, run: string) {
  const target = { version: 1, project, run };
  const blocked = (reason: string) => ({
    status: 200, body: { ...target, kind: "blocked", blockers: [reason], canResume: false, canReverify: true },
  });
  const changed = { status: 409, body: { error: "讀取期間狀態已變更。" } };
  try {
    const first = snapshot(home, project, run);
    if (!first) return { status: 404, body: { error: "找不到執行紀錄。" } };
    const reason = evaluate(first, project, run);
    try {
      if (!snapshot(home, project, run)?.equals(first)) return changed;
    } catch {
      return changed;
    }
    return reason ? blocked(reason) : { status: 200, body: { ...target, kind: "legacy" } };
  } catch {
    return blocked("無法確認 Solo 狀態，請檢查 state.json。");
  }
}
