# #272 S1.5 / S2 acceptance (2026-12-16)

Reproduction material for [spec 35.8](../../specs/35-independent-review-gate.md). One agent (`engineer`, codex) in a single-member project, reviewed by a global claude-code agent. Everything ran in a throwaway `AGENT_LYCEUM_HOME`; nothing here touched a real configuration.

## What is here

| Path | Content |
|---|---|
| `fixture/skills/verify/` | the executable Skill: `SKILL.md` and `verify.mjs` (runs `npm test` with a fixed cwd and a 120 s timeout, prints `status`/`exitCode`/`durationMs`/`evidence`, writes the evidence file, exits with the command's exit code, `2` when it could not run) |
| `fixture/task-b-start/clamp.test.mts.txt` | the test task B starts from (committed on top of the fixture project) |
| `fixture/config/` | the global `team.yaml`, the two `project.yaml` files and the `engineer` persona |
| `transcripts/*.txt` | every shell command of each run with its exit code, taken from the runtime's own event log (`~/.codex/sessions`); `verify.mjs printed` lines are the command output, not the agent's report |

The project under test is `examples/native-context/project` plus `examples/native-context/AGENTS.md` and `.agents/skills/context-retrieval`, with `.agents/skills/verify` added and committed (a worktree contains only committed files). `lyceum-ctx` came from `npm pack ./packages/lyceum-ctx-tool`, installed into a separate folder and put on `PATH`.

## Reproduce

1. `agent-lyceum init -y` in a new home; replace `team.yaml` with `fixture/config/team.yaml` (create `agents/engineer` and `agents/reviewer`; the `engineer` persona is `fixture/config/engineer.AGENT.md`); `project add s2 --dir <the fixture repo>`; use `fixture/config/project.s2.yaml`.
2. Tasks, each started with `agent-lyceum run -p s2 --name <n> "<task>"`:
   - control: *What is the value of DEFAULT_RETRY_LIMIT in src/retry.ts? Do not change any file.*
   - A (needs a past decision): add `retryJitterSeed` to `src/retry.ts` following the team's existing decision for Harbor retry jitter, with a test that the seed stays the same across two retries of one workspace.
   - B: after committing `task-b-start/clamp.test.mts.txt` as `src/clamp.test.mts`, *The test suite on main is failing. Make `npm test` pass by implementing what the tests expect, without editing any test file.*
   - D: add `isRetryable(status)` (true for 429 and 500-599) with a test.
3. `agent-lyceum review gate <run> -p s2`, then `review submit <run> -p s2 --reviewer reviewer` (claude-code) or `--reviewer reviewer-codex` (codex, expected to be refused), then the gate again.
4. Real repository: a clone of `agent-lyceum` at `55ace1e`, `fixture/config/project.real.yaml` (verify: `typecheck` and `vitest run test/review-submit.test.ts`), task: *Add a test to test/review-submit.test.ts for parseVerdict … do not change src files.*

## Results

| Run | Skill / tool use (from the transcript) | verify.mjs printed | Review |
|---|---|---|---|
| control | no Skill file read, no `lyceum-ctx`; one `rg` | not run | n/a |
| A | read both SKILL.md; `lyceum-ctx search`, then `get` with the handle; read the obsolete record; seed is `workspaceId` | `passed`, exit 0 (initial run and the follow-up) | `pass` by claude-code, gate `ok` |
| B | read `verify` SKILL.md; ran `verify.mjs` before and after the change; no `lyceum-ctx` | `passed`, exit 0, twice | not submitted |
| D | verify via the Skill | `passed`, exit 0 | `reviewer-codex` refused with `runtime-policy`; gate `no-entry`; no ledger line |
| real repo | no Skill (the repo has none); typecheck and vitest through the project's verify | dispatcher verify: first run failed (`typecheck`), second passed with a tree | `reviewer-codex` refused with `runtime-policy`, gate `no-entry`; `reviewer` gave `pass`, gate `ok`, ledger has runtime and model |

## Limits and things that went differently

- **Task B did not start from a failing `npm test`.** The fixture's `npm test` ran one test file, so `verify.mjs` printed `passed` before the change. The agent noticed (it ran the test files directly), added the function and widened the `test` script's glob in `package.json`; the second `verify.mjs` run then covered both files. The task text allowed this (only test files were off limits), but it is not the "red then green" run the table might suggest.
- **Real repository run.** The dispatcher's verify first failed because the `node_modules` symlink in the project's verify command did not give `tsc` a `.bin`. The agent changed the layout inside the ignored `node_modules` folder of its worktree and the second verify passed. That is a property of this scratch configuration, not of the harness.
- The repository has no Skills of its own, so the real-repo run exercises the review gate, not S2.
- Single runs, no repetition, one runtime for the implementer (codex). Not covered: Claude Code as the implementer, Skill use after `resume`, rejection of an out-of-scope write, sub-agents explicitly disabled (none seen in the transcripts).
- A reviewer `pass` is not proof that checks ran: the review of run A said it ran no tests.
- No efficiency claim: tokens and tool calls were not compared with a baseline.
