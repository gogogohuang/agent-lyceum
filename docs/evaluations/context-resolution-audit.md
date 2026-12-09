# Evaluation: Context resolution source audit (#213 S0)

Date: 2026-12-10. Commit under audit: `30e53ea13a54e8c44754a253f49775caa5dcc7fb`.
Scope: S0 only as a gate for S1 (minimal opt-in Context Resolver). S2 cache and S3 measurement are out of scope.

Evidence lines use `path:line @ 30e53ea`. Claims without a checkable source are marked **unmeasured** or **unverified**.

## 1. Prompt assembly

| Piece | Role | Evidence |
|---|---|---|
| `buildSystemPromptParts` | System prompt: persona, protocol, teammate list, repo path via `repoDirFor` | `src/prompt.ts:487` |
| `buildUserPromptWithSelection` | User prompt as attributed steps; optional items go through `#211` `selectContext` | `src/prompt.ts:748–886` |
| `ContextItem` / `selectContext` | Pure selector: required kept; optional budget or legacy-all | `src/context-select.ts:13–27`, `:53` |
| Call site | Wake builds system + user; passes `maxOptionalBytes: project.dispatcher.max_optional_bytes ?? null` | `src/run-session.ts:891–899` |
| `PromptSource` | Fixed set used by wake-metrics attribution: `protocol \| persona \| project \| memory \| mailbox \| redo` | `src/prompt.ts:134` |

Optional items today are mainly queued-message title lines (`required: false`); memory blocks are required (`src/prompt.ts:841–877`). There is no environment-facts item yet.

## 2. Scopes that already exist

| Scope | What it is | Evidence |
|---|---|---|
| Project | `ResolvedProject` (dir, agents, dispatcher, paths, optional `workspaces`) | `src/config.ts` (`ResolvedProject`), merge at `:169` |
| Run | `RunState` in `src/run-store.ts` (sessions, counters, `origin_url` / base refs for checkout runs) | `src/run-store.ts:160` (`origin_url?`), schema around `:298` |
| Agent | `ResolvedAgent` (runtime, memory dirs, sandbox, …) | `src/config.ts` (`ResolvedAgent`) |
| Worktree / workspace | `AgentWorkspace`; `project.workspaces`; `repoDirFor` → `workspaces[agent].dir ?? project.dir` | `src/policy.ts:155–157`; wake overlays spaces at `src/run-session.ts:883–886` |
| Task / wake | Unread mail + optional `userTask`; handoff when reopened | `src/run-session.ts:892–898`; `buildUserPromptWithSelection` args |

**Resume:** `resume?: RunState` keeps the same run dir, sessions and counters (`src/run-session.ts:163–166` @ 30e53ea). Workspace *plan* is decided before the lock and not recomputed by the session (`:164–166`). Per wake, prompts are rebuilt from current mail, memory files and config (`:891–899`). There is no durable “environment facts” field on `RunState`; a resumed wake would need to re-resolve any such facts (nothing to trust as stale).

## 3. Environment resolution that already exists (do not duplicate behaviour)

| Helper | Purpose | Network? | Evidence |
|---|---|---|---|
| `resolveRemoteBase` | Pick remote base ref/sha for new worktrees; may `git fetch origin` | Yes (fetch) | `src/worktree.ts:373–380`; records `originUrl` |
| Run state `origin_url` | Snapshot of origin when the workspace plan was made | n/a (stored) | `src/run-session.ts:421–423`; `src/run-store.ts:160` |
| `readOrigin` | `git remote get-url origin` for PR→proposal import | Local git | `src/proposals-from-pr.ts:221–227` (private) |
| `defaultBase` | Default PR base: `origin/HEAD`, else `gh repo view`, else `main` | `gh` may network | `src/open-pr.ts:51` @ 30e53ea |
| Doctor `gh` + `origin` | Info whether a run can open a PR | Path + local remotes | `src/doctor.ts:209–222` |
| `GitRunner` | Injectable git seam (used for fetch / tests) | Depends on args | `src/worktree.ts:338–348` |

