/**
 * Opt-in environment Context Resolver (#213 S1).
 *
 * Pure parsing + injectable git runner. No network, no `gh`.
 * Only `resolved` facts become optional `ContextItem`s for #211 selection.
 */
import { spawnSync } from "node:child_process";
import type { ContextItem } from "./context-select.js";

export const CONTEXT_PROVIDERS = ["repository"] as const;
export type ContextProviderName = (typeof CONTEXT_PROVIDERS)[number];

export type ContextFactStatus = "resolved" | "unavailable" | "ambiguous";

export interface ContextFact {
  provider: ContextProviderName;
  status: ContextFactStatus;
  /** Present only when `status === "resolved"` (never holds credentials). */
  value?: string;
  /** Where the observation came from (safe to show; no secrets). */
  source: string;
  observedAt: string;
  /** Project/run/agent/workspace directory this fact was read for. */
  scope: string;
}

export interface ContextGitResult {
  ok: boolean;
  stdout?: string;
}

/** Local git only; tests pass a fake. Unlike worktree `GitRunner`, no env bag (no fetch). */
export type ContextGitRunner = (cwd: string, args: string[]) => ContextGitResult;

export interface ParsedRemote {
  host: string;
  ownerRepo: string;
}

const defaultContextGitRunner: ContextGitRunner = (cwd, args) => {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (r.error || r.status !== 0) return { ok: false };
  return { ok: true, stdout: (r.stdout ?? "").replace(/\n$/, "") };
};

/**
 * Parse a GitHub-style remote URL into host + `owner/repo`.
 * Strips userinfo before any value is returned. Returns null when the shape is not host + owner/repo.
 */
export function parseGithubStyleRemote(raw: string): ParsedRemote | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // scp-like: git@host:owner/repo(.git)
  const scp = /^[^@\s]+@([^:/\s]+):(.+)$/.exec(trimmed);
  if (scp) {
    return ownerRepoFromHostPath(scp[1]!, scp[2]!);
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "ssh:") {
    return null;
  }

  // hostname never includes userinfo; credentials stay off the returned value.
  const host = url.hostname;
  if (!host) return null;
  return ownerRepoFromHostPath(host, url.pathname);
}

function ownerRepoFromHostPath(host: string, pathPart: string): ParsedRemote | null {
  const cleaned = pathPart.replace(/^\/+/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  const owner = parts[0]!;
  const repo = parts[1]!;
  if (!owner || !repo) return null;
  return { host, ownerRepo: `${owner}/${repo}` };
}

export function resolveRepository(
  dir: string,
  run: ContextGitRunner = defaultContextGitRunner,
  now: () => Date = () => new Date(),
): ContextFact {
  const observedAt = now().toISOString();
  const scope = dir;
  const inside = run(dir, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok) {
    return {
      provider: "repository",
      status: "unavailable",
      source: `not a git repository: ${dir}`,
      observedAt,
      scope,
    };
  }

  const origin = run(dir, ["remote", "get-url", "origin"]);
  if (!origin.ok || origin.stdout === undefined || origin.stdout.trim() === "") {
    return {
      provider: "repository",
      status: "unavailable",
      source: `no git origin in ${dir}`,
      observedAt,
      scope,
    };
  }

  const parsed = parseGithubStyleRemote(origin.stdout);
  const source = `git origin of ${dir}`;
  if (!parsed) {
    return {
      provider: "repository",
      status: "ambiguous",
      source,
      observedAt,
      scope,
    };
  }

  return {
    provider: "repository",
    status: "resolved",
    value: `${parsed.host}/${parsed.ownerRepo}`,
    source,
    observedAt,
    scope,
  };
}

/**
 * Run only the providers listed in config. Unset/empty → no calls (legacy).
 * Unknown names are rejected by the config schema before this runs.
 */
export function resolveConfiguredProviders(
  providers: readonly string[] | undefined,
  dir: string,
  run: ContextGitRunner = defaultContextGitRunner,
  now: () => Date = () => new Date(),
): ContextFact[] {
  if (!providers?.length) return [];
  const out: ContextFact[] = [];
  for (const name of providers) {
    if (name === "repository") out.push(resolveRepository(dir, run, now));
  }
  return out;
}

/** Turn resolved facts into optional ContextItems for #211. Unavailable/ambiguous are omitted. */
export function environmentFactItems(facts: readonly ContextFact[]): ContextItem[] {
  const lines: string[] = [];
  for (const f of facts) {
    if (f.status !== "resolved" || !f.value) continue;
    if (f.provider === "repository") {
      lines.push(`repository: ${f.value} (from ${f.source})`);
    }
  }
  if (!lines.length) return [];
  // Leading blank matches memory blocks: separator is inside content so selector bytes match the prompt.
  const content = ["", "<environment_facts>", ...lines, "</environment_facts>"].join("\n");
  return [
    {
      id: "environment:repository",
      source: "project",
      content,
      required: false,
      // Prefer over queued-mail titles (priority 1000 - qi) when the optional budget is tight.
      priority: 1500,
    },
  ];
}
