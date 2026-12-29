import fs from "node:fs";
import { parseEvidence } from "../client/evidence.js";
import path from "node:path";

const LIMIT = 4 * 1024 * 1024;

function snapshot(home: string, project: string, run: string, name: "state.json" | "task.md" | "result.md" = "state.json") {
  let dir = home;
  for (const part of ["projects", project, "runs", run]) {
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isDirectory()) throw Error("Invalid directory");
  }
  const file = path.join(dir, name);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > (name !== "state.json" ? 128 * 1024 : LIMIT) || (name !== "state.json" && stat.nlink !== 1)) throw Error("Invalid state");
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
  if (state.schema_version === 6) {
    if (!state.verify_done?.snapshotId || state.verify_done.phase !== "accepted") throw Error("Missing evidence");
    return { worktree: state.lead_workspace === true, branch: state.task_branch, pointer: state.verify_done, stages: state.workflow.accepted.map((entry: { stage: string }) => entry.stage) };
  }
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

// Web and CLI compile into separate roots. Load the matching sibling at runtime.
async function live(home: string, project: string, run: string, input: NonNullable<ReturnType<typeof evaluate>>, repo?: string) {
  const { pointer, stages, worktree, branch } = input;
  const root = path.join(fs.realpathSync(home), "projects", project, "runs", run);
  const prefix = import.meta.url.includes("/web/dist/") ? "../../../dist/src/" : "../../../src/";
  const core = (name: string) => import(prefix + name + ".js");
  const [{ readSnapshot }, { replay }, { resolveProject }, { digestOf }, { evidenceGit, existingAgentWorkspace }, { historyDelivery }] =
    await Promise.all(["solo-evidence-finalize", "solo-evidence-replay", "config", "review-evidence", "worktree", "solo-evidence-proof"].map(core));
  const { binding, matrix, policy } = readSnapshot(root, pointer);
  const { data, bindingId, requirementsDigest } = binding;
  const { sourceSha, dependenciesDigest, environmentDigest, fixturesDigest, epoch } = data;
  const archived = replay(root);
  const config = resolveProject(home, project);
  const commands = (config.verify?.commands ?? []).map((c: { name: string }) => ({ id: c.name, digest: digestOf(c) }));
  if (data.repo !== fs.realpathSync(config.dir) || (repo && data.repo !== fs.realpathSync(repo))) throw Error("Wrong repository");
  // The registered repository owns the delivery ref. Only the run checkout owns the tested HEAD.
  const ws = worktree ? existingAgentWorkspace(config, run, config.lead) : undefined;
  if (worktree && !ws) throw Error("Missing workspace");
  const git = (...args: string[]) => evidenceGit(config.dir, ws, args).trim();
  const name = worktree ? ws.branch : branch;
  if (typeof name !== "string" || !name || name.startsWith("-")) throw Error("Invalid branch");
  const registered = "refs/heads/" + name;
  const repoGit = (...args: string[]) => evidenceGit(config.dir, undefined, args).trimEnd();
  if (repoGit("rev-parse", "--show-toplevel") !== data.repo) throw Error("Wrong Git root");
  repoGit("check-ref-format", registered);
  const onBranch = git("symbolic-ref", "--no-recurse", "HEAD") === registered &&
    git("symbolic-ref", "HEAD") === registered;
  function branchDelivery() {
    let sha: string | null = null;
    if (onBranch) {
      try {
        sha = repoGit("show-ref", "--verify", "--hash", registered);
      } catch {
        // Deleted or unreadable refs cannot confirm delivery.
      }
    }
    return { repo: data.repo, ref: registered, sha, observed: sha === sourceSha };
  }
  const target = policy.kind === "history" ? historyDelivery(data, policy) : branchDelivery();
  const rejected = archived.status === "FAIL" && archived.matrix?.mandatory === "PASS" &&
    archived.matrix.review.completed && !archived.matrix.review.approved;
  const current = (archived.status === "PASS" || rejected) && archived.sourceSha === sourceSha &&
    onBranch && (policy.kind === "history" || target.observed) &&
    digestOf(commands) === digestOf(data.commands) &&
    pointer.configDigest === (commands.length ? digestOf(config.verify) : undefined) &&
    environmentDigest === digestOf([process.versions, process.platform, process.arch]) &&
    git("rev-parse", "HEAD") === sourceSha && git("rev-parse", "HEAD^{tree}") === data.tree &&
    !git("--no-optional-locks", "status", "--porcelain", "--untracked-files=normal");
  const blockers = current ? [] : ["執行紀錄、環境或工作區已變更，請重新確認。"];
  const review = current ? archived.matrix.review : matrix.review;
  const { ref, sha, observed } = target;
  const reviewed = review.approved || (!review.required && review.verdict === null);
  const eligible = current && observed && sha === sourceSha && reviewed &&
    matrix.mandatory === "PASS" && matrix.taskOutcome === "completed";
  const delivery = { repo: target.repo, ref, sha, observed, eligible };
  if (!observed) blockers.push("尚未確認目標分支指向已驗證版本。");
  if (!reviewed) blockers.push("尚未取得有效的審查通過紀錄。");
  // Only the final accepted stage carries the submitted matrix.
  const timeline = stages.map((stage: string, i: number) => ({
    seq: i + 1, stage, status: "PASS",
    rowIds: i === stages.length - 1 ? matrix.rows.map((row: { id: string }) => row.id) : [],
  }));
  return {
    ...matrix, kind: "matrix", snapshotId: pointer.snapshotId,
    epoch, bindingId, sourceSha, scope: policy.scope, requirementsDigest, dependenciesDigest,
    environmentDigest, fixturesDigest, timeline, review: { ...review, approved: current && review.approved }, delivery, blockers, canReverify: true, canResume: current && !eligible,
    mandatory: current ? matrix.mandatory : "BLOCKED", freshness: current ? "current" : "stale",
  };
}