These serve planning, doctor, and PR flows. None inject a host/owner/repo fact into the wake prompt. Reusing `resolveRemoteBase` for S1 would pull in fetch; S1 should stay local `get-url` only.

## 4. Runtime injection points (adapters)

| Runtime | How prompts reach the CLI | Evidence |
|---|---|---|
| Claude Code | `--append-system-prompt-file` + user prompt on **stdin** | `src/adapters/claude.ts:91–103` |
| Codex | System and user concatenated on **stdin** | `src/adapters/codex.ts:92` |
| Cursor (`agent`) | One **argv** prompt (`system + ===== + user`); empty stdin | `src/adapters/cursor.ts:109–153` |

**Plain statement:** agent-lyceum cannot intercept a runtime’s internal tool calls. The only levers for environment facts are the prompt text (and process env such as `AGENT_LYCEUM_AGENT`). Any “resolver” that hopes to stop `git remote -v` inside the model loop can only do so by putting the answer in the prompt early enough that the model skips the tool — behaviour that is not enforceable in code.

## 5. Repeated-exploration case (concrete, benefit unmeasured)

Past logs under `~/agent-lyceum-config/projects/` were readable. Two tidy-work stdout logs show agents running `git remote -v` while discovering the repo:

1. `projects/gogogohuang_agent-lyceum/tidy-work/20261127T015053Z/product-lead/log/stdout.log` — shell command includes `git remote -v | head -2` (same command string appears twice in that log: started + completed tool events).
2. `projects/gogogohuang_agent-lyceum/tidy-work/20261127T073127Z/cli-architect-reviewer/log/stdout.log` — `/bin/bash -lc '... ; git remote -v'` (again started + completed).

A broader scan of `runs/**/stdout.log` for `shellToolCall` commands that are solely `git remote` / `gh repo view` did not yield a clean multi-attempt “fail → diagnose → succeed” PR sequence in this pass (many hits were prompt text mentioning `gh pr create`, not tool executions).

**Benefit:** unmeasured. No token, latency, or success-rate delta is claimed. Issue #213’s PR-query story remains design motivation, not a counted baseline from these logs.

## 6. Gate decision for S1

**S1 is justified**, with the design below adapted to the code:

1. **Integration point exists:** wake prompt build at `src/run-session.ts:891–899` next to `#211` selection. Resolved facts should become optional `ContextItem`s (reuse `selectContext`), rendered in the user prompt — not a new selector and not a new `PromptSource` (wake-metrics attribution depends on the fixed set at `src/prompt.ts:134`).
2. **No better existing hook for prompt injection:** `origin_url` on `RunState` is plan-time and may be absent or stale relative to an agent’s worktree; `resolveRemoteBase` fetches. Do not change `open_pr` / `proposals-from-pr` / `doctor` behaviour.
3. **Opt-in config fits the `#211` pattern:** `dispatcher.max_optional_bytes` is already an optional dispatcher key with sources wiring and docs that note older binaries reject unknown keys (`src/schema.ts:139`, `src/config.ts:470–471`, `docs/configuration.md:61`). `dispatcher.context_providers` can follow the same shape.
4. **Benefit is unmeasured** but a real local `git remote` exploration pattern exists (§5); S1 stays a small local provider with feature-off byte identity so cost is near zero when unset.

**S1 adaptations recorded here (vs a generic framework):**

- One provider only: `repository`, reading `git remote get-url origin` in `repoDirFor(project, agent)` with an injectable runner (same idea as `GitRunner`).
- Non-git / no origin → `unavailable` (omit from prompt); unparseable URL → `ambiguous` (omit); never log or inject credentials (strip userinfo).
- Unset/empty `context_providers` → no provider runs; prompts byte-identical to today (golden tests unchanged).
- No cache (S2); no metrics schema change (S3 / #209).

If S1 were refused: the only deliverable would be this audit. The gate does **not** refuse S1.
