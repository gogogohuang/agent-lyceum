import { intentScope } from "./intent-loader.js";
import { execFileSync } from "node:child_process";
import { isCommitId } from "./attribution.js";
import type { RunState } from "./run-store.js";

export type Access = "read_only" | "writable" | "unknown";

// Only call after openIntent has authenticated the exact document. Its contract
// can voluntarily narrow a writable Host grant, so inspect Authority separately.
export function recordAuthority(state: RunState, verifiedDocument: string | undefined) {
  const epoch = state.reopened?.length ?? 0;
  const section = verifiedDocument?.split(/^[ \t]*##[ \t]+Intent[ \t]+Authority[ \t]*$/im)[1]?.split(/^[ \t]*#{1,2}[ \t]+/m)[0];
  if (!section || (epoch && state.readonly_epochs !== epoch)) return;
  if (JSON.parse(section).readOnly === true) state.readonly_epochs = epoch + 1;
  else state.write_authorized = true;
}

export function hasReadOnlyAuthority(s: RunState) {
  return !s.write_authorized && s.readonly_epochs === (s.reopened?.length ?? 0) + 1;
}

export function runAccess(s: RunState): Access {
  const wakes = s.wakes ?? [];
  if (Object.keys(s.active ?? {}).length || wakes.some(w => w.error === "interrupted")) return "unknown";
  const rb = s.result_branch;
  if (s.write_authorized || s.implementers?.length || wakes.some(w => w.read_only !== true || w.workspace_check === "changed") ||
      s.workflow?.readOnlyViolation || (rb && (rb.files !== 0 || rb.head !== rb.base))) return "writable";
  if (!wakes.length || !hasReadOnlyAuthority(s) ||
      wakes.some(w => w.workspace_check !== "clean")) return "unknown";
  return "read_only";
}

export const ignoredSnapshot: (git: (args: string[]) => string) => string = intentScope.ignoredSnapshot;

export const checkWorkspace: (git: (args: string[]) => string, base?: string, baseline?: string) =>
  "unknown" | "clean" | "changed" = intentScope.checkWorkspace;

export function checkVersion(s: RunState, cwd: string) {
  const url = s.review_url;
  if (!url || !s.review_target) return;
  try {
    if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url)) return "unknown";
    const { baseRefOid, headRefOid } = JSON.parse(execFileSync("gh", ["pr", "view", url, "--json", "baseRefOid,headRefOid"],
      { cwd, encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, GH_PROMPT_DISABLED: "1" } }));
    if (!isCommitId(baseRefOid) || !isCommitId(headRefOid)) return "unknown";
    return baseRefOid === s.review_target.base && headRefOid === s.review_target.head ? "current" : "changed";
  } catch {
    return "unknown";
  }
}

export function reviewReport(s: RunState) {
  if (runAccess(s) !== "read_only") return;
  const target = s.review_target;
  const version = s.review_url ? s.review_version ?? "unknown" : undefined;
  const complete = s.end_reason === "done" && s.outcome === "completed" && (!version || version === "current");
  const since = s.reopened?.at(-1)?.at ?? "";
  const verdicts = target && s.reviews?.filter(r => r.at >= since && r.head === target.head).map(r => r.verdict);
  const verdict = verdicts?.find(v => v !== "pass") ?? verdicts?.at(-1);
  const changes = !complete || !verdict ? "unknown" : verdict === "pass" ? "passed" : "rejected";
  return { ...target, complete, version, changes, tests: s.verify?.length ? "unknown" : "not_run" } as const;
}
