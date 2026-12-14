// Hand-labelled synthetic fixtures for the memory retrieval + selector quality baseline (#246).
// Bump MEMORY_FIXTURE_VERSION whenever a case, label, budget or memory body changes.
import type { ContextItem } from "../../src/context-select.js";
import type { MemoryScope } from "../../src/memory-retrieval.js";

export const MEMORY_FIXTURE_VERSION = 1;

export interface FixtureMemory {
  scope: MemoryScope;
  /** Path relative to the scope root; the retrieval id is `${scope}:${rel}`. */
  rel: string;
  /** Full file text including optional frontmatter. */
  text: string;
  mtimeMs: number;
}

export interface MemoryCase {
  id: string;
  description: string;
  query: string;
  /** lead: own global/project/task memory; member: shared global/project + own task memory. */
  agent: "lead" | "member";
  memories: FixtureMemory[];
  /** Hand-labelled relevant optional memory ids. */
  relevant: string[];
  /** Ids (memory ids or required item ids) that must survive selection. */
  required: string[];
  /** Ids that must never be included. */
  forbidden: string[];
  /** Optional-context budget in UTF-8 bytes, or null (unbounded). */
  budget: number | null;
  requiredItems: ContextItem[];
  /** Groups of memory ids that contradict each other; reported, never resolved. */
  conflicts?: string[][];
  /** Known miss that is expected in the baseline. */
  limitation?: string;
}

const task = (id: string, content: string): ContextItem => ({ id, source: "protocol", content, required: true, priority: 2000 });
const TASK = task("task:main", "<task>synthetic task block</task>");
const mem = (scope: MemoryScope, rel: string, text: string, mtimeMs = 1_700_000_000_000): FixtureMemory => ({ scope, rel, text, mtimeMs });
const note = (name: string, body: string, extra = ""): string => `---\nname: ${name}\n${extra}---\n${body}\n`;

export const MEMORY_CASES: MemoryCase[] = [
  {
    id: "general-relevant",
    description: "One relevant memory among distractors; a shared-project memory is not admitted to a lead.",
    query: "Rotate the cache eviction thresholds for the widget renderer",
    agent: "lead",
    memories: [
      mem("project", "cache-eviction.md", note("cache eviction thresholds", "Widget renderer cache eviction thresholds are rotated weekly.")),
      mem("project", "billing-notes.md", note("billing notes", "Invoices close on the last day of the month.")),
      mem("global", "style.md", note("style", "Prefer small commits and clear names.")),
      mem("shared-project", "cache-eviction-shared.md", note("cache eviction thresholds", "Widget renderer cache eviction thresholds shared copy.")),
    ],
    relevant: ["project:cache-eviction.md"],
    required: ["task:main"],
    forbidden: ["shared-project:cache-eviction-shared.md"],
    budget: null,
    requiredItems: [TASK],
  },
  {
    id: "no-relevant-memory",
    description: "No memory relates to the query; anything retrieved is a false retrieval.",
    query: "Calibrate the telescope mirror alignment",
    agent: "lead",
    memories: [
      mem("project", "calibration-lab.md", note("calibration notes", "Calibrate the lab scale every morning.")),
      mem("global", "mirror-bathroom.md", note("bathroom", "Replace the mirror light bulbs yearly.")),
      mem("project", "payroll.md", note("payroll", "Payroll runs on the fifteenth.")),
    ],
    relevant: [],
    required: ["task:main"],
    forbidden: [],
    budget: null,
    requiredItems: [TASK],
  },
  {
    id: "synonym-miss",
    description: "Query says login; memory says authentication. Keyword retrieval cannot bridge synonyms.",
    query: "Fix the login redirect",
    agent: "lead",
    memories: [
      mem("project", "auth-flow.md", note("authentication flow", "Authentication tokens expire after one hour.")),
      mem("project", "release.md", note("release", "Tag releases on Fridays.")),
    ],
    relevant: ["project:auth-flow.md"],
    required: ["task:main"],
    forbidden: [],
    budget: null,
    requiredItems: [TASK],
    limitation: "synonym login/authentication is not matched by exact-token retrieval; recorded, not fixed",
  },
  {
    id: "superseded-memory",
    description: "A superseded memory still matches the query and must be neither ranked nor included.",
    query: "Which queue backend does the ingest worker use",
    agent: "lead",
    memories: [
      mem("project", "queue-old.md", note("ingest worker queue backend", "The ingest worker uses the polling queue backend.", "status: superseded\n")),
      mem("project", "queue-new.md", note("ingest worker queue backend", "The ingest worker queue backend is the stream queue.", "supersedes: [queue-old.md]\n")),
    ],
    relevant: ["project:queue-new.md"],
    required: ["task:main"],
    forbidden: ["project:queue-old.md"],
    budget: null,
    requiredItems: [TASK],
  },
  {
    id: "cross-scope-conflict",
    description: "Global and project memories contradict each other; both are reported, neither is resolved.",
    query: "What is the retry policy for upload jobs",
    agent: "lead",
    memories: [
      mem("global", "retry-policy.md", note("retry policy upload jobs", "Upload jobs retry three times.")),
      mem("project", "retry-policy.md", note("retry policy upload jobs", "Upload jobs never retry.")),
    ],
    relevant: ["global:retry-policy.md", "project:retry-policy.md"],
    required: ["task:main"],
    forbidden: [],
    budget: null,
    requiredItems: [TASK],
    conflicts: [["global:retry-policy.md", "project:retry-policy.md"]],
  },
  {
    id: "optional-budget-exclusion",
    description: "Two relevant memories; the budget fits one, so the lower-ranked is dropped by the selector, not by retrieval.",
    query: "Document the ledger export schedule and ledger reconciliation",
    agent: "lead",
    memories: [
      mem("project", "ledger-export.md", note("ledger export schedule", "Ledger export runs nightly at two.")),
      mem("project", "ledger-reconcile.md", note("ledger reconciliation", "Ledger reconciliation runs weekly.")),
    ],
    relevant: ["project:ledger-export.md", "project:ledger-reconcile.md"],
    required: ["task:main"],
    forbidden: [],
    budget: 400,
    requiredItems: [TASK],
  },
  {
    id: "required-over-budget",
    description: "A required item larger than the budget is still included; optional budget is spent only on optional items.",
    query: "Summarize the parser backlog",
    agent: "member",
    memories: [mem("shared-project", "parser-backlog.md", note("parser backlog", "Parser backlog has twelve open items."))],
    relevant: ["shared-project:parser-backlog.md"],
    required: ["task:big"],
    forbidden: [],
    budget: 600,
    requiredItems: [task("task:big", `<task>${"x".repeat(2000)}</task>`)],
  },
];