export async function readEvidence(home: string, project: string, run: string, repo?: string) {
  const target = { version: 1, project, run };
  const blocked = (reason: string) => ({
    status: 200, body: { ...target, kind: "blocked", blockers: [reason], canResume: false, canReverify: true },
  });
  const changed = { status: 409, body: { error: "讀取期間狀態已變更。" } };
  try {
    const first = snapshot(home, project, run);
    if (!first) return { status: 404, body: { error: "找不到執行紀錄。" } };
    const pointer = evaluate(first, project, run);
    const view = pointer ? await live(home, project, run, pointer, repo) : { kind: "legacy" };
    try {
      if (!snapshot(home, project, run)?.equals(first)) return changed;
    } catch {
      return changed;
    }
    return { status: 200, body: parseEvidence({ ...target, ...view }, project, run) };
  } catch {
    return blocked("無法確認 Solo 狀態，請檢查 state.json。");
  }
}

export function runSource(home: string, project: string, run: string) {
  if (![project, run].every(id => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}$/.test(id))) return;
  try {
    const state = JSON.parse(snapshot(home, project, run)?.toString() ?? "null");
    if (state?.project !== project || state.run_id !== run) return;
    const pr = typeof state.pr_url === "string" && /^https:\/\/github\.com\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+\/pull\/[1-9]\d*$/.test(state.pr_url)
      ? state.pr_url : undefined;
    return {
      pr,
      result(head: string[]) {
        if (!head.length) return;
        try {
          const text = snapshot(home, project, run, "result.md")?.toString();
          const first = text?.split("\n").filter(line => line.trim()).slice(0, 4);
          if (JSON.stringify(first) === JSON.stringify(head)) return text;
        } catch {
          return undefined;
        }
      },
      task() {
        try {
          return snapshot(home, project, run, "task.md")?.toString();
        } catch {
          return undefined;
        }
      },
    };
  } catch {
    // Missing or unsafe files must never fall back to a user-provided path.
    return undefined;
  }
}
