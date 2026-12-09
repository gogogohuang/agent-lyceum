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

/** Test-only seam: replace the default spawnSync runner. Pass `undefined` to restore. */
let contextGitRunnerForTest: ContextGitRunner | undefined;
export function setContextGitRunnerForTest(run: ContextGitRunner | undefined): void {
  contextGitRunnerForTest = run;
}

/** Git env vars that relocate which repository a child sees (must not leak across cwd). */
const GIT_REPO_LOCATING_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

function childEnvWithoutGitRepoOverrides(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of GIT_REPO_LOCATING_ENV) delete env[key];
  return env;
}

const defaultContextGitRunner: ContextGitRunner = (cwd, args) => {
  if (contextGitRunnerForTest) return contextGitRunnerForTest(cwd, args);
  const r = spawnSync("git", args, {
    cwd,
    env: childEnvWithoutGitRepoOverrides(),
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
const REMOTE_HOST_RE = /^[A-Za-z0-9.-]+$/;
const REMOTE_OWNER_REPO_RE = /^[A-Za-z0-9._-]+$/;

export function parseGithubStyleRemote(raw: string): ParsedRemote | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Explicit URI syntax first so ssh://host:port/owner/repo is not read as SCP.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "ssh:") {
      return null;
    }
    // hostname never includes userinfo or port; credentials stay off the returned value.
    const host = url.hostname;
    if (!host) return null;
    return ownerRepoFromHostPath(host, url.pathname);
  }

  // Unambiguous SCP: [user@]host:path — authority ends at the first colon
  // (optional user must not contain `:`), host has no `/`, path does not start with `/`.
  const scp = /^(?:([^:@\s/]+)@)?([^:/\s]+):([^/].*)$/.exec(trimmed);
  if (scp) {
    return ownerRepoFromHostPath(scp[2]!, scp[3]!);
  }

  return null;
}

function ownerRepoFromHostPath(host: string, pathPart: string): ParsedRemote | null {
  if (!REMOTE_HOST_RE.test(host)) return null;
  const cleaned = pathPart.replace(/^\/+/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!cleaned || cleaned.includes("//")) return null;
  const parts = cleaned.split("/");
  if (parts.length !== 2) return null;
  const owner = parts[0]!;
  const repo = parts[1]!;
  if (!REMOTE_OWNER_REPO_RE.test(owner) || !REMOTE_OWNER_REPO_RE.test(repo)) return null;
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
  // Bare repos print "false" with exit 0; require an actual work tree.
  if (!inside.ok || inside.stdout !== "true") {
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

/** Optional #209 metrics clock for per-provider timing (best-effort; never throws). */
export interface ContextResolveMetricsClock {
  now: () => number | undefined;
  durationMs: (start: number | undefined) => number | undefined;
}

/** One configured provider's fact plus optional timing when a clock was supplied. */
export interface ResolvedProviderResult {
  fact: ContextFact;
  /** Absent when no clock was passed or the measurement failed. */
  durationMs?: number;
}

/**
 * Run only the providers listed in config. Unset/empty → no calls (legacy).
 * Unknown names are rejected by the config schema before this runs.
 * When `clock` is set, time each provider inside this loop (single dispatch point).
 */
export function resolveConfiguredProviders(
  providers: readonly string[] | undefined,
  dir: string,
  run: ContextGitRunner = defaultContextGitRunner,
  now: () => Date = () => new Date(),
  clock?: ContextResolveMetricsClock,
): ResolvedProviderResult[] {
  if (!providers?.length) return [];
  const out: ResolvedProviderResult[] = [];
  for (const name of providers) {
    if (name === "repository") {
      let start: number | undefined;
      if (clock) {
        try {
          start = clock.now();
        } catch {
          start = undefined;
        }
      }
      const fact = resolveRepository(dir, run, now);
      const entry: ResolvedProviderResult = { fact };
      if (clock) {
        try {
          const durationMs = clock.durationMs(start);
          if (durationMs !== undefined) entry.durationMs = durationMs;
        } catch {
          // omit durationMs — measurement must not fail the wake
        }
      }
      out.push(entry);
    }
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
  // Join newline before the block is charged via framingBytes (same pattern as queued titles).
  const content = ["<environment_facts>", ...lines, "</environment_facts>"].join("\n");
  return [
    {
      id: "environment:repository",
      source: "project",
      content,
      required: false,
      framingBytes: 1,
      // Prefer over queued-mail titles (priority 1000 - qi) when the optional budget is tight.
      priority: 1500,
    },
  ];
}
