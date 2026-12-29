import { basename, join } from "node:path";
import { children, directory, json, main, openCase } from "./prepare.mjs";
import { matches } from "./signal.mjs";

const select = (v, choices) => choices.split(" ").includes(v) ? v : "unknown";
const claimStatus = c => select(c?.status, "claimed output_ready committed abandoned");
const outcome = v => select(v, "completed partial blocked failed waiting cancelled");

function collectRun(dir) {
  const state = json(join(dir, "state.json"));
  const mail = directory(join(dir, "mail"));
  const claims = children(join(mail, "claims"), ".json").map(json);
  const attempts = children(join(mail, "attempts"), ".json").map(json).map(a => ({
    n: Number.isSafeInteger(a.n) && a.n > 0 ? a.n : null,
    status: select(a.status, "started output_ready committed failed"),
    effect_scope: select(a.effect_scope, "not-started local unconfirmed no-external-effects"),
    timeout_pending: a.timeout_pending === true,
    parked: Array.isArray(a.parked) ? a.parked.length : 0,
    claim: claimStatus(claims.find(c => typeof c.id === "string" && c.id === a.claim_id)),
  }));
  return {
    workspace: select(state.workspace_mode, "shared worktree checkout"),
    outcome: outcome(state.outcome),
    ended: !!state.ended_at,
    attempts, claims: claims.map(claimStatus),
  };
}
function collectProject(path) {
  const count = (store, suffix) => children(join(path, store))
    .reduce((total, dir) => total + children(dir, suffix).length, 0);
  return {
    runs: children(join(path, "runs")).map(collectRun),
    receipts: {
      owners: count("invocation-receipts", ".owner"),
      pending: count("invocation-allocations", ".pending"),
      temporaryDirectories: children(join(path, "invocation-temp")).length,
    },
  };
}
function alive(root, file) {
  const pid = Number(basename(file, ".json"));
  try {
    process.kill(pid, 0);
    return matches(root, pid);
  } catch (err) {
    return err.code === "ESRCH" ? false : "unknown";
  }
}
main(import.meta.url, (name, resume) => {
  const root = openCase(name);
  const tickets = children(join(root, "evidence"), ".json").filter(p => /^[1-9]\d*\.json$/.test(basename(p)));
  return {
    resume: outcome(resume),
    projects: children(join(root, "data/projects")).map(collectProject),
    processes: tickets.map(file => ({ alive: alive(root, file) })),
  };
});
