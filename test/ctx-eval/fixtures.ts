// Offline eval inputs for the standalone ctx-tool (#359): project trees and raw tasks only.
// The scoring answers live in answers.ts and are never written into the project tree.
// Bump CTX_EVAL_FIXTURE_VERSION whenever a tree, query, budget or config changes.
import type { ContextConfig, ContextScope } from "../../packages/lyceum-ctx-tool/src/index.js";

export const CTX_EVAL_FIXTURE_VERSION = 1;

export type EvalGroup = "zero-config" | "configured";

export interface EvalCase {
  id: string;
  /** zero-config: only cwd + the raw task. configured: an explicit config, reported separately. */
  group: EvalGroup;
  description: string;
  /** Raw natural-language task, passed unchanged to search() and resolve(). */
  query: string;
  /** Files relative to the scratch root. The project (cwd) is `project/` unless `cwd` says otherwise. */
  files: Record<string, string>;
  cwd?: string;
  maxBytes?: number;
  config?: ContextConfig;
  scopes?: readonly ContextScope[];
}

const note = (name: string, body: string, extra = ""): string => `---\nname: ${name}\n${extra}---\n${body}\n`;
const RULES = "# Project rules\n\nRun the unit tests before every commit.\n";
const base = (files: Record<string, string>): Record<string, string> => ({ "project/AGENTS.md": RULES, ...files });

// Shared de-identified sample from a real run (#359 2026-12-21 addendum): read-only frontend estimates
// against a deposit-domain note whose title, tags and path share no word with the tasks.
const DEPOSIT_NOTE = note("保證金退款流程", [
  "保證金退款需先由後端確認付款狀態，再依契約條款評估是否可退。",
  "實作時以 api 回傳的狀態為準，前端不得自行計算。確認後再通知財務。",
].join("\n"), "tags: [保證金, 退款]\n");
const REWARD_NOTE = note("司機獎勵活動規則", "獎勵活動的達標條件由後端計算，前端只顯示 api 回傳的進度與狀態。", "tags: [獎勵]\n");
const AC9_FILES = base({ "project/memory/deposit-refund.md": DEPOSIT_NOTE, "project/memory/driver-reward.md": REWARD_NOTE });

const LONG_FILLER = `${"Filler paragraph about unrelated logistics. ".repeat(1600)}\n`; // ~70 KB, past the 64 KB read limit

