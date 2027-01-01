export type DigestSection = { label: string; lines: string[] };

export type Mail = {
  from: string;
  type: string;
  subject: string;
  brief?: string;
  digest?: DigestSection[];
  held?: true;
};

export type Sent = { to: string; type: string; subject: string };

export type Wake = {
  round: number;
  agent: string;
  at: string;
  duration_ms: number;
  ok: boolean;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  handling?: Mail[];
  sent?: Sent[];
  error?: string;
  runtime?: string;
  model?: string;
  fallback_from?: string;
  kind?: string;
  tier?: string | number;
};

export type Step = { text: string; done: boolean };

export type Delivery = {
  report?: { complete: boolean; changes: string; tests: string; head?: string };
  state: "running" | "waiting" | "blocked" | "in_review" | "deliverable" | "stopped";
  reason: string;
  detail: string;
  next: { text: string; command?: string[] }[];
  evidence: {
    verification: "passed" | "failed" | "missing" | "stale" | "not_configured" | "unknown";
    review: "passed" | "changes_requested" | "failed" | "exhausted" | "missing" | "stale" | "not_required" | "unknown";
    gate: "passed" | "rejected" | "not_required" | "unknown";
    head?: string;
  };
  details?: {
    files?: number;
    gateReason?: string;
    policyUnknown?: boolean;
    reviewerRuntime?: string;
    checks?: { name: string; passed: boolean; result: string }[];
  };
};

export type Run = {
  delivery?: Delivery;
  run_id: string;
  name?: string;
  tidy?: boolean;
  state: "running" | "interrupted" | "ended" | "waiting";
  /** False when the dispatcher process is gone. A running state can still say this. */
  live?: boolean;
  end_reason?: string;
  outcome?: string;
  outcome_verified: boolean;
  outcome_note?: string;
  /** Solo pipeline: the agent that ran the task. Absent for a team run. */
  solo_agent?: string;
  /** Solo pipeline: how the independent review ended; absent when the pipeline did not run. */
  review?: "pass" | "exhausted" | "fail" | "skipped";
  /** Solo pipeline: a person has to review this delivery before it is merged. */
  needs_human_review?: boolean;
  /** A Solo run that is `partial` only because of its cross-runtime review: still waiting, or the delivery gate passes now. */
  review_recovery?: "retry" | "reconcile";
  review_failure?: "auth" | "rate_limit";
  review_policy?: { required?: boolean; intent?: "unknown" | "inherit" | "required"; source?: string; conflict?: boolean };
  review_status?: "pending" | "passed";
  started_at: string;
  ended_at?: string;
  rounds: number;
  max_rounds: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  task_summary: string;
  steps?: Step[];
  current_step: string | null;
  active: Record<string, { since: string; round?: number; handling?: Mail[] }>;
  queue: (Mail & { agent: string })[];
  session_history?: {incomplete:boolean; measured:number; attempts:number; coverage?:number|null; peak?:number|null; timeline:Array<{
    completed?:boolean|null; agent:string; runtime:string; attempt:string; decision:string; reason:string; round:number|null;
    before:number|null; after:number|null; window:number|null; checkpointBytes:number|null; recovery:string;
    usage?: { inputTokens?:number; cacheReadTokens?:number; cacheWriteTokens?:number; outputTokens?:number };
    accounting?:string;
    handoffBytes?:number|null; checkpointReloadBytes?:number|null;
    projected?:number|null; plannedPromptBytes?:number|null; actualPromptBytes?:number|null;
    session:string|null; previous:string|null;
  }>};
  wakes: Wake[];
  notes?: string[];
  blocked_integrations?: { agent: string; branch: string; reason: string; report: string }[];
  pr_number?: string;
  verification?: string;
  result_head?: string[];
  failure?: { agent: string; error?: string; attempts: number };
  ask?: { path: string; total: number; unanswered: number };
  instances?: Record<string, string[]>;
};

export type Agent = {
  name: string;
  runtime?: string;
  lead: boolean;
  role?: string;
  instance?: number;
  unread: number;
  can_message?: string[];
  last_wake?: { at: string; ok: boolean; error?: string };
  model?: string;
  fallback?: { from: string; kind: string };
  cooldowns?: { model: string; kind: string; remaining_sec: number }[];
};

export type StatusReport = {
  schema_version: 1;
  project: { name: string; dir: string; lead: string };
  agents: Agent[];
  run?: Run;
  memory_advice?: string[];
};

/** One line of `status --json --watch`, unchanged. The web stream only wraps it. */
export type WatchFrame = {
  schema_version: 1;
  report?: StatusReport;
  runs?: Record<string, StatusReport>;
  error?: string;
};

export type QuotaWindow = { label: string; used_percent: number; remaining_percent: number; resets: string };
export type QuotaReport = { runtime: "claude" | "codex" | "cursor"; windows: QuotaWindow[]; error?: string };

export type WebEvent =
  | { type: "snapshot"; projects: { name: string; frame: WatchFrame }[]; quota?: QuotaReport[] }
  | { type: "frame"; name: string; frame: WatchFrame }
  | { type: "removed"; name: string }
  | { type: "quota"; reports: QuotaReport[] };

/** Hand-copied from `src/eval-view.ts` (`web/` cannot import `src/`); `test/eval-view.test.ts` compares the key lists. */
export type EvalWindow =
  | { kind: "empty" }
  | { kind: "insufficient"; from: string; to: string; n: number }
  | { kind: "ok"; from: string; to: string; n: number; cleanRate: number; medianRounds: number; medianTokens: number };

export type EvalChange = { atRunId: string; changed: string[]; before: EvalWindow; after: EvalWindow };

export type EvalReport = {
  project: string;
  runCount: number;
  skipped: number;
  inFlight: number;
  snapshotMissing: number;
  minSample: 5;
  size: number;
  caveat: string;
  playbooks: string[];
  windows: EvalWindow[];
  changes: EvalChange[];
  snapshotState: "none" | "insufficient" | "ok";
};
