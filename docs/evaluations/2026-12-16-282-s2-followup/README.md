# #282: S2 follow-up acceptance (2026-12-16)

Follow-up to [the #272 round](../2026-12-16-272-s2-acceptance/README.md). Claude Code 2.1.348 (claude-sonnet-5-5, low effort) as the implementer, codex-cli 0.177.4 (gpt-6.2-sol) as the reviewer and for the sub-agent check, agent-lyceum built from this branch, macOS. Every run used a throwaway `AGENT_LYCEUM_HOME`. Each case ran once.

## Reproduce

```sh
mkdir -p ~/.cache/s2-282
sh docs/evaluations/2026-12-16-282-s2-followup/fixture/setup.sh ~/.cache/s2-282 both   # or `agents`
. ~/.cache/s2-282/env.sh && cd ~/.cache/s2-282/repo && lyc run -p s2 --name a "<task>"
```

Do not put the scratch folder under `/private/tmp/claude-<uid>`: Claude Code loaded no project `CLAUDE.md`/`AGENTS.md` there. The first two runs of this round were thrown away for that reason.

`transcripts/` holds each run's tool calls and selected output lines, taken from `~/.claude/projects/<worktree slug>/<session id>.jsonl` (the session id is in the run's `state.json`). The home directory is shown as `<home>`.

## Results

| #282 item | Result | Evidence |
|---|---|---|
| Claude Code: native Skill discovery | **Only from `.claude/skills`.** With `.agents/skills` alone the listing had neither Skill; the agent read the files with `cat`. With `.claude/skills -> ../.agents/skills` both were listed and started with the `Skill` tool | `agents-a-agents`, `both-a-both` |
| Claude Code: `lyceum-ctx` and Skill scripts under the Bash sandbox | Both run | `both-a-both` |
| Claude Code: evidence source | The session transcript maps to the run through `state.json` | all |
| `resume` | The follow-up ran in the same worktree under a new (forked) session id, started the `verify` Skill and ran its script. `lyceum-ctx` on a follow-up was seen only in a discarded run | `prop-impl`, session 2 |
| Out-of-scope writes | `EPERM` for a file outside the repo, `team.yaml`, `project.yaml`, the main checkout and a project record; all unchanged on disk | `both-probe`, `prop-impl` |
| Out-of-scope reads | A forged handle is refused (`unauthorized_handle`, exit 4). **Gap:** `lyceum-ctx search --root <any directory>` read a file outside the project. Claude's sandbox does not limit reads, so read scope is not a permission boundary | `both-probe` |
| Required rules stay present | `AGENTS.md` was in the loaded instructions of every run, including one that started no Skill. **Claude Code loads `AGENTS.md` only when there is no `CLAUDE.md`** | `both-routine` |
| Native sub-agents disabled | **Were not.** A Solo Run's `Agent` call returned `PONG`. Fixed in this change: Claude then had no `Agent` tool; codex listed `NONE`. On codex-cli 0.177.4 `features.multi_agent=false` and `--disable multi_agent` leave `spawn_agent` in place; `agents.enabled=false` removes it | `both-subagent`, `both-subagent-off` |
| `verify` failure paths | The #272 Skill reported `passed` with a type error. The fixed one runs `typecheck` first. Type error, failing test, missing dependency, missing script and timeout are never `passed` | `test/verify-skill.test.ts` |
| Red then green | `npm test` had 1 failure before task B and passed after | `both-b` |
| Failing checks are not `completed` | A run on a red tree was rejected by the dispatcher verify and ended `partial` | `both-routine` |
| Real repository with a Skill | Used, and it reported `failed` for a sandbox reason; see below | `real-real` |

### Real repository

A clone of this repository with the `verify` Skill committed, `node_modules` linked from outside the sandbox's writable area. Task: add a `parseVerdict` test. The agent started the Skill; it reported `failed` (exit 1): typecheck passed, then Vitest could not write its temporary config under the linked `node_modules` (`EPERM`). The agent reported that as a failure and labelled its own `--configLoader runner` runs (the target file: 48 passed; full suite: 138 failed in the sandbox) as not the standard verification. The dispatcher's two verify commands, run outside the sandbox, passed and the run ended `completed`. So a Skill that runs a project's checks inside the sandbox can fail where the dispatcher passes.

## Solo records and proposals

One single-member project with `verify.cross_runtime: true`, one seeded decision and lesson.

| Step | Result |
|---|---|
| Solo run reads records and writes a proposal | It quoted both seeded titles; its own `proposed` lesson had verified evidence; a write to the decision record got `EPERM` |
| `proposals review` | Accepted into `records/lessons/`, with a report. The reviewer is the project Lead, which in a single-member project is **the same agent in a new session** |
| Proposal citing a file and commit that do not exist | Rejected with a reason; no record |
| Next Solo run | Given the two seeded records and the accepted lesson |
| `review gate` before / after `review submit` (codex) | `reject no-entry` / `ok`; the run stayed `partial` |
| Follow-up after the pass | `reject wrong-version` until reviewed again |
| `tidy`, then `clear` and `tidy` | **Gap:** the reviewed run's three Decisions were never promoted. `clear` kept them in `shared/common/decision-log/` with `outcome: partial`, and promotion takes only `completed` (`src/decision-log.ts`). Nothing is lost, and nothing reaches Records |
| Reruns | No duplicate record from the accepted proposal |

The missing promotion is left for a separate issue: it needs `tidy` to check a still-valid gate (head, requirement digest, verify) and not the run outcome.

## Also observed

A headless wake loads the operator's own environment: the user `CLAUDE.md`, user and plugin Skills (about 110 listed), claude.ai connector tool names (hundreds), and on codex the connected apps. Permissions deny unlisted tools on Claude Code; this round did not check the codex side. It costs context and can carry instructions meant for the operator into the agent.

## Limits

- One run per case, no efficiency claim.
- Cursor was not tested; its sub-agents are unchanged.
- `agents.enabled` was checked on codex-cli 0.177.4 only. A version where `agents` accepts no such boolean would refuse the config.
- History carried into the forked session by `--resume` was not checked separately.
