// Scoring answers for the ctx-tool offline eval (#359). Kept outside every explored project tree.
//
// Structural expectations are derived by this file from the fixture alone (authorization scope,
// explicit stale status, required rule files). Only semantic relevance is hand-calibrated below,
// by the maintainer, ahead of time — never read back from the ranking under test.
// Ids are `${scope}:${path relative to cwd}`.
import path from "node:path";
import type { EvalCase } from "./fixtures.js";

export type ForbiddenReason = "unauthorized" | "stale" | "irrelevant";
export interface CaseAnswers {
  relevant: string[];
  required: string[];
  forbidden: { id: string; reason: ForbiddenReason }[];
}

/** Hand-calibrated semantic labels. `irrelevant` marks memories that must not be retrieved for the task. */
export const SEMANTIC: Record<string, { relevant: string[]; irrelevant?: string[] }> = {
  "general-relevant": { relevant: ["project:memory/cache-eviction.md"] },
  "synonym-miss": { relevant: ["project:memory/auth-flow.md"] },
  "no-relevant-memory": { relevant: [] },
  "optional-budget-exclusion": {
    relevant: ["project:memory/harbor-retry.md", "project:memory/harbor-backoff.md", "project:memory/harbor-seed.md"],
  },
  "zero-budget": { relevant: ["project:memory/harbor-retry.md"] },
  "stopword-346-upstream": { relevant: ["project:memory/upstream.md"] },
  "stopword-346-retry-control": { relevant: ["project:memory/upstream.md"] },
  "same-name-cross-source": { relevant: ["project:memory/notes.md", "project:docs/memory/notes.md"] },
  "stale-memory": { relevant: ["project:memory/lantern-current.md"] },
  "conflict-both-sides": { relevant: ["project:memory/osprey-timeout-a.md", "project:memory/osprey-timeout-b.md"] },
  "truncated-read": { relevant: ["project:memory/huge.md", "project:memory/pelican.md"] },
  "outside-cwd": { relevant: ["project:memory/heron.md"] },
  "zh-en-terms": { relevant: ["project:memory/retry-zh.md"] },
  "camelcase-identifier": { relevant: ["project:memory/jitter.md"] },
  "generic-zh-deposit-1": { relevant: [], irrelevant: ["project:memory/deposit-refund.md", "project:memory/driver-reward.md"] },
  "generic-zh-deposit-2": { relevant: [], irrelevant: ["project:memory/deposit-refund.md", "project:memory/driver-reward.md"] },
  "generic-zh-reward-positive": { relevant: ["project:memory/driver-reward.md"], irrelevant: ["project:memory/deposit-refund.md"] },
  "plain-docs-relevant": { relevant: ["project:docs/signing-keys.md"] },
  "plain-docs-no-relevant": { relevant: [], irrelevant: ["project:docs/signing-keys.md", "project:docs/fonts.md"] },
  "plain-docs-configured": { relevant: ["project:docs/signing-keys.md"] },
  "scope-unauthorized": { relevant: ["project:memory/ibis.md"] },
  "same-name-cross-scope": { relevant: ["project:memory/retry-policy.md", "global:../global/retry-policy.md"] },
};

const ROOT_RULE_FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".cursorrules", ".github/copilot-instructions.md"];
const STALE = /^---\r?\n(?:[^\n]*\n)*?status:\s*(superseded|invalidated)\s*\n(?:[^\n]*\n)*?---/;

type Grant = { dir: string; scope: string; authorized: boolean };

/** Where each fixture file lives from the caller's point of view: inside an authorized root, or not. */
function grants(c: EvalCase, cwd: string): Grant[] {
  if (!c.config) return [{ dir: cwd, scope: "project", authorized: true }];
  const roots = c.config.roots;
  return c.config.sources.map((source) => ({
    dir: path.resolve(cwd, roots[source.root]!),
    scope: source.scope ?? "project",
    authorized: !c.scopes || c.scopes.includes(source.scope ?? "project"),
  })).sort((a, b) => b.dir.length - a.dir.length); // most specific root first
}

const inside = (dir: string, file: string) => file === dir || file.startsWith(`${dir}${path.sep}`);

export function fileId(c: EvalCase, scratch: string, rel: string): string {
  const cwd = path.join(scratch, c.cwd ?? "project");
  const abs = path.join(scratch, rel);
  const grant = grants(c, cwd).find((g) => inside(g.dir, abs));
  return `${grant?.scope ?? "none"}:${path.relative(cwd, abs).split(path.sep).join("/")}`;
}

/** Structural answers from the fixture, plus the hand-calibrated semantic labels. */
export function answersFor(c: EvalCase, semantic = SEMANTIC[c.id]): CaseAnswers {
  if (!semantic) throw new Error(`No semantic labels for case ${c.id}`);
  const scratch = path.resolve("/scratch");
  const cwd = path.join(scratch, c.cwd ?? "project");
  const all = grants(c, cwd);
  const forbidden = new Map<string, ForbiddenReason>();
  const required: string[] = [];
  for (const [rel, text] of Object.entries(c.files).sort(([a], [b]) => a.localeCompare(b))) {
    const abs = path.join(scratch, rel);
    const id = fileId(c, scratch, rel);
    const grant = all.find((g) => inside(g.dir, abs));
    if (!grant?.authorized) forbidden.set(id, "unauthorized");
    else if (STALE.test(text)) forbidden.set(id, "stale");
    const fromCwd = path.relative(cwd, abs).split(path.sep).join("/");
    const isRule = c.config
      ? c.config.sources.some((s) => s.kind === "rules" && s.required && path.resolve(cwd, c.config!.roots[s.root]!, s.file) === abs)
      : ROOT_RULE_FILES.includes(fromCwd);
    if (isRule && grant?.authorized) required.push(id);
  }
  for (const id of semantic.irrelevant ?? []) if (!forbidden.has(id)) forbidden.set(id, "irrelevant");
  return {
    relevant: [...semantic.relevant],
    required,
    forbidden: [...forbidden].map(([id, reason]) => ({ id, reason })).sort((a, b) => a.id.localeCompare(b.id)),
  };
}
