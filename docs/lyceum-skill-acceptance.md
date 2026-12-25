# Lyceum Skill acceptance

What has and has not been checked for the [Lyceum Skill](lyceum-skill.md), and the steps for the manual checks. The full criteria are in the linked tickets of [#427](https://github.com/gogogohuang/agent-lyceum/issues/427).

## Current release criteria

The v1 development milestone does not assign stable versions or authorize publication. The internal interface decision on [#427](https://github.com/gogogohuang/agent-lyceum/issues/427) and [#435](https://github.com/gogogohuang/agent-lyceum/issues/435) supersedes older public CLI checks below. Retain all other checks. A previous fixture result alone does not satisfy a replacement.

| Original criteria | Replacement checks |
|---|---|
| #428–430 | Both Hosts use the Skill, private dispatcher and Web with the same Home and Run ID. |
| #431 | Record actual package versions. Remove and reinstall, check data and continue the original Run. |
| #432 | Repeat setup through the Skill, check authorization and Team behavior. |
| #433 | Check private receipts and rejection of old public routes. Drop legacy output and downgrade expectations. |
| #434 | Compare private state with Skill and Web, including historical data. Drop old field and exit-code requirements. |
| #435 | No public CLI rollback. Both Hosts, release evidence and registry verification remain required. |

For #427 AC20–24 and #435 AC25–29, run `node scripts/check-pack.mjs --installed --tarball FILE` against the exact candidate. Verify public refusals, private entry, real Host flows, the release gate and dry run. Record the source revision and artifact digest. After separate publication authorization, verify the version and dist-tag on npm. Pending until evidenced.

## Release status

| Version | Skill | CLI | Status |
|---|---|---|---|
| v0.1 Preview | No `0.1.x` version is assigned; the tree holds `1.0.0-rc.1` | 0.84.0 | **Pending release** |
| v1.0 | `1.0.0-rc.1` | Not assigned | **Pending release** |

There is no release tag, version link or clean reinstall for either version.

## How to read the matrix

**2026-12-26 (Taipei) · Integration FAIL.** The full suite failed. Both milestones still require human review. See [Notes](#notes) for the builds, commands and outstanding failures.

- **Overall** records the QA verdict for the target named in each row. Of 39 criteria, 27 passed locally, 8 were blocked by missing host, Web or regression evidence, and 4 external tasks were not run. A local PASS covers only the stated test conditions.
- **Fixture** identifies the local test method or coverage gap. Mock tests use scripted tools or providers. CLI probes use local builds. Partial evidence leaves the criterion blocked. N/A means the action requires external authorization.
- **Claude Code** and **Codex** record real host and model checks. Both are NOT RUN throughout. Neither host has a tested version.
- **Evidence** uses test file names under `test/` without `.test.ts`. For install, entry, launch, status, review and setup, add the prefix `lyceum-skill-`. Numbers after a colon are source lines.
- **Steps** point to the [runbook](#runbook).

The owner of a row records the result with date, commit, CLI version and host version. Remove user names, home paths, repository names and task text from evidence.

## v0.1 Preview

### A: [#428](https://github.com/gogogohuang/agent-lyceum/issues/428)

| ID | Criterion (short) | Overall | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|---|
| A-AC1 | Install, trigger and remove once in each host; recognise new, follow-up, status, review and recovery requests | BLOCKED | partial | NOT RUN | NOT RUN | install (54) and entry (26) cover both destinations and five routes. Host discovery and natural-language triggers remain untested. | R1 | Fixture: docs-writer (installer), ai-tools-engineer (requests); real: outer acceptance |
| A-AC2 | Resolve the right project in a registered repo; unregistered, ambiguous or missing runtime gives guidance and starts nothing | PASS | mock | NOT RUN | NOT RUN | entry resolves subdirectories and stops on duplicate, missing or wrong registrations and missing runtimes. | R3 | Fixture: ai-tools-engineer; real: outer acceptance |
| A-AC3 | Read-only questions never call `run`; several members without a Solo default start nothing before Team consent | PASS | mock | NOT RUN | NOT RUN | status reads only. launch:161–180 stops Team dispatch before consent. | R2, R3 | Fixture: ai-tools-engineer; real: outer acceptance |
| A-AC4 | A worker does not trigger the outer skill again; interface fixture without secrets; settings and personas unchanged | PASS | mock | NOT RUN | NOT RUN | entry:244–272 rejects workers before the CLI, checks for secrets and compares settings. See note 3 for persona checks. | R2 | Fixture: ai-tools-engineer; real: outer acceptance |
| A-AC5 | A progress question does not load the development and review texts; single analysis and project task are told apart, with the web limits of `call` | BLOCKED | static only | NOT RUN | NOT RUN | entry checks SKILL.md routing to one reference and the Web limits of call. Actual host reads were not measured. | R2 | Fixture: ai-tools-engineer; real: outer acceptance |

### B: [#429](https://github.com/gogogohuang/agent-lyceum/issues/429)

| ID | Criterion (short) | Overall | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|---|
| B-AC1 | Spaces, quotes, line breaks and shell characters pass safely; scope, AC, limits and verification command are kept | PASS | mock + CLI | NOT RUN | NOT RUN | launch:21 compares bytes. The CLI probe preserved multiline Chinese, quotes and shell characters but ignored trailing whitespace. | R2 | Fixture: ai-tools-engineer; real: outer acceptance |
| B-AC2 | Two independent submissions bind to their own run IDs; a detached run survives the host closing or stays recoverable | PASS | mock + CLI | NOT RUN | NOT RUN | launch:51–66 bound two files to distinct IDs. detach:151,193 covered parallel starts and completion after parent exit. | R2, R4 | Fixture: ai-tools-engineer; real: outer acceptance |
| B-AC3 | A follow-up keeps the run ID; a running run is not reopened, an unfinished one is confirmed first, ambiguity lists candidates and stops | PASS | mock + CLI | NOT RUN | NOT RUN | launch:238–348 kept the ID, reported active work, stopped on ambiguity and required recovery consent. See note 2. | R2, R4 | Fixture: ai-tools-engineer; real: outer acceptance |
| B-AC4 | A lost receipt is looked up before anything is resent, with no duplicate run; log location and cancelling are explained | PASS | mock | NOT RUN | NOT RUN | launch:37,100,464–496 checked lookup, log and cancellation guidance, and retries before and after persistence. See note 2. | R4 | Fixture: ai-tools-engineer; real: outer acceptance |
| B-AC5 | One acceptance each from text, a spec file and a GitHub issue link (through `gh`); missing access is named, no AC is invented | PASS | mock | NOT RUN | NOT RUN | launch:21,218–226 covered text, file, simulated gh access and denial, and missing criteria. Live GitHub NOT RUN. | R2 | Fixture: ai-tools-engineer; real: outer acceptance |
| B-AC6 | Existing pre- and post-run acceptance rules are followed; Team, push and PR do not happen without approval | PASS | fixture | NOT RUN | NOT RUN | entry checked acceptance rules and launch checked Team consent. No push or PR attempted. | R3 | Fixture: ai-tools-engineer; real: outer acceptance |

### C: [#430](https://github.com/gogogohuang/agent-lyceum/issues/430)

| ID | Criterion (short) | Overall | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|---|
| C-AC1 | Reports match fixtures for running, waiting for an answer, interrupted, quota wait and completed; no invented percentage | PASS | mock | NOT RUN | NOT RUN | status (60 passed, 1 skipped) covered all five states. | R2, R4 | Fixture: runtime-debugger; real: outer acceptance |
| C-AC2 | `needs_human_review`, unknown verification or a rejected required gate is never deliverable; a pipeline review is not submitted again | PASS | mock | NOT RUN | NOT RUN | status:96–166 excluded human review, missing verification and rejected gates. review:202 avoided duplicate review. | R5 | Fixture: runtime-debugger; real: outer acceptance |
| C-AC3 | CLI and web agree for the same home, project and run ID; steps are given when another home or view hides a run | PASS | in-process | NOT RUN | NOT RUN | status:318–378 compared the Web handler across homes, projects and stale snapshots. See references/status.md for troubleshooting. Socket test skipped. | R2 | Fixture: runtime-debugger; real: outer acceptance |
| C-AC4 | After a resume from the web, the next skill query shows the same ID and the latest result; no non-existent PR or unchecked URL | BLOCKED | partial | NOT RUN | NOT RUN | status:179–216 simulated an external resume, retained the ID and excluded unverified PRs and URLs. Live Web resume missing. | R2 | Fixture: runtime-debugger; real: outer acceptance |
| C-AC5 | Without a pipeline, find an eligible independent reviewer, submit on the same run when allowed, check the gate, list what blocks; show evidenced steps, usage, branch and PR | PASS | mock | NOT RUN | NOT RUN | review (45 passed) covered missing reviewers, one authorized submission and gate refusal. status checked steps, usage, branch and sources. | R5 | Fixture: runtime-debugger; real: outer acceptance |

### D: [#431](https://github.com/gogogohuang/agent-lyceum/issues/431)

| ID | Criterion (short) | Overall | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|---|
| D-AC1 | Each host: new task, background run, web view, follow-up, result check, with de-identified run IDs and records | BLOCKED | NOT RUN | NOT RUN | NOT RUN | No paired host records or live Web observation for the same run. | R1, R2 | Outer acceptance |
| D-AC2 | Negative cases: interruption and recovery, repeated request, Team not allowed, missing reviewer, unregistered repo | PASS | mock | NOT RUN | NOT RUN | A-AC2–3, B-AC3 and C-AC5 cover refusals and retries. Earlier interruption and recovery evidence in note 2. | R3, R4 | Outer acceptance |
| D-AC3 | Global and project settings are not overwritten; after removal the plain CLI still queries and resumes | PASS | CLI fixture | NOT RUN | NOT RUN | After removal both plain CLI commands exited 0. Three configuration and persona digests matched (note 3). | R6 | Fixture: docs-writer; real: outer acceptance |
| D-AC4 | Matrix, versions, limits and installation are written back to #427; releasable only when all required cases pass | NOT RUN | N/A | NOT RUN | NOT RUN | Local matrix and [installation guide](lyceum-skill.md#install) available. No issue update. | R8 | Outer acceptance |
| D-AC5 | After release approval: publish a v0.1 tag traceable to a commit, reinstall in a clean environment, one smoke run, report on #427 | NOT RUN | N/A | NOT RUN | NOT RUN | Pending release. No authorized Preview tag, public reinstall or smoke run. | R8 | Outer acceptance |

## v1.0

v1.0 also needs every row above, repeated with the v1.0 skill and CLI.

### E: [#432](https://github.com/gogogohuang/agent-lyceum/issues/432)

| ID | Criterion (short) | Overall | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|---|
| E-AC1 | New home and Git repo reach the first Solo run after the needed consent, without hand-written YAML, persona or skill | PASS | CLI + mock | NOT RUN | NOT RUN | An empty home and Git repository reached the first Solo run after consent using generated settings. | R7 | Fixture: ai-tools-engineer; real: outer acceptance |
| E-AC2 | Only Codex, only Claude, both, none, not logged in; the lack of an eligible independent review is shown | PASS | mock | NOT RUN | NOT RUN | simple-preset:181–197 covered either runtime, both, neither, signed out and unknown, including reviewer limits. | R7 | Fixture: ai-tools-engineer; real: outer acceptance |
| E-AC3 | Refused consent starts nothing and writes no trust setting; required isolation is not downgraded | PASS | CLI + mock | NOT RUN | NOT RUN | Refusal left the home absent. simple-preset:199,237 checked existing trust and refused weaker isolation. | R7 | Fixture: ai-tools-engineer; real: outer acceptance |
| E-AC4 | Repeated setup overwrites nothing; existing `init`, `project add` and Team behavior pass regression | PASS | targeted | NOT RUN | NOT RUN | simple-preset (15) and simple-preset-cli (11) passed repeat setup and compatibility cases. Legacy init and project add matched across six files. Wider Team failures remain. | R7 | Fixture: ai-tools-engineer; real: outer acceptance |
| E-AC5 | Detect Node, Git, repo and runnable test and type-check commands with source and scope; one real pipeline run with two runtimes | PASS | CLI + mock | NOT RUN | NOT RUN | setup detected npm test and restrictions. simple-preset checked tools, manifest and source changes. Two pipeline cycles used four scripted calls. Live providers NOT RUN. | R5, R7 | Fixture: ai-tools-engineer; real: outer acceptance |

### F: [#433](https://github.com/gogogohuang/agent-lyceum/issues/433)

| ID | Criterion (short) | Overall | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|---|
| F-AC1 | Both commands print one JSON object on success with project, run_id, mode, agent and state; `status` finds the ID | PASS | CLI + mock | NOT RUN | NOT RUN | detach (19 passed) checked both JSON receipts and ID lookup. The CLI probe found the running task. | R4 | Fixture: node-engineer; real: outer acceptance |
| F-AC2 | The run survives its parent; failure, lock conflict, cancellation and unknown start are distinct; never reported as completed | PASS | CLI + mock | NOT RUN | NOT RUN | detach:151,203,216,292,304 covered parent exit, unknown or lost starts, cancellation and refusal. See note 2 for lock contention. | R4 | Fixture: node-engineer; real: outer acceptance |
| F-AC3 | Parallel starts and lost receipts do not mix up or repeat runs; `resume` keeps the ID | PASS | CLI + mock | NOT RUN | NOT RUN | detach:193 and launch covered concurrent IDs and retries. The lock probe kept one ID (note 2). | R4 | Fixture: node-engineer; real: outer acceptance |
| F-AC4 | Without the new flags output and exit codes are unchanged; an old CLI is not given unsupported flags | BLOCKED | partial | NOT RUN | NOT RUN | launch:90 omitted unsupported flags. Compiled help and legacy error checks passed. Standard help regression remains blocked (note 1). | R4 | Fixture: node-engineer; real: outer acceptance |

### G: [#434](https://github.com/gogogohuang/agent-lyceum/issues/434)

| ID | Criterion (short) | Overall | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|---|
| G-AC1 | One fixture gives the same state in CLI JSON, skill and web | PASS | shared fixture | NOT RUN | NOT RUN | web-delivery (41), solo-review-status (37), same-ID CLI and Skill checks and six simulated views agreed. Live Web comparison missing (note 4). | R5 | Fixture: frontend; real: outer acceptance |
| G-AC2 | Covers completed but needing human review, failed verification, missing evidence, old head, exhausted review, review not required | PASS | fixture | NOT RUN | NOT RUN | delivery-status (73) covered all six cases including stale evidence, exhausted review and review exemptions. | R5 | Fixture: frontend; real: outer acceptance |
| G-AC3 | Every state has a reason and a next step; missing data never passes; queries start no runtime | PASS | fixture | NOT RUN | NOT RUN | web-delivery compared reasons and next steps. status queries kept the scripted call count at two. | R5 | Fixture: frontend; real: outer acceptance |
| G-AC4 | Old runs are readable without migration; existing fields, exit codes and history views pass regression | BLOCKED | partial | NOT RUN | NOT RUN | instances-compat (7) passed. Legacy runs retained labels without a delivery line. Watch and CLI regressions remain open (note 1). | R6 | Fixture: frontend; real: outer acceptance |

### H: [#435](https://github.com/gogogohuang/agent-lyceum/issues/435)

| ID | Criterion (short) | Overall | Fixture | Claude Code | Codex | Evidence | Steps | Owner |
|---|---|---|---|---|---|---|---|---|
| H-AC1 | Clean environment, each host: from installation to first task, web view and delivery without hand-written roles or settings | BLOCKED | NOT RUN | NOT RUN | NOT RUN | Neither real host completed a clean install through Web observation and delivery. | R7 | Outer acceptance |
| H-AC2 | Upgrade from Preview keeps home, persona, run IDs, review policy and history; going back to a compatible CLI works | PASS | CLI fixture | NOT RUN | NOT RUN | Same home, developer, ID, review policy and two follow-ups across upgrade and rollback (note 3). No released Skill tested. | R6 | Outer acceptance |
| H-AC3 | Refused consent, one runtime, two runtimes, host closed, abnormal recovery and failed review cause no duplicate run or false report | BLOCKED | partial | NOT RUN | NOT RUN | D-AC2, E and F cover scripted recovery, consent, runtime choices and parent exit. C-AC2 covers gate refusal. Real host shutdown untested. | R3, R4, R5, R7 | Outer acceptance |
| H-AC4 | Version matrix, evidence, limits, upgrade and removal are written back to #427; untested items do not count as passed | NOT RUN | N/A | NOT RUN | NOT RUN | Local [upgrade and removal guide](lyceum-skill.md) and evidence available. No issue update. | R8 | Outer acceptance |
| H-AC5 | After release approval: publish a v1.0 tag traceable to a commit, reinstall in a clean environment, one smoke run, report on #427 | NOT RUN | N/A | NOT RUN | NOT RUN | Pending release. No authorized v1.0 tag, public reinstall or smoke run. | R8 | Outer acceptance |

## Read-only queries for #435

In each host install the same candidate in a fresh project. Create a synthetic project memory file with an API timeout note. Capture the Run IDs and digests of configuration and memory before and after each host session. Ask for cost and quality over the last ten tasks, which agents need memory cleanup, and prior API timeout experience with citations. Compare the answers to the CLI on the same fixture. Record coverage and any missing data. Inspect the tool trace for writes and additional model dispatch. Repeat on the release candidate if the routing or tools change.

| Host | Eval tasks | Project inventory | Search and get | Run IDs and file digests |
| --- | --- | --- | --- | --- |
| Codex, preflight and local candidate | Empty sample, cost and quality unknown | No configured project memory for agents | One match, timeout.md content verified | Empty list before and after, seven files unchanged |
| Claude Code, local preflight | Empty sample, cost and quality unknown | Project only after tightening scope instructions | One match, timeout.md content verified | Empty list before and after, seven files unchanged |

## Automatic issue routing for #435

Repeat on Codex and Claude Code with the same installed Skill. With a Solo default, give only “用 Lyceum 完成 #123” or a GitHub issue URL. Use one self-contained ticket and one Epic with two independent same-role edits and a third requiring both. Compare the selected members and acceptance criteria with the ticket tree. Without Team approval confirm no run begins. With existing approval verify the real mode and the separate task messages. Capture sanitized issue IDs, dependency edges, instance IDs, distinct worktrees and start/end times. Require both independent intervals to overlap and the dependent to start after both integrations. Repeat with conflicting write paths and with more work than the instance cap. Check explicit user choices override inference. Do not count a simulated lead as live host evidence.

| Evidence | Codex | Claude Code |
| --- | --- | --- |
| Solo and mixed Epic from issue alone | Pending | Pending |
| Actual concurrent same-role instances and dependent timing | Harness, overlap 20.077 s | Harness, overlap 20.371 s |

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

### Claude Code routing and scheduler check

With the same offline issue adapter, Claude Code selected Solo for #11 and Team for #21. The harness launched the CLI. The two independent workers ran in separate worktrees at 15:59:32.762–15:59:53.142 and 15:59:32.771–15:59:53.911 UTC. The dependent started at 16:00:18.433 UTC. The final diff contained the heading, footer and their exact concatenation. Both runs exited 0. Three failed lead resumes recovered. Host-initiated dispatch remains pending.

## Managed npm installation and upgrade

The installation snapshot had 77 rows. The subsequent public interface decision brings the current snapshot to 87 rows including shared requirements on both tickets. Earlier fixture results below describe the indicated snapshots. Recheck them on the release build.

| #427 / #435 | Observed on 888f8f2 | Still required |
|---|---|---|
| AC15 / AC20 | A local npm tarball installed both targets in an empty profile through npx. SKILL.md and the updater matched the source. Tests exercise zero, one and two detected hosts. | Clean real Host sessions with the published package |
| AC16 / AC21 | CLI 0.84.0, Skill 1.0.0-rc.1. Repeating update left both unchanged. A fixture exercised a newer version. | Manual upgrade and reload in each Host |
| AC17 / AC22 | An isolated fake registry tested disable, offline, enable and 1.0.0 to 1.1.0, including importing the new module. | Both Hosts launching a new task after a real version change |
| AC18 / AC23 | Tests cover local edits, foreign folders, incompatible versions, locks, recovery and refusal. | Simultaneous Host launches, interruption and unchanged user data on the release candidate |
| AC19 / AC24 | Package smoke, type checks and 198 targeted tests passed. | Both Hosts, approved publication, registry install and comparison against the final version |

Run `npm run check:pack` and the lyceum-skill npm, install, bootstrap and launch tests. For each clean Host record version and checksums before install, after a second install, after manual update and after automatic upgrade. Include an unchanged read-only query and resume. Capture the loaded module version, the single dispatch and preserved configuration. Do not mark these rows complete on tarball evidence alone.

## Notes

### 1. Integration and regression checks

On 2026-12-26 (Taipei), QA tested Skill `1.0.0-rc.1` at `34002d0`. The QA checkout `595acc9` shared tree `fc99096bd642cb557ac83b92f4e7eb8b5eff08f1`. Both the comparison CLI `c4f7085` and candidate CLI `34002d0` declare **0.84.0**. Use the commit to identify the build. Neither comparison establishes compatibility with every published package.

QA unpacked `git archive 34002d0` into a fresh Git repository without commits on Darwin arm64, Node 22.23.4. To reproduce, supply matching root and Web dependencies offline. Start with `env -i`, a trusted PATH and separate temporary HOME, TMPDIR and AGENT_LYCEUM_HOME. Use runtime stubs that accept only help and version probes for the suite. Use scripted providers for the separate CLI scenarios below. Keep personal settings and credentials out of both environments.

| Command | Observed result |
|---|---|
| `npm run typecheck` | Exit 0 |
| `npm run lint` | Exit 0, 632 files, one noExplicitAny warning in `test/fixtures/lyceum-skill/status/scenarios.ts:34` |
| `cd web && npm run typecheck` (subshell) | Exit 0 |
| `npm run check:docs` | Exit 0, docs ok |
| `npm test` (one full run) | Exit 1 in 448.71 s. Of 319 files, 292 passed, 24 failed and 3 skipped. Of 5,231 tests, 5,070 passed, 134 failed and 27 skipped. Two unhandled errors. |

- **27 of 28 earlier regressions confirmed fixed** since `2a0af0f`. The standard suite passed solo-review-status (22 earlier failures, now 37/37), instances-compat (4, now 7/7) and web-console-coverage (1, now 3/3). This count is separate from the 27 local AC passes.
- **Help remains blocked.** The remaining regression returned empty run help in review-cli (12 of 14 tests failed). `node_modules/.bin/tsx src/cli.ts run --help` hit IPC listen EPERM. Five compiled help comparisons passed. Only run and resume added detach and JSON options. The legacy error and exit check in `test/cli.test.ts:25` passed.
- **Modified diagnostic only, 14/14 passed.** In a separate archive QA replaced only the tsx launcher with `node --import "$PWD/node_modules/tsx/dist/loader.mjs" "$@"` and ran `node node_modules/vitest/vitest.mjs run test/review-cli.test.ts`. This leaves the standard result unchanged.
- **Watch remains blocked.** In `test/cli.test.ts:334`, creating state.json yielded one frame instead of two within 20 seconds (60-second heartbeat). Recursive and nonrecursive fs.watch probes returned EMFILE and zero events. The older build also failed this case.
- **Unclassified failures remain.** All 134 failing names appeared among 185 earlier failures. Matching names do not establish causes. The two unhandled errors were tsx IPC EPERM in solo-cli and loopback listen EPERM in web-api. Web attach, evidence matrix and mounted suites were skipped. Repeat the unmodified suite with IPC, process control, sandbox, file watching and loopback available before drawing conclusions.

### 2. Retry and recovery

Build with `npm run build`. In a disposable Solo pipeline fixture, hold an exclusive project lock after completion and retry the same ID and follow-up file through `launch.mjs resume`. QA observed `lock_conflict`, no saved follow-up and two provider calls. Releasing the lock and retrying yielded `delivered=true` with verification, review and gate passing. A third attempt returned `already_launched`. One run, one follow-up and four scripted calls remained. Cross-machine locking was not tested.

The launch suite passed 61/61. In a separate copy, restoring only `launch.mjs` from `2a0af0f` failed both the lock retry and post-save exit cases, with three dispatches instead of one after persistence. Earlier evidence at `2a0af0f` also covered SIGKILL, interrupted status, confirmation before recovery and same-ID resume. Moving the head then blocked list, detail and Skill.

### 3. Upgrade and rollback

QA created the existing-project fixture with candidate setup and ran the compiled `c4f7085` CLI without required review. The Skill found a running task, then reported blocked with `review_missing` and unknown verification. Switching to `34002d0` showed the same ID as deliverable with passed verification and review and gate marked `not_required`. A separate gate lookup returned `no-entry`. No independent review pass was recorded.

After one candidate follow-up, QA removed the Skill and used the older CLI to resume and query the same run. Both commands exited 0. Only `1.md` and `2.md` appeared in follow-ups. Digests matched for team.yaml, project.yaml and developer/AGENT.md. This covers one generated project and one policy.

### 4. Web evidence and limits

QA checked 42 screenshot thumbnails and sampled four decoded recordings at widths 390 and 1280 using mocked API and EventSource data (Web source tree `9526be5`). The overview showed three items needing attention, one running and two recently finished. All six details showed reasons and next steps. Running, waiting and blocked panels could not confirm Solo evidence. The terminal printed `交付：可交付 · 符合交付條件`.

Loopback binding failed with EPERM. Independent live browser operation, same-ID Web resume, large datasets, multiple tabs, Linux, real providers, live credentials and network access remain unverified. No GitHub writeback, publication or clean public reinstall took place.

## Runbook

These steps use real models and cost money. Do them only with approval. Repeat for each host in a disposable account with a scratch repository. Stop in a Lyceum worker or worker checkout. Never clear worker markers to proceed.

Start in a clean shell outside the repository. Keep only trusted absolute directories on `PATH` and required host settings. Exclude project environment files, loader hooks, `NODE_OPTIONS`, npm and Git overrides. Independently verify these absolute paths outside the scratch repository before use. Stop if any is missing or untrusted.

- `NODE` points to Node 22+ and `CLI` to the matching package’s private `dist/src/cli.js`. Record both the package and the installed Skill version.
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
