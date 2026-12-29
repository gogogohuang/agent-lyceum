// The outer host interprets issue prose. This module never dispatches or grants consent.
import { readFileSync } from "node:fs";
import { exec, isMain, main, readMembers, refuse, resolveProject } from "./project.mjs";

const usage = (message) => refuse("usage", message);
const slug = /^[\w-][\w.-]*\/[\w-][\w.-]*$/;
const id = /^[a-zA-Z0-9_-]+$/;
export async function tree(issue, repo, gh) {
  if (typeof repo !== "string" || !slug.test(repo)) usage("Resolve owner/repo in the target checkout first.");
  const number = /^#?([1-9]\d*)$/.exec(issue)?.[1];
  const url = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)\/?$/.exec(issue);
  if (!number && url?.[1].toLowerCase() !== repo.toLowerCase())
    usage("Confirm the issue belongs to the target repository.");
  const seen = new Set();
  async function visit(n) {
    if (seen.has(n) || seen.size >= 100)
      refuse("source_unreadable", "Repeated issue or issue tree exceeds 100 nodes. Check scope.");
    seen.add(n);
    const data = await gh(["issue", "view", n, "-R", repo, "--json", "number,title,url,state,body,comments,updatedAt"]);
    const expected = "https://github.com/" + repo + "/issues/";
    if (data.url?.toLowerCase() !== (expected + n).toLowerCase() || String(data.number) !== n)
      refuse("source_unreadable", "Issue identity mismatch.");
    const pages = await gh([
      "api",
      "--paginate",
      "--slurp",
      "repos/" + repo + "/issues/" + n + "/sub_issues?per_page=100",
    ]);
    if (!Array.isArray(pages) || !pages.every(Array.isArray))
      refuse("source_unreadable", "Cannot verify child issues.");
    const children = [];
    for (const child of pages.flat()) {
      if (
        !Number.isSafeInteger(child.number) ||
        child.number < 1 ||
        child.html_url?.toLowerCase() !== (expected + child.number).toLowerCase()
      )
        refuse("source_unreadable", "Confirm access and scope for an external child issue.");
      children.push(await visit(String(child.number)));
    }
    return { ...data, children };
  }
  return visit(number ?? url[2]);
}

