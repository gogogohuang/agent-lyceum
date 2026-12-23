export type Step = { text: string; done: boolean }
export type DigestSection = { label: string; lines: string[] }
export type Mail = { from: string; type: string; subject: string; brief?: string; digest?: DigestSection[] }
export type Sent = { to: string; type: string; subject: string }
export type Wake = {
  round: number
  agent: string
  ok: boolean
  duration_ms: number
  error?: string
  output_tokens?: number
  cache_read_tokens?: number
  cache_write_tokens?: number
  handling?: Mail[]
  sent?: Sent[]
}
export type Run = {
  run_id: string
  started_at?: string
  live?: boolean
  task_source?: string
  state: 'running' | 'interrupted' | 'ended' | 'waiting'
  end_reason?: string
  outcome?: string
  review_status?: 'pending' | 'passed'
  outcome_verified: boolean
  rounds: number
  max_rounds: number
  output_tokens: number
  cache_read_tokens?: number
  cache_write_tokens?: number
  task_summary: string
  steps?: Step[]
  current_step?: string | null
  active: Record<string, { since: string; round?: number; handling?: Mail[] }>
  queue: { agent: string; held?: true; from: string; type: string; subject: string; brief?: string; digest?: DigestSection[] }[]
  /** Only when the run has same-role instances: each role's open instances, the role first. */
  instances?: Record<string, string[]>
  wakes: Wake[]
  notes?: unknown[]
  blocked_integrations?: unknown[]
  result_head?: unknown[]
}
export type Agent = { name: string; lead: boolean; role?: string; instance?: number; unread: number; runtime?: string; can_message?: string[]; last_wake?: { at: string; ok: boolean }; model?: string; fallback?: { from: string; kind: string }; cooldowns?: { model: string; kind: string; remaining_sec: number }[] }
export type Report = { project: { name: string; lead: string }; agents: Agent[]; run?: Run }
export type History = { run_id: string; state: Run['state']; outcome?: string; outcome_verified: boolean; end_reason?: string; rounds: number; max_rounds: number; output_tokens: number; task_summary: string; started_at?: string }
export type Snapshot = { report: Report | null; /** Every running run of the project, by run id (status --json shows only one). */ runs?: Record<string, Report>; error: string | null; history?: History[] }
/** One Snapshot per watched project, keyed by the configured name ('' = inferred from the session directory). */
export type Snapshots = Record<string, Snapshot>

export type Phase = 'idle' | 'waiting-old' | 'probing' | 'starting' | 'owner' | 'follower' | 'backoff' | 'failed'
export interface WebState {
  phase: Phase
  url?: string
  pid?: number
  home?: string
  reason?: string
  hint?: string
  /** `now()` reading at which backoff ends. */
  retryAt?: number
  /** Probing by fetch was given up: followers try to spawn instead. */
  degraded?: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'status-monitor': { snapshot: Snapshots; tab: string; view: 'graph' | 'text'; expanded: boolean; band: boolean; web: WebState | null }
  }
}