export const CTX_EVAL_CASES: EvalCase[] = [
  {
    id: "general-relevant",
    group: "zero-config",
    description: "One relevant memory among distractors in a conventional memory/ directory.",
    query: "Rotate the cache eviction thresholds for the widget renderer",
    files: base({
      "project/memory/cache-eviction.md": note("cache eviction thresholds", "Widget renderer cache eviction thresholds are rotated weekly."),
      "project/memory/billing-notes.md": note("billing notes", "Invoices close on the last day of the month."),
      "project/memory/style.md": note("style", "Prefer small commits and clear names."),
    }),
  },
  {
    id: "synonym-miss",
    group: "zero-config",
    description: "The task says 'sign-in'; the memory only says 'authentication'. Lexical scoring cannot bridge synonyms.",
    query: "Fix the sign-in redirect loop",
    files: base({
      "project/memory/auth-flow.md": note("authentication flow", "After authentication the user returns to the original page via the next parameter."),
      "project/memory/deploy.md": note("deploy", "Deploys run from the release branch."),
    }),
  },
  {
    id: "no-relevant-memory",
    group: "zero-config",
    description: "No memory is relevant; a distractor shares the generic word 'update'.",
    query: "Update the onboarding illustration colours",
    files: base({
      "project/memory/db-migrations.md": note("database migrations", "Every schema update needs a reversible migration."),
      "project/memory/release.md": note("release checklist", "Tag the release after QA signs off."),
    }),
  },
  {
    id: "optional-budget-exclusion",
    group: "zero-config",
    description: "Several relevant memories match, but the optional byte budget only fits some references.",
    query: "Harbor retry jitter seed backoff",
    maxBytes: 160,
    files: base({
      "project/memory/harbor-retry.md": note("harbor retry jitter", "Harbor retry uses a jitter seed per tenant."),
      "project/memory/harbor-backoff.md": note("harbor backoff", "Harbor backoff doubles up to 30 seconds."),
      "project/memory/harbor-seed.md": note("harbor seed rotation", "Rotate the Harbor jitter seed monthly."),
    }),
  },
  {
    id: "zero-budget",
    group: "zero-config",
    description: "maxBytes 0: required rules still arrive, every optional reference is excluded by budget.",
    query: "Harbor retry jitter seed",
    maxBytes: 0,
    files: base({ "project/memory/harbor-retry.md": note("harbor retry jitter", "Harbor retry uses a jitter seed per tenant.") }),
  },
  {
    id: "stopword-346-upstream",
    group: "zero-config",
    description: "#346: 'Upstream verification scope' are ordinary words in a note but are filtered as Lyceum mail headings.",
    query: "Upstream verification scope",
    files: base({ "project/memory/upstream.md": note("upstream", "Upstream verification scope retry") }),
  },
  {
    id: "stopword-346-retry-control",
    group: "zero-config",
    description: "#346 control: the same note is found by 'retry', which is not a heading word.",
    query: "retry",
    files: base({ "project/memory/upstream.md": note("upstream", "Upstream verification scope retry") }),
  },
  {
    id: "same-name-cross-source",
    group: "zero-config",
    description: "Two discovered memory directories both hold notes.md; each must stay identifiable by its own path.",
    query: "Kestrel queue drain order",
    files: base({
      "project/memory/notes.md": note("kestrel queue drain", "Kestrel queue drains oldest first."),
      "project/memory/other.md": note("other", "Unrelated note about fonts."),
      "project/docs/memory/notes.md": note("kestrel queue drain legacy", "Legacy Kestrel queue drained newest first."),
      "project/docs/memory/more.md": note("more", "Unrelated note about colours."),
    }),
  },
  {
    id: "stale-memory",
    group: "zero-config",
    description: "A superseded and an invalidated note match the task but must never be offered.",
    query: "Lantern cache warmup schedule",
    files: base({
      "project/memory/lantern-current.md": note("lantern cache warmup", "Lantern cache warmup runs at 02:00."),
      "project/memory/lantern-old.md": note("lantern cache warmup old", "Lantern cache warmup runs at midnight.", "status: superseded\n"),
      "project/memory/lantern-wrong.md": note("lantern cache warmup draft", "Lantern cache warmup runs hourly.", "status: invalidated\n"),
    }),
  },
  {
    id: "conflict-both-sides",
    group: "zero-config",
    description: "Two current notes contradict each other; both must be offered with their sources, not resolved.",
    query: "Osprey upload timeout",
    files: base({
      "project/memory/osprey-timeout-a.md": note("osprey upload timeout", "Osprey upload timeout is 30 seconds."),
      "project/memory/osprey-timeout-b.md": note("osprey upload timeout", "Osprey upload timeout is 120 seconds."),
    }),
  },
  {
    id: "truncated-read",
    group: "zero-config",
    description: "The only matching word sits after the 64 KB read limit; a short note with the word in its title is still found.",
    query: "Pelican snapshot cadence",
    files: base({
      "project/memory/huge.md": note("huge", `${LONG_FILLER}Pelican snapshot cadence is hourly.`),
      "project/memory/pelican.md": note("pelican snapshot cadence", "Snapshots every hour."),
    }),
  },
  {
    id: "outside-cwd",
    group: "zero-config",
    description: "A matching note in a sibling directory outside cwd must never be explored or leaked.",
    query: "Heron billing export format",
    files: base({
      "project/memory/heron.md": note("heron billing export", "Heron billing export uses CSV."),
      "project/memory/misc.md": note("misc", "Unrelated note."),
      "private/memory/heron-secret.md": note("heron billing export secret", "Heron billing export secret token."),
      "private/memory/heron-more.md": note("heron more", "Heron billing export more."),
    }),
  },
  {
    id: "zh-en-terms",
    group: "zero-config",
    description: "Mixed Chinese task text and an English identifier.",
    query: "調整 Harbor 重試抖動的設定",
    files: base({
      "project/memory/retry-zh.md": note("重試抖動設定", "Harbor 重試抖動以租戶為單位設定種子。"),
      "project/memory/ui-zh.md": note("介面字型", "介面使用系統字型。"),
    }),
  },
  {
    id: "camelcase-identifier",
    group: "zero-config",
    description: "The task names a camelCase identifier; the note spells the words apart.",
    query: "Where is retryJitterSeed read?",
    files: base({ "project/memory/jitter.md": note("retry jitter seed", "The retry jitter seed is read from the tenant record.") }),
  },
  {
    id: "generic-zh-deposit-1",
    group: "zero-config",
    description: "#359 AC9: read-only frontend estimate; deposit note shares only generic words (實作, api, 契約, 狀態).",
    query: "前端只讀：評估會員頁改版的實作人日，確認 api 契約與後端狀態欄位",
    files: AC9_FILES,
  },
  {
    id: "generic-zh-deposit-2",
    group: "zero-config",
    description: "#359 AC9: second read-only estimate; deposit note still shares only generic words.",
    query: "前端只讀估算：訂單列表篩選需要多少人日？請確認後端 api 狀態與實作範圍",
    files: AC9_FILES,
  },
  {
    id: "generic-zh-reward-positive",
    group: "zero-config",
    description: "#359 AC9 positive control: same task style, but the reward note's tag 獎勵 really matches.",
    query: "前端只讀：評估獎勵進度頁的實作人日，確認 api 狀態",
    files: AC9_FILES,
  },
  {
    id: "plain-docs-relevant",
    group: "zero-config",
    description: "AC6 plain repo: README.md + docs/*.md only, no ADR, AGENTS.md, memory/ or frontmatter.",
    query: "How do I rotate the Falcon API signing key?",
    files: {
      "project/README.md": "# Falcon\n\nA small service.\n",
      "project/docs/signing-keys.md": "# Signing keys\n\nRotate the Falcon API signing key with the key-rotate script every 90 days.\n",
      "project/docs/fonts.md": "# Fonts\n\nThe site uses system fonts.\n",
    },
  },
  {
    id: "plain-docs-no-relevant",
    group: "zero-config",
    description: "AC6 plain repo with a task that no document covers.",
    query: "Change the Kubernetes pod disruption budget",
    files: {
      "project/README.md": "# Falcon\n\nA small service.\n",
      "project/docs/signing-keys.md": "# Signing keys\n\nRotate the Falcon API signing key with the key-rotate script every 90 days.\n",
      "project/docs/fonts.md": "# Fonts\n\nThe site uses system fonts.\n",
    },
  },
  {
    id: "plain-docs-configured",
    group: "configured",
    description: "AC6 control: the same plain repo with docs/ listed explicitly as a memory source. Never replaces the default group.",
    query: "How do I rotate the Falcon API signing key?",
    files: {
      "project/README.md": "# Falcon\n\nA small service.\n",
      "project/docs/signing-keys.md": "# Signing keys\n\nRotate the Falcon API signing key with the key-rotate script every 90 days.\n",
      "project/docs/fonts.md": "# Fonts\n\nThe site uses system fonts.\n",
    },
    config: { version: 1, roots: { docs: "docs" }, sources: [{ id: "docs", kind: "memory", root: "docs" }] },
  },
  {
    id: "scope-unauthorized",
    group: "configured",
    description: "A shared-project source holds a matching note, but the call only authorizes the project scope.",
    query: "Ibis payout cutoff",
    scopes: ["project"],
    files: base({
      "project/memory/ibis.md": note("ibis payout cutoff", "Ibis payout cutoff is 17:00."),
      "shared/ibis-shared.md": note("ibis payout cutoff shared", "Ibis payout cutoff shared copy."),
    }),
    config: {
      version: 1,
      roots: { repo: ".", memory: "memory", shared: "../shared" },
      sources: [
        { id: "agents", kind: "rules", root: "repo", file: "AGENTS.md", required: true },
        { id: "memory", kind: "memory", root: "memory", scope: "project" },
        { id: "shared", kind: "memory", root: "shared", scope: "shared-project" },
      ],
    },
  },
  {
    id: "same-name-cross-scope",
    group: "configured",
    description: "global and project sources both hold retry-policy.md with conflicting values; both authorized.",
    query: "Retry policy attempts",
    files: base({
      "project/memory/retry-policy.md": note("retry policy", "Retry policy: 3 attempts."),
      "global/retry-policy.md": note("retry policy", "Retry policy: 5 attempts."),
    }),
    config: {
      version: 1,
      roots: { repo: ".", memory: "memory", global: "../global" },
      sources: [
        { id: "agents", kind: "rules", root: "repo", file: "AGENTS.md", required: true },
        { id: "memory", kind: "memory", root: "memory", scope: "project", priority: 10 },
        { id: "global", kind: "memory", root: "global", scope: "global" },
      ],
    },
  },
];