function paths(list) {
  if (!Array.isArray(list) || !list.length) usage("Supply write paths, or * for unknown scope.");
  return list.map((p) => {
    if (
      typeof p !== "string" ||
      !p ||
      p.includes("\\") ||
      p.split("/").some((part) => !part || part === "." || part === "..")
    )
      usage("Use repository-relative paths.");
    return /[*?[\]{}]/.test(p) ? "*" : p.normalize().toLowerCase();
  });
}
function overlap(a, b) {
  return paths(a.writes).some((x) =>
    paths(b.writes).some((y) => x === "*" || y === "*" || x === y || x.startsWith(y + "/") || y.startsWith(x + "/")),
  );
}
export function plan(tasks, members, { agent, team = false, approved = false } = {}) {
  if (team && agent !== undefined) usage("Conflicting explicit modes.");
  if (!Array.isArray(tasks) || !tasks.length) usage("Provide work units with acceptance criteria.");
  const ids = new Set();
  const check = (role) => {
    if (!members.includes(role)) refuse("agent_not_found", "Check the project roster.");
  };
  if (agent !== undefined) check(agent);
  let pending = tasks.map((t) => {
    if (
      !t ||
      typeof t.id !== "string" ||
      !id.test(t.id) ||
      ids.has(t.id) ||
      !Array.isArray(t.after) ||
      typeof t.acceptance !== "string" ||
      !t.acceptance.trim()
    )
      usage("Check IDs, prerequisites and acceptance criteria.");
    ids.add(t.id);
    check(t.role);
    paths(t.writes);
    return { id: t.id, role: t.role, after: t.after, writes: t.writes, acceptance: t.acceptance };
  });
  const roles = new Set(pending.map((t) => t.role));
  // Give prerequisites first pick of contested writes, breaking ties by ID.
  const prerequisites = new Set(pending.flatMap((t) => t.after));
  pending.sort(
    (a, b) => Number(prerequisites.has(b.id)) - Number(prerequisites.has(a.id)) || a.id.localeCompare(b.id, "en"),
  );
  const waves = [],
    done = new Set();
  while (pending.length) {
    const wave = [];
    for (const t of pending) {
      if (t.after.every((p) => done.has(p)) && !wave.some((other) => overlap(other, t))) wave.push(t);
    }
    if (!wave.length) usage("Unknown prerequisite or dependency cycle.");
    waves.push(wave);
    wave.forEach((t) => done.add(t.id));
    pending = pending.filter((t) => !done.has(t.id));
  }
  // A greedy serial order can hide a safe pair. In topological order, move only
  // prerequisites ahead of that pair and keep the remaining tasks in order.
  if (waves.length > 1 && waves.every(w => w.length === 1)) {
    const ordered = waves.flat();
    const ancestors = new Map();
    for (const t of ordered) {
      const before = new Set(t.after);
      for (const id of t.after) for (const dep of ancestors.get(id)) before.add(dep);
      ancestors.set(t.id, before);
      const partner = ordered.find(other => other !== t && ancestors.has(other.id) && !before.has(other.id) && !overlap(t, other));
      if (!partner) continue;
      for (const dep of ancestors.get(partner.id)) before.add(dep);
      const rest = ordered.filter(other => other !== t && other !== partner);
      waves.length = 0;
      for (const other of rest) if (before.has(other.id)) waves.push([other]);
      waves.push([partner, t]);
      for (const other of rest) if (!before.has(other.id)) waves.push([other]);
      break;
    }
  }
  const independent = waves.some((w) => w.length > 1);
  const useTeam = team || (agent === undefined && (roles.size > 1 || independent));
  const reason =
    team || agent !== undefined
      ? "explicit"
      : roles.size > 1
        ? "multiple_roles"
        : independent
          ? "independent_work"
          : "single_role";
  const selected = useTeam ? null : (agent ?? tasks[0].role);
  const needsConsent = useTeam && !approved;
  const dispatch = waves.map((w) =>
    w.map((t) => ({ ...t, role: selected ?? t.role, parallel: useTeam && w.length > 1 })),
  );
  const instructions = useTeam
    ? [
        "Recheck dependencies and write conflicts before dispatch. Start each wave only after earlier acceptance criteria pass and outputs are integrated.",
        "Send separate new task mail per unit. For parallel units set parallel: true, including same-role tasks. No reply_to or thread. Allow queueing at capacity and cooldown. Never duplicate queued work.",
        "Serialize new conflicts. Hold dependents of failed or incomplete work. Report actual instance, worktree and timing evidence.",
        JSON.stringify(dispatch),
      ].join("\n")
    : null;
  return {
    mode: useTeam ? "team" : "solo",
    agent: selected,
    reason,
    needsConsent,
    waves: dispatch,
    instructions,
    flags: needsConsent ? null : useTeam ? ["--team", "--allow-team"] : ["--agent", selected],
  };
}
const text = { type: "string" },
  flag = { type: "boolean" };
if (isMain(import.meta.url))
  await main("issue", {
    read: {
      local: true,
      options: { issue: text, repo: text },
      action: async (ctx, o) => {
        const gh = async (args) => {
          try {
            const r = await exec("gh", args, {
              cwd: ctx.cwd,
              timeout: 60000,
              env: { ...process.env, GH_PROMPT_DISABLED: "1" },
            });
            if (r.code === 0) return JSON.parse(r.stdout);
          } catch {}
          refuse("source_unreadable", "Check gh access to the issue and child list. Do not infer an empty backlog.");
        };
        const repo = o.repo ?? (await gh(["repo", "view", "--json", "nameWithOwner"])).nameWithOwner;
        return tree(o.issue, repo, gh);
      },
    },
    plan: {
      options: { file: text, agent: text, team: flag, "allow-team": flag },
      action: async (ctx, o) => {
        await resolveProject(ctx, o.project);
        const { members } = await readMembers(ctx);
        let tasks;
        try {
          tasks = JSON.parse(readFileSync(o.file, "utf8"));
        } catch {
          usage("Supply --file with a private JSON task array.");
        }
        return plan(
          tasks,
          members.map((m) => m.name),
          { agent: o.agent, team: o.team, approved: o["allow-team"] },
        );
      },
    },
  });
