# Lyceum Skill acceptance

What has and has not been checked for the [Lyceum Skill](lyceum-skill.md), and the steps for the manual checks. The full criteria are in the linked tickets of [#427](https://github.com/gogogohuang/agent-lyceum/issues/427).

## Release status

| Version | Skill | CLI | Status |
|---|---|---|---|
| v0.1 Preview | No `0.1.x` version is assigned; the tree holds `1.0.0-rc.1` | 0.84.0 | **Pending release** |
| v1.0 | `1.0.0-rc.1` | Not assigned | **Pending release** |

There is no release tag, version link or clean reinstall for either version.

## How to read the matrix

- **Fixture**: automated tests with temporary directories, a fake CLI or non-generating CLI commands. A fixture result is not acceptance in a real host.
- **Claude Code** and **Codex**: the check done in the real host with real models.
- `unknown`: no result has been recorded in this file. `NOT RUN`: known not to have been done. `partial`: the evidence covers only part of the criterion. Only `PASS` counts as passed, and it needs a command or observation in the Evidence column.
- **Steps**: the section of the [runbook](#runbook).

The owner of a row records the result with date, commit, CLI version and host version. Remove user names, home paths, repository names and task text from evidence.

## v0.1 Preview

### A: [#428](https://github.com/gogogohuang/agent-lyceum/issues/428)

| ID | Criterion (short) | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|
| A-AC1 | Install, trigger and remove once in each host; recognise new, follow-up, status, review and recovery requests | partial | NOT RUN | NOT RUN | Install, update and remove: note 1 | R1 | Fixture: docs-writer (installer), ai-tools-engineer (requests); real: outer acceptance |
| A-AC2 | Resolve the right project in a registered repo; unregistered, ambiguous or missing runtime gives guidance and starts nothing | unknown | NOT RUN | NOT RUN | None recorded here | R3 | Fixture: ai-tools-engineer; real: outer acceptance |
| A-AC3 | Read-only questions never call `run`; several members without a Solo default start nothing before Team consent | unknown | NOT RUN | NOT RUN | None recorded here | R2, R3 | Fixture: ai-tools-engineer; real: outer acceptance |
| A-AC4 | A worker does not trigger the outer skill again; interface fixture without secrets; settings and personas unchanged | unknown | NOT RUN | NOT RUN | None recorded here | R2 | Fixture: ai-tools-engineer; real: outer acceptance |
| A-AC5 | A progress question does not load the development and review texts; single analysis and project task are told apart, with the web limits of `call` | unknown | NOT RUN | NOT RUN | None recorded here | R2 | Fixture: ai-tools-engineer; real: outer acceptance |

### B: [#429](https://github.com/gogogohuang/agent-lyceum/issues/429)

| ID | Criterion (short) | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|
| B-AC1 | Spaces, quotes, line breaks and shell characters pass safely; scope, AC, limits and verification command are kept | unknown | NOT RUN | NOT RUN | None recorded here | R2 | Fixture: ai-tools-engineer; real: outer acceptance |
| B-AC2 | Two independent submissions bind to their own run IDs; a detached run survives the host closing or stays recoverable | unknown | NOT RUN | NOT RUN | None recorded here | R2, R4 | Fixture: ai-tools-engineer; real: outer acceptance |
| B-AC3 | A follow-up keeps the run ID; a running run is not reopened, an unfinished one is confirmed first, ambiguity lists candidates and stops | unknown | NOT RUN | NOT RUN | None recorded here | R2, R4 | Fixture: ai-tools-engineer; real: outer acceptance |
| B-AC4 | A lost receipt is looked up before anything is resent, with no duplicate run; log location and cancelling are explained | unknown | NOT RUN | NOT RUN | None recorded here | R4 | Fixture: ai-tools-engineer; real: outer acceptance |
| B-AC5 | One acceptance each from text, a spec file and a GitHub issue link (through `gh`); missing access is named, no AC is invented | unknown | NOT RUN | NOT RUN | None recorded here | R2 | Fixture: ai-tools-engineer; real: outer acceptance |
| B-AC6 | Existing pre- and post-run acceptance rules are followed; Team, push and PR do not happen without approval | unknown | NOT RUN | NOT RUN | None recorded here | R3 | Fixture: ai-tools-engineer; real: outer acceptance |

### C: [#430](https://github.com/gogogohuang/agent-lyceum/issues/430)

| ID | Criterion (short) | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|
| C-AC1 | Reports match fixtures for running, waiting for an answer, interrupted, quota wait and completed; no invented percentage | unknown | NOT RUN | NOT RUN | None recorded here | R2, R4 | Fixture: runtime-debugger; real: outer acceptance |
| C-AC2 | `needs_human_review`, unknown verification or a rejected required gate is never deliverable; a pipeline review is not submitted again | unknown | NOT RUN | NOT RUN | None recorded here | R5 | Fixture: runtime-debugger; real: outer acceptance |
| C-AC3 | CLI and web agree for the same home, project and run ID; steps are given when another home or view hides a run | unknown | NOT RUN | NOT RUN | None recorded here | R2 | Fixture: runtime-debugger; real: outer acceptance |
| C-AC4 | After a resume from the web, the next skill query shows the same ID and the latest result; no non-existent PR or unchecked URL | unknown | NOT RUN | NOT RUN | None recorded here | R2 | Fixture: runtime-debugger; real: outer acceptance |
| C-AC5 | Without a pipeline, find an eligible independent reviewer, submit on the same run when allowed, check the gate, list what blocks; show evidenced steps, usage, branch and PR | unknown | NOT RUN | NOT RUN | None recorded here | R5 | Fixture: runtime-debugger; real: outer acceptance |

### D: [#431](https://github.com/gogogohuang/agent-lyceum/issues/431)

| ID | Criterion (short) | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|
| D-AC1 | Each host: new task, background run, web view, follow-up, result check, with de-identified run IDs and records | NOT RUN | NOT RUN | NOT RUN | None | R1, R2 | Outer acceptance |
| D-AC2 | Negative cases: interruption and recovery, repeated request, Team not allowed, missing reviewer, unregistered repo | NOT RUN | NOT RUN | NOT RUN | None | R3, R4 | Outer acceptance |
| D-AC3 | Global and project settings are not overwritten; after removal the plain CLI still queries and resumes | partial | NOT RUN | NOT RUN | Note 1 | R6 | Fixture: docs-writer; real: outer acceptance |
| D-AC4 | Matrix, versions, limits and installation are written back to #427; releasable only when all required cases pass | not applicable | NOT RUN | NOT RUN | None | R8 | Outer acceptance |
| D-AC5 | After release approval: publish a v0.1 tag traceable to a commit, reinstall in a clean environment, one smoke run, report on #427 | not applicable | NOT RUN | NOT RUN | Pending release | R8 | Outer acceptance |

## v1.0

v1.0 also needs every row above, repeated with the v1.0 skill and CLI.

### E: [#432](https://github.com/gogogohuang/agent-lyceum/issues/432)

| ID | Criterion (short) | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|
| E-AC1 | New home and Git repo reach the first Solo run after the needed consent, without hand-written YAML, persona or skill | unknown | NOT RUN | NOT RUN | None recorded here | R7 | Fixture: ai-tools-engineer; real: outer acceptance |
| E-AC2 | Only Codex, only Claude, both, none, not logged in; the lack of an eligible independent review is shown | unknown | NOT RUN | NOT RUN | None recorded here | R7 | Fixture: ai-tools-engineer; real: outer acceptance |
| E-AC3 | Refused consent starts nothing and writes no trust setting; required isolation is not downgraded | unknown | NOT RUN | NOT RUN | None recorded here | R7 | Fixture: ai-tools-engineer; real: outer acceptance |
| E-AC4 | Repeated setup overwrites nothing; existing `init`, `project add` and Team behavior pass regression | unknown | NOT RUN | NOT RUN | None recorded here | R7 | Fixture: ai-tools-engineer; real: outer acceptance |
| E-AC5 | Detect Node, Git, repo and runnable test and type-check commands with source and scope; one real pipeline run with two runtimes | unknown | NOT RUN | NOT RUN | None recorded here | R5, R7 | Fixture: ai-tools-engineer; real: outer acceptance |

### F: [#433](https://github.com/gogogohuang/agent-lyceum/issues/433)

| ID | Criterion (short) | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|
| F-AC1 | Both commands print one JSON object on success with project, run_id, mode, agent and state; `status` finds the ID | unknown | NOT RUN | NOT RUN | None recorded here | R4 | Fixture: node-engineer; real: outer acceptance |
| F-AC2 | The run survives its parent; failure, lock conflict, cancellation and unknown start are distinct; never reported as completed | unknown | NOT RUN | NOT RUN | None recorded here | R4 | Fixture: node-engineer; real: outer acceptance |
| F-AC3 | Parallel starts and lost receipts do not mix up or repeat runs; `resume` keeps the ID | unknown | NOT RUN | NOT RUN | None recorded here | R4 | Fixture: node-engineer; real: outer acceptance |
| F-AC4 | Without the new flags output and exit codes are unchanged; an old CLI is not given unsupported flags | unknown | NOT RUN | NOT RUN | None recorded here | R4 | Fixture: node-engineer; real: outer acceptance |

### G: [#434](https://github.com/gogogohuang/agent-lyceum/issues/434)

| ID | Criterion (short) | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|
| G-AC1 | One fixture gives the same state in CLI JSON, skill and web | unknown | NOT RUN | NOT RUN | None recorded here | R5 | Fixture: frontend; real: outer acceptance |
| G-AC2 | Covers completed but needing human review, failed verification, missing evidence, old head, exhausted review, review not required | unknown | NOT RUN | NOT RUN | None recorded here | R5 | Fixture: frontend; real: outer acceptance |
| G-AC3 | Every state has a reason and a next step; missing data never passes; queries start no runtime | unknown | NOT RUN | NOT RUN | None recorded here | R5 | Fixture: frontend; real: outer acceptance |
| G-AC4 | Old runs are readable without migration; existing fields, exit codes and history views pass regression | unknown | NOT RUN | NOT RUN | None recorded here | R6 | Fixture: frontend; real: outer acceptance |

### H: [#435](https://github.com/gogogohuang/agent-lyceum/issues/435)

| ID | Criterion (short) | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|
| H-AC1 | Clean environment, each host: from installation to first task, web view and delivery without hand-written roles or settings | NOT RUN | NOT RUN | NOT RUN | None | R7 | Outer acceptance |
| H-AC2 | Upgrade from Preview keeps home, persona, run IDs, review policy and history; going back to a compatible CLI works | NOT RUN | NOT RUN | NOT RUN | None | R6 | Outer acceptance |
| H-AC3 | Refused consent, one runtime, two runtimes, host closed, abnormal recovery and failed review cause no duplicate run or false report | NOT RUN | NOT RUN | NOT RUN | None | R3, R4, R5, R7 | Outer acceptance |
| H-AC4 | Version matrix, evidence, limits, upgrade and removal are written back to #427; untested items do not count as passed | not applicable | NOT RUN | NOT RUN | None | R8 | Outer acceptance |
| H-AC5 | After release approval: publish a v1.0 tag traceable to a commit, reinstall in a clean environment, one smoke run, report on #427 | not applicable | NOT RUN | NOT RUN | Pending release | R8 | Outer acceptance |

## Read-only queries for #435

In each host install the same candidate in a fresh project. Create a synthetic project memory file with an API timeout note. Capture the Run IDs and digests of configuration and memory before and after each host session. Ask for cost and quality over the last ten tasks, which agents need memory cleanup, and prior API timeout experience with citations. Compare the answers to the CLI on the same fixture. Record coverage and any missing data. Inspect the tool trace for writes and additional model dispatch. Repeat on the release candidate if the routing or tools change.

| Host | Eval tasks | Project inventory | Search and get | Run IDs and file digests |
| --- | --- | --- | --- | --- |
| Codex, preflight and local candidate | Empty sample, cost and quality unknown | No configured project memory for agents | One match, timeout.md content verified | Empty list before and after, seven files unchanged |
| Claude Code | Pending | Pending | Pending | Pending |

## Automatic issue routing for #435

Repeat on Codex and Claude Code with the same installed Skill. With a Solo default, give only “用 Lyceum 完成 #123” or a GitHub issue URL. Use one self-contained ticket and one Epic with two independent same-role edits and a third requiring both. Compare the selected members and acceptance criteria with the ticket tree. Without Team approval confirm no run begins. With existing approval verify the real mode and the separate task messages. Capture sanitized issue IDs, dependency edges, instance IDs, distinct worktrees and start/end times. Require both independent intervals to overlap and the dependent to start after both integrations. Repeat with conflicting write paths and with more work than the instance cap. Check explicit user choices override inference. Do not count a simulated lead as live host evidence.

| Evidence | Codex | Claude Code |
| --- | --- | --- |
| Solo and mixed Epic from issue alone | Pending | Pending |
| Actual concurrent same-role instances and dependent timing | Pending | Pending |

### Codex routing and scheduler check

The Codex host received only “用 Lyceum 完成 #11” and “用 Lyceum 完成 #21” in separate projects with a Solo default. The fixture served synthetic issue data through an offline gh adapter. The host wrote its plan and task. The test harness validated the decision and passed the selected mode and task to the published CLI 0.84.0. The host-to-launch transition still needs end-to-end verification. A separate read through gh retrieved #427 and its eight native children.

| Case | Observed result |
| --- | --- |
| #11 | Solo, fe-member. Only ui/help.html changed. Verification passed. |
| #21 | Team. Two independent messages with parallel set to true. Separate worktrees and instance IDs. |
| #22 | fe-member, 15:04:05.844–15:04:25.930 UTC |
| #23 | fe-member--2, 15:04:05.853–15:04:32.595 UTC. Overlap of 20.077 seconds. |
| #24 | fe-member, 15:04:57.514–15:05:20.457 UTC. The resulting page matched the concatenated contents of both inputs. |

Both commands exited 0 with completed outcomes. Three lead resume attempts exited 1 and recovered via fresh sessions. The cause is unconfirmed. The candidate Web UI correctly withholds delivery for this older Team record because it cannot bind verification to the commands.

![Legacy Team result with completed steps and incomplete verification evidence](lyceum-skill-legacy-delivery.jpg)

## Notes

1. `npx vitest run test/lyceum-skill-install.test.ts` passed on 2026-12-25 (macOS, Node 22.23.4), with 39 tests on `8d964f9` plus the D/H changes. One test copies the integrated skill into a temporary Codex destination and compares `SKILL.md`. It uses temporary directories for both hosts and a stand-in for upgrade tests. It shows that install, update, going back, removal, changed files, foreign folders, symlinks and interrupted updates behave as described; that a Lyceum home stays byte-identical; and that the CLI in this repository can query a finished run and `resume` it without a follow-up (which prints the stored result) after removal. It does not show that a host finds or triggers the skill, or that new work can be added to a run after removal.

## Runbook

These steps use real models and cost money. Do them only with approval. Repeat for each host in a disposable account with a scratch repository. Stop in a Lyceum worker or worker checkout. Never clear worker markers to proceed.

Start in a clean shell outside the repository. Keep only trusted absolute directories on `PATH` and required host settings. Exclude project environment files, loader hooks, `NODE_OPTIONS`, npm and Git overrides. Independently verify these absolute paths outside the scratch repository before use. Stop if any is missing or untrusted.

- `NODE` points to Node 22+ and `CLI` to the pinned CLI's `dist/cli.js`. Record the version from the verified package. Preview uses 0.84.0, which lacks `--version`. Use the candidate CLI for v1.0.
- `SOURCE` points to the verified distribution's `skills/lyceum` directory. Set `HOST` to `codex` or `claude`.
- `H` is a fresh Lyceum home path under a private scratch directory. Keep it throughout R6. Start R7 with a new path.

Set the host override from the same two paths used for direct commands. Stop on error. Never execute `npx` source metadata in the project or copy commands from reports.

```bash
export AGENT_LYCEUM_HOME="${H:?set the scratch home}"
LYCEUM_CLI_JSON=$("$NODE" -p 'JSON.stringify(process.argv.slice(1))' "$NODE" "$CLI") || exit 1
export LYCEUM_CLI_JSON
```

Start the host from this shell. Repeat the exports and restart the host whenever the CLI or home changes. Prefix each CLI command below with `"$NODE" "$CLI" --home "$H"`. For project operations, confirm the registered path and project name match the scratch repository. Stop on ambiguity.

Only for initial Preview setup, run the following command. Skip it for R7 so the user can refuse setup before any writes.

```bash
"$NODE" "$CLI" --home "$H" init --yes
```

### R1 Install and trigger

1. Run `"$NODE" "$SOURCE/scripts/install.mjs" status --host "$HOST"`. Expect `installed: false`. Otherwise stop without forcing an install. Use the same installer and host for all installer actions below, replacing only `status`.
2. Run `install`, start the host, and check that `lyceum` is in its list of skills. For Codex, first compare the directory with the official documentation, and record the link and date. Verify the absolute installed directory `SKILL` against the expected host location and trusted source after each install or update. Invoke installed scripts only as `"$NODE" "$SKILL/scripts/<script>.mjs"` with the actual script name.
3. Ask for each of: a new task, a follow-up, progress, a review check, recovery. Record which script was called.
4. Run `remove`, start a new session and check that the skill is gone. Reinstall before R2.

### R2 Normal task

1. Register the scratch repository with one member or `solo.default_agent`, and run `doctor --project <name>`.
2. Ask for a small fix. Include a quote, a line break and `$(echo x)` in the request, and compare the run's `task.md` with it.
3. Compare the run ID from the skill with `status -p <name> --task-list --json`.
4. Open `status --web` with the same home and compare project, run ID and state.
5. Ask for progress. Check that no new run appears.
6. After it ends, ask for a follow-up: same run ID, one more file in `followups/`. Repeat from the web page, then ask the skill again.
7. Submit two unrelated tasks at once: two run IDs, each with its own task.
8. Repeat step 2 with a spec file and with a GitHub issue link, once with an account that cannot read the issue.
9. Check that no worker started another run: `--task-list` holds only the runs you asked for.

### R3 Refusals

For each case, compare `--task-list --json` before and after. Cases 1–4 must start no work.

1. A repository that is not registered.
2. Two registered projects that both match, or an unclear name.
3. No runtime CLI on the `PATH`.
4. Several members, no Solo default, and you answer no to Team. Also decline a Team follow-up. Check that no work resumes without consent and that the host passes `--allow-team` to `launch.mjs resume` only after approval.
5. A request that needs a push or a pull request, which you do not allow: the run may work, but nothing is pushed.

### R4 Interruption and duplicates

1. Start a task, close the host, and check later that the run went on or can be recovered.
2. End the process of a scratch run (`kill -9 <pid>`; take the pid from the receipt or `status`). Ask for progress: interrupted. Ask to continue: the skill confirms first and keeps the run ID.
3. Send the same request twice, and once after hiding the receipt: one run only.
4. Let a run wait for an answer, and check that the skill uses the answer flow.
5. For v1.0, run `run --detach --json` and `resume --detach --json` directly: one JSON object, and an ID that `status --task-id <id> --json` finds. Repeat with a held lock and with an invalid task.
6. Repeat step 1 with CLI 0.84.0 and check that no unsupported option is passed.

### R5 Review and delivery

1. With two runtimes and the pipeline enabled, finish a task. Compare skill, web page, `status --json` and `review gate <id> --json`.
2. Without the pipeline, let the skill find a reviewer and submit once after your approval.
3. Check these are not called deliverable: review with changes requested, review limit reached, failed verification, a new commit after the review, no eligible reviewer.

### R6 Upgrade, going back and removal

1. Record checksums of `team.yaml`, `projects/*/project.yaml` and `agents/**` in the test home, and of the host settings.
2. Use the Preview with CLI 0.84.0 and finish a run. Update skill and CLI, then compare the checksums, run IDs, review policy and history.
3. Go back to CLI 0.84.0, and query and resume the same run.
4. Remove the skill. Keep the same home. Set `P` to the confirmed project and `RUN_ID` to the original run ID. Run `status -p "$P" --task-id "$RUN_ID"` and, only with follow-up approval, `resume "$RUN_ID" -p "$P" --task-file "$FOLLOWUP"` with `FOLLOWUP` set to the approved task file’s absolute path.

### R7 New user

Use a new operating system account or a clean virtual machine, because host logins and skills live in the user's home.

1. Install the skill and ask it to set up a new Git repository. Refuse consent first: no `runtime_access` in `team.yaml` and no run.
2. Repeat, agree, and finish the first task without editing a file by hand.
3. Repeat with only Claude Code, only Codex, both, none, and one that is not logged in. Check that the missing independent review is stated.
4. Set `require-read-isolation` and check that it is not weakened.
5. Run setup again and compare the configuration files.

### R8 Release

Only after the owner approves a release.

1. Set `skills/lyceum/VERSION` to the version, commit, and tag that commit.
2. In a clean environment, install from the tag by following the [user page](lyceum-skill.md#install). Check that `source_commit` in `.lyceum-skill.json` is the tagged commit.
3. Do one R2 smoke task.
4. Fill in this matrix, and add the version link, CLI version, limits and results to #427. Until then the tickets stay open as pending release.
