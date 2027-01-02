# Commands

For internal examples, set `LYCEUM_CLI` to the absolute path of `dist/src/cli.js` in the matching built package. Run from the target project and replace angle-bracket placeholders first.

This is the internal command reference for the Skill and Web. End users use the [Skill](lyceum-skill.md). The npm binary rejects task commands.

## init

**Usage:** `init [-y]` / `init --preset simple [--dir repo] [--name project] [--developer codex|claude-code] [--reviewer codex|claude-code|none] [--accept-runtime-access] [--dry-run] [--json]`

Create the home and a global agent library (`lead`, `fe-member`, `qa-member`). Asks before creating the default path.

`--preset simple` does something else: it registers one Git repository as a Solo project, so you write no persona or YAML. The options below work the same on [project add](#project-add) and are refused without `--preset simple`. The v0.84.0 release does not have them; check `init --help`.

- `--dir repo`: the repository (default: the current directory). It needs at least one commit, and Node must be 22 or newer.
- `--name project`: the project name (default: the repository's folder name). On `project add` the name is the argument.
- `--developer codex|claude-code`: the runtime that does the work. Without it, the first one that is installed, signed in and supports JSON output and resume is used, Codex before Claude Code.
- `--reviewer codex|claude-code|none`: the independent reviewer. It may match the developer runtime and must be ready in the same way. Without it, the other runtime is used if it is ready; `none` turns the review off.
- `--accept-runtime-access`: your consent. Agents, reviewers and the [semantic calls](#semantic-calls) that select or evaluate Skills run with your current runtime sign-in and have no OS read isolation: their processes may read other projects, memory and credentials your account can read, and send data to their providers. In a new or empty Data directory, consenting saves it in `access.json` there. An existing one must already contain that file, and the flag is still required. It cannot override `runtime_access: require-read-isolation`. See [Runtime access](#runtime-access).
- `--dry-run`: print the plan and write nothing. It exits `0` even when the plan would be refused, so read its `error`.
- `--json`: print one line of JSON. Without it the same JSON is indented.

**Refusals.** The result has an `error` (`code` and `message`), the exit code is `1`, and no home, project or trust setting is written. The codes are `consent_required` (no consent, an existing Data directory without saved consent, required read isolation, or a `package.json` that differs from the committed one), `runtime_missing`, `review_unavailable` (the reviewer you named cannot be used; it is not replaced), `ambiguous_project` (the repository is already registered), `usage` and `setup_failed` (a check failed while applying; the staged files are removed).

**Existing settings are kept.** An existing `team.yaml`, project or persona is never changed. A project that already exists is refused, and so is a home whose global library already has a `developer` role, or a `reviewer` role when a reviewer is to be set up. For an explicitly shared runtime, existing model pins with matching runtime, optional effort and no additional permissions or fallback chain are allowed. `init` and `project add` without the preset work as before.

**When verification stays off.** The preset turns on [verify](configuration.md#verify) with the `typecheck` (or `type-check`), `lint` and `test` scripts of the committed `package.json`. When both spellings exist, only `typecheck` runs. These scripts and their `pre`/`post` hooks run outside the sandbox, so read them in the dry run first. Verification stays off when there is no such script, when `npm` does not run, or when the repository has an `origin` remote or cached `origin` refs: a run may then start from another commit than the one inspected. The [Solo pipeline](#solo-pipeline) (automatic independent review) needs both verification commands and a ready reviewer runtime, so it is off whenever verification is off, and with `--reviewer none`. The plan's `limits` gives the reasons.

**When the approved commands change.** With `--approve-local-commit <full SHA>`, the registration pins one commit and its commands. A new run reuses a pinned local approval only when the verification commands, their main and pre/post scripts and the committed root `.npmrc` match exactly. Tests, configuration, called scripts and dependencies from the new commit can then run outside the sandbox without another prompt. This grants no install, network, extra write or PR permission. If any input changes or equality cannot be established, review both lists and the npm configuration before approving again. This includes a newly detected `type-check` at the same commit. Until then the project starts no new runs. Preview with `init --preset managed --dry-run --json`: `previousApproval` and `previousCommands` show what the saved approval covers, `committedCommands` (or `commands`) what the current commit would run. The previous fields are present only when the saved approval still verifies against its own commit and the setup matches. A project registered without a pinned commit, in a repository without `origin`, keeps its commands when only the CLI's detection changed: running setup again shows `previousCommands` and changes nothing, and approving the full SHA adds the new command and pins the project to that commit. Read both lists, then pass the full SHA to replace the approval and commands. The SHA approves every command detected at that commit, so preview again after updating the CLI, even when the SHA has not changed.

A project may omit `model` or use the exact string approved for that role under `agents.developer`, `agents.coordinator`, `agents.inspector` or `reviewers.reviewer`. Automatic reuse preserves the saved values even if you remove a model. A new or changed custom model, including one missing from an older approval, requires one explicit renewal. Compare `previousModels` with `models` in the preview (`consent_required`) before approving the full SHA. Differences in `effort`, `agent_md` (including omission of a preset path), runtime, permissions, fallback, review settings or `model_tiers` still block renewal.

**Resuming an approved run.** Moving the main checkout or approving another commit does not invalidate an existing run. Verification, status and independent review use the original commands and hooks reconstructed from `base_sha` and checked against `local_approval`. Changes to version, description or dependencies alone are allowed. Before each command Lyceum checks registration, runtime access, worktree identity, the approved scripts and their pre/post hooks, and `.npmrc`. If a check fails or the original commit or digest cannot be verified, stop and inspect the original repository and permissions. A new approval cannot repair missing evidence. If status shows `verification_stale` after a delivery or requirements change, resume the run to verify the updated result.

## project add

**Usage:** `project add <name> --dir <repo>` / `project add <name> --dir <repo> --preset simple [--developer codex|claude-code] [--reviewer codex|claude-code|none] [--accept-runtime-access] [--dry-run] [--json]`

Register a project: creates `projects/<name>/project.yaml`, shared folders and `COMMON.md`.

With `--preset simple` it registers a ready-to-run Solo project instead. The options, consent, refusals and the cases where verification or the pipeline stays off are the same as for [init](#init).

## project and project remove

**Usage:** `project` / `project remove <name> [--purge]`

- `project` (no subcommand): list the registered projects.
- `project remove <name>`: unregister a project. Its context is kept unless you add `--purge`.

## run

**Usage:** `run ["task"] [--task-file f] [--name n] [--tidy] [--agent a | --team] [--max-rounds n [--reason "why"]] [--assume-defaults] [--detach --json] [-p name]`

Start a Solo or Team run using the project default. If an agent asks you something the run pauses; see [Answering questions](#answering-questions).

**Solo dependency check.** With `verify.commands` configured, a writable Solo run checks its verification worktree before the first wake. Even with a matching lockfile, a package such as `web` can be missing a declared dependency such as `react`. After any authorized repair, remaining missing dependencies, a missing executable or a confirmed pnpm lockfile mismatch give `outcome: blocked` and `end_reason: paused`, with zero wakes. Run `status` for the missing items and suggested install directories relative to that worktree (`.` or, for example, `web`). An ancestor lockfile alone does not change the suggested install directory. Tools that may come from `PATH` (including `tsc` or `eslint` without evidence of a local provider), Yarn Plug'n'Play and unrelated checks such as `cargo test` produce warnings. If verification first prepares dependencies, as in `node -v && CI=1 npm ci && npm test` or `yarn --frozen-lockfile && yarn test`, the scanner warns that the resulting installation is unknown. An install after the test cannot clear an earlier blocker. A warning alone allows the run to proceed. Read-only runs and runs without verification commands skip the check.

If verification may install dependencies before use, even conditionally (for example, `test -d node_modules || npm ci; npm test`), the check warns and lets the run continue unless it finds another blocker. This includes possible installs through launchers, updates such as `pnpm up`, and links such as `ln -sfn -t . ../shared/node_modules`. The scanner also considers installs in `pretest` or `precheck` for npm, Yarn, pnpm and Bun. Whether the hook runs can depend on the version and settings. An install limited to `web` (`npm ci --prefix web`) leaves root dependencies subject to the check.

If `lint` only runs `echo ok` and `postlint` runs `npm ci` before `npm test`, the check warns and allows the wake. If `lint` first needs a missing declared ESLint dependency, the run stays `blocked` even with that hook.

The same warning applies when a preceding command such as `make deps` or an unfamiliar package manager command might change dependencies. Check that the step prepares the expected directory. An earlier confirmed missing dependency still blocks the run.

Options:

- `"task"`: the task as text. Give this *or* `--task-file`, not both.
- `--task-file f`: read the task from a file. A [task file template](task-template.md) covers scope, acceptance criteria, out-of-scope, the verification command and whether it is a small change.
- `--name n`: name the run (default: made from the first nonblank line of the task). Use lowercase letters and digits, with single hyphens between groups, at most 30 characters. A taken name gets a numeric suffix only when you pass `--tidy` and every run with that exact name is a tidy run that has stopped and lacks the combination of outcome `completed` and `end_reason` `done`. Other collisions are refused. The suffix is the next free `-2`, `-3`, …, and the base is shortened if needed to stay within 30 characters. A one-line note on stderr says which name was used. See "Continuing a finished run" in [How a run works](how-it-works.md#continuing-a-finished-run).
- `--tidy`: mark the run as a commit tidy. The web console tags the run header and the run list from the run, and disables that task's controls (new task, resume, answer, delete, reports, doctor, progress summary). It tags a job on the Jobs page from that job's state and exit code, not from the run. A taken name follows the `--name` rule above. A run whose name contains `tidy` is tagged the same way.
  - Runs with `--tidy` or a name containing `tidy` follow these rules in order. A running run whose dispatcher is still alive shows 「tidy 進行中」. An outcome of `failed` or an `end_reason` of `lead_failed` or `agent_failed` shows 「tidy 失敗」. An outcome of `completed` together with `end_reason` `done` shows 「已 tidy」. All remaining cases show 「tidy 未完成」, including partial, blocked, cancelled, waiting, interrupted, rounds exhausted, and older runs that reach this fallback with no stored outcome.
  - Jobs: running → 「tidy 進行中」; ended with exit 0 → 「已 tidy」; ended with exit 2, 3 or 130, ended by a signal (no exit code), or lost → 「tidy 未完成」; any other end, including exit 1, a launch error and an unknown exit code → 「tidy 失敗」 (a launch error can show this with no run). A job counts as tidy when it was started with `--tidy`, when its `--name` argument contains `tidy`, or when the command is `tidy` and it is not `--dry-run` or `--undo`.
- `-p name`: the project (default: inferred from the current directory).
- `--assume-defaults`: when a question has a suggested value, use it instead of pausing. Questions without a suggestion still pause.
- `--max-rounds n`: the round limit of this run only, in place of the project's `dispatcher.max_rounds`; `project.yaml` is not changed. `n` is a positive integer, or `0` for no limit. Use it for a job you expect to be long. `--reason "why"` (optional) is kept with it in the run. See [What max_rounds limits](configuration.md#what-max_rounds-limits).
- `--team` runs the full team under `team.lead`. It requires at least two members and excludes `--agent`. With neither flag, `solo.default_agent` takes precedence. Without that setting, one member runs Solo and multiple members run as a team.
- `--agent a`: give the task to that one member of the project, and wake nobody else. See below. For small tasks this can cost far fewer wake-ups than the whole team; [When you do not need the whole team](configuration.md#when-you-do-not-need-the-whole-team) has four questions to decide, and notes that this project usually needs the cross-runtime review, so the team stays the default here.
- `--detach --json`: run in the background and print one JSON receipt. The two flags only work together. The v0.84.0 release does not have them; check `run --help`. See below.

**Background start (`--detach --json`).** The command starts the run in its own process, which survives the caller, and waits up to 60 seconds for proof: the run holds its lock and `status` can show it. It then prints one JSON object on stdout.

- Accepted (exit `0`): `ok: true` and `status: "accepted"`, with `schema_version`, `home`, `project`, `run_id`, `name`, `mode` (`solo` or `team`), `agent` (the solo agent or the lead), `state`, `pid` and `log`. `outcome` and `quota_due_at` appear only when the run has them.
- **Accepted is not completed.** It only says that the run started. Follow it with `status --task-id <run_id> --json`; the exit code of the work itself is not reported here. A very short run can already be `state: "ended"` in the receipt, and its `outcome` can be `failed`.
- Not accepted: `ok: false`, an `error` (`code`, `message`, and `run_id` when another run already has the name) and `next`, a list of commands to run next. `run_id` is `null` when no run was created. `pid` and `log` are missing when the request was refused before a process was started.

| `status` | Meaning | Exit code |
|---|---|---|
| `failed` | It did not start, for example `usage`, `not_registered`, `config_invalid`, `name_taken` or `start_failed`; or it started and its process ended before the run did (`died_after_start`, with a `run_id` you can resume) | `1` |
| `lock_conflict` | Another process holds the lock, or the run to resume is still running (`run_active`) | `1` |
| `cancelled` | The start was stopped by Ctrl-C, SIGTERM or SIGHUP | `130` |
| `unknown` | There is no proof either way; the run may still be going. Do not start it again: run the commands in `next` and read the log first | `1` |

The log is `projects/<name>/detached/<command>-<id>.log` in the home. It holds everything the background process prints, also after the receipt. To cancel an accepted run, send SIGTERM to `pid`; see [Stopping a run](#stopping-a-run). With `--detach`, a taken `--name` is always refused, also with `--tidy`.

With `--agent`:

- the member cannot mail teammates, cannot ask you and cannot edit any `AGENT.md`;
- its own `done` mail ends the run, so it must send one;
- the runtime's native sub-agents are turned off, so the one agent does the work itself. This applies to every Solo Run, including the default one in a single-member project (Claude Code: `--disallowedTools Agent,Workflow`; Codex: `agents.enabled=false`; Cursor: unchanged);
- it is an ordinary run otherwise: it has a run id and the project lock, shows in `status`, and can be resumed (the run remembers that it is solo) and cleared;
- `--assume-defaults` has no effect;
- a name that is not a member is refused with the member list; a name that only exists in the global library is pointed to [call](#call).

In a git repo with a commit the run (solo `--agent` runs too) by default branches from the remote's default branch as `agent-lyceum/<run-id>/<lead>` and you stay in the project folder. The lead uses a worktree instead when the tree is dirty, `HEAD` is not that branch's commit, `HEAD` is already on `agent-lyceum/*`, or another checkout run holds the folder; the base is still that commit, and with no remote base the worktree starts from your local `HEAD`. After the run, `HEAD` stays on the task branch, and a `resume` needs you to still be on `task_branch`. A run ends with a branch to merge (`git merge <branch>` or `open_pr`). Two projects that share one repo do not share a lock. Elsewhere it works directly in the folder, one agent at a time. See "Several runs at once" in [How a run works](how-it-works.md#several-runs-at-once).

If the lead's done asks for a pull request (`open_pr: true`) and the run completes on its own branch, the run opens it; see "Opening a pull request" in [How a run works](how-it-works.md#opening-a-pull-request).

## call

**Usage:** `call <agent> ["task"] [--task-file f] [--dir d] [-p project]`

Call one agent of the global library (`team.yaml`) on its own, **outside any project**: no `project.yaml` is read, no project lock is taken and nothing shows in `status`. The agent uses its global `AGENT.md` and its global memory. It may change files in the working directory and its own global memory; it cannot mail anyone or ask you.

Options:

- `"task"`: the task as text. Give this *or* `--task-file`.
- `--task-file f`: read the task from a file.
- `--dir d`: the directory the agent works in (default: the current directory). A directory inside or above the agent-lyceum home is refused, because a call lists only the called agent and could otherwise change other agents' files there.
- `-p project`: a registered project the agent may write **lesson and decision proposals** to (see [proposals](#proposals)). Without it a call reads and writes no project. With it, the call takes a non-exclusive lock on the project (runs and other calls carry on; `tidy` and `proposals review` wait for it) and sees the titles, not the bodies, of the project's records; it still cannot write the records. A project that does not exist is an error (exit code `1`).

Only the called agent's own `AGENT.md`, `COMMON.md` and the working directory's `CLAUDE.md`/`AGENTS.md` are checked: a change to one of them is put back and reported.

The agent's final reply is printed on stdout; everything else (progress, the call id) goes to stderr, so the answer can be piped. Each call keeps `task.md`, `log/` and `result.md` in `<home>/calls/<call-id>/` (nothing deletes them). Exit codes: `0` success, `1` failure or timeout (600 seconds unless `-p` selects a project with an explicit `dispatcher.wake_timeout_sec`), `130` Ctrl-C. Only one call per agent can run at a time: a second one is refused while the first runs. A call cannot be resumed; call again.

If the agent has a `fallback` chain ([Fallback models](configuration.md#fallback-models)), a call falls back too, with the same kinds of failure as a run, but as a single shot: no retry on the same model, no wait, and its cooldowns end with the call. A failed call lists the models it tried in `result.md`.

## status --dependencies

These Skill options are documented here and omitted from general help. The read-only preview returns a `dependency-consent/1` response bound to the project and full run ID.

When a Solo run pauses for installation, inspect `status --dependencies --task-id <run-id> -p <project> --json` using its full ID. Review the complete manager, version, registry and directory list. Only after explicit consent run `resume <run-id> -p <project> --approve-dependencies <token>`. A project grant lets later runs automatically repair missing locked packages before the first wake using `npm ci --ignore-scripts` or `pnpm install --frozen-lockfile --ignore-scripts`. Complete installations are left alone.

For a dependency edit, inspect the direct and transitive changes and lock digests. A lock-only preview can resolve versions in private storage. Approve each proposal separately, including packages named in the task. Changed inputs invalidate the token. The dispatcher writes the approved lock and installs before processing pending completion on the original run.

Check each directory’s `action` and `install` fields. Removing a package directory or editing an unmanaged fixture requires change consent only. A null policy grants no installation rights. If verification needs a new install root, approve its project scope first and review the separate change request next. To decline, leave the run paused. Restoring the original manifests and locks invalidates the proposal on resume. The dispatcher first reconciles any partial writes.

## resume

After a dependency block, use the same run ID to recheck the retained worktree.

Set `dispatcher.quota_resume: { enabled: true }` in project.yaml to opt in. If every attempt failed with quota or rate limiting and a reset time is known (`resets 4pm (Asia/Taipei)` or `try again at 11:14 PM`, local time without a zone), the CLI waits until one minute after reset, up to six hours. The round limit still applies. Each run gets one pending retry in state.json. A manual resume takes it immediately.

The waiting CLI releases the run lock. Ctrl-C or `resume <id> --cancel-quota` cancels the retry (exit 130). After a crash, restart the waiter with `resume <id> --wait-quota` in the same project. An overdue retry runs immediately. No background scheduler runs while the CLI is down.

**Usage:** `resume [run] ["follow-up"] [--task-file f] [--answer [--no-edit]] [--allow-wakes agent=n --reason "why"] [--max-rounds n [--reason "why"]] [--assume-defaults] [--wait-quota | --cancel-quota] [--detach --json] [-p name]`

Continue an interrupted or failed run, or reopen a finished one with a follow-up (each `run` is its own task; without a run, the newest run that is neither done nor running): same run dir, sessions and round count; the task is not re-sent and unread mail is picked up again. Refuses if the run is still alive. For a run that is already done it continues nothing: it prints the recorded outcome and result and exits with the code for that outcome (`0` completed, `2` partial/blocked, `1` failed; a run from before outcomes were recorded counts as an unverified `partial`, exit `2`). A run that ended idle has no unread mail left unless you add some, so resuming it ends idle again (exit `2`). A run that stopped at its round limit keeps its unread mail and is refused until you give it a higher limit with `--max-rounds`. A run that is waiting for answers only continues once every open question has a valid answer; otherwise `resume` lists the missing ones and exits `3`.

Options:

- `run`: the run to continue: its full id, its name, or a unique prefix of either (default: the newest run that is neither done nor running). An ambiguous prefix lists the candidates and exits `1`; an empty one is refused.
- `"follow-up"` or `--task-file f`: reopen a finished (`done`) run with a follow-up request. The lead gets it as a new `task` and the run goes on with its task memory and worktree; see below. Give the text or `--task-file`, not both. After the reopen, every agent's prompt carries the index of the lead's handoff notes (`task-memory/<run-id>/_shared/MEMORY.md`).
- `-p name`: the project.
- `--answer`: first answer the questions the run is waiting on; see [Answering questions](#answering-questions).
- `--no-edit`: with `--answer`, do not open the editor.
- `--assume-defaults`: use the suggested answer for every open question that has one.
- `--allow-wakes agent=n --reason "why"`: for a run that stopped at an agent's [wake limit](configuration.md#sessions-across-mail-and-the-wake-limit), approve `n` more dispatches. A plain `resume` stops there again.
- `--max-rounds n [--reason "why"]`: change the round limit of this run only; `project.yaml` is not changed. For a run that is continued, `n` is the **total** (`3/3` with `--max-rounds 5` goes on to round 5), so it must be more than the rounds already used. With a follow-up, `n` counts from the reopen (limit = rounds at reopen + `n`). `0` means no limit. A finished run without a follow-up, `--wait-quota` and `--cancel-quota` refuse it. With `--allow-wakes`, one `--reason` serves both.
- `--detach --json`: continue or reopen the run in the background and print the same receipt as [run](#run), with the same statuses and exit codes; the `run_id` stays the same. Name the run: without one it is refused. It does not go with `--wait-quota` or `--cancel-quota`, and `--answer` needs `--no-edit`. A finished run without a follow-up is `failed` with `nothing_to_resume`, and a run with open questions is `failed` with `waiting_answer`; both exit `1` here. After `unknown`, check the run before you send the follow-up again, because it may already have been taken.

**Reopening a finished run.** With follow-up text, only a finished (`done`) run is reopened: a run that is still running is refused, and a run that is not finished is refused too (resume it without text first). Without text a finished run only prints its result, as before.

- Without a run, the candidates are the finished runs, newest first: exactly one is used, none is an error, and several are listed (in a terminal a numbered picker takes a number or a name; without a terminal the command fails and lists them).
- A lone argument is follow-up text only when it cannot be a run reference (it contains whitespace or a character a run name cannot contain); otherwise an unknown lone argument is "run not found". A one-word follow-up needs `resume <run> "<text>"` or `--task-file`.
- The follow-up is saved as `runs/<run-id>/followups/<n>.md`; each `done` report is kept as `done-<n>.md` and `result.md` is the latest. Automatic review fixes share the remaining rounds of the current request. The round limit resets only for a human follow-up (`rounds` keeps accumulating; the limit is the rounds at reopen plus `max_rounds`, or plus `n` with `--max-rounds n`; an earlier `--max-rounds` does not carry over). Each reopened segment gets fresh done-contract reminders; unresolved blocked integrations are kept.
- A run that works in the project folder on its task branch can only be resumed or reopened while you are still on `task_branch`; otherwise `resume` refuses, and it does not switch for you.
- With a lead worktree: if the lead branch was already merged into your `HEAD` and the worktree is clean and untouched since the run ended, the worktree and branch (same name) are re-cut from the current `HEAD` and a line says so; otherwise the same ones continue. With a recorded pull request and no re-cut, a new `open_pr: true` only pushes ("pull request updated") while that pull request is still open (if it was merged, a squash merge included, or closed, a new one is opened); after a re-cut the recorded `pr_url` is cleared (kept in the run's notes) and a new pull request is opened when asked. agent-lyceum never merges.

See "Continuing a finished run" in [How a run works](how-it-works.md#continuing-a-finished-run).

## Answering questions

**Usage:** `resume <run-id> --answer [--no-edit] [--assume-defaults] [-p name]`

Answer the questions a waiting run asked. An agent asks with a `type: ask` mail (the lead always may; a member needs `can_ask_user: true`). The dispatcher stores all questions in one file, `runs/<run-id>/mail/ask-reply.md`, ends the run as `waiting` (exit `3`, lock released, no round used) and prints the file's path; `status` shows it too, with the number of open questions.

```xml
<ask-reply status="pending" asked_by="lead" round="7">
  <question id="q1" asker="lead">
    <text>Session or JWT for login?</text>
    <options>
      <option>session</option>
      <option>jwt</option>
    </options>
    <suggested reason="existing code already uses cookies">session</suggested>
    <answer></answer>
  </question>
</ask-reply>
```

You only fill in the `<answer>` tags:

- a question with `<options>`: pick one by its letter or number (`a`, `2`) or write it out, or type any text of your own (`other:` is optional). A short reply such as `local` is fine: answers are never limited to the options. Agents must write each option as its full content; an option that is only a label (`A`, `b)`) is rejected when the agent asks;
- a question without options: write any non-empty text.

Options:

- `--answer`: open the file in `$VISUAL`/`$EDITOR` (default `vi`) and check the answers. Once they are all valid, they are sent to the agent that asked (as a `reply` mail with an `<answers>` block) and the run continues.
- `--no-edit`: skip the editor and only check a file you already edited. Editing the file by hand and running `resume` does the same.
- `--assume-defaults`: fill every unanswered question that has a `<suggested>` value (marked `by="default"` in the file); the others keep waiting.

Also:

- if something is missing or invalid, the problems are listed and the exit code is `3`;
- in a terminal, `run` and `resume` open the editor by themselves when a run starts waiting;
- questions you already answered stay in the file and are not asked again when the agent asks a second batch.

### Solo pipeline

See [Solo verification evidence](solo-evidence.md) to enable `verify_done`, inspect results in the Web UI and replay a run offline.

With `solo.pipeline.enabled: true` in `project.yaml` (see [Configuration](configuration.md#solo-pipeline)), a solo run is followed by an independent review before it counts as reviewed. This setting controls the Solo pipeline only.

**Sharing a role across Solo and Team.** In the project config, point the member's `agent_md` at `agents/<role>/AGENT.md` and `memory.project` at `agents/<role>/memory`. Put shared rules in `shared/common/COMMON.md`. Describe the same work in the role and the opening paragraph of `skills/<name>/SKILL.md`. Enable `solo.pipeline.enabled` and set `solo.pipeline.reviewer`. With no matching rule, Solo can select a clear project role from its description. A tie can leave it unset. Team keeps the assigned role. Set `dispatcher.memory_retrieval.enabled: true` for both modes to retrieve entries. Team skips retrieval when disabled or unset. The Solo implementation pipeline falls back to its retrieval defaults in either case.

**Keeping shared persona text in one place.** A persona only needs its role. In Team and Solo runs the protocol already adds the write scope, the mail or report format and the location of `COMMON.md` to the prompt, so leave those rules out of `AGENT.md`. A standalone `call` has no mail and does not load `COMMON.md`. Put rules for the whole project in `COMMON.md`. Every agent of a run reads it on each wake and the prompt cuts it at 8 KiB, so text for a few roles, such as reviewers, belongs in their personas. A project `AGENT.md` replaces the global one; the two are never merged. If `agent_md` is set for the role in `team.yaml`, set it in `project.yaml` too, because an explicit path wins over the default project file. If you copy the global file to extend it, add your section below a marker line and compare the part above it with the global file whenever that file changes. `eval context` reports text repeated across personas. That is a maintenance cost, not extra tokens per wake, and it does not show copies whose wording has drifted apart.

Solo runs without the pipeline use the assigned role and load task and follow-up Skills through the same resolver as Team members. Regular Team tasks can load task and role Skills even with `read_only: true` or `playbook: investigate`. Write permissions stay read-only. Coordinators, reviewer roles (including configured reviewers), pinned reviews and tidy do not receive these implementation Skills. Optional `persona.yaml` may link to a regular file within the role directory (64 KiB maximum). A broken, escaping or invalid file produces a warning and blocks description fallback for that role.

New Solo pipeline runs keep private, masked recovery snapshots of implementation and review inputs in the run directory. Protect the entire directory, including the key. Resume checks requirements, permissions, recorded reviews and checkpoint evidence. Use a follow-up for new instructions. `eval tasks` reports recovery coverage. Clear removes the snapshots and keeps an expired metadata index outside tidy. See [recovery and retention](specs/38-solo-recovery.md).

1. **classify and assemble.** The first writable wake saves the selection and baseline to `runs/<id>/plan.json` and any model reply to `plan.raw.txt`. Each wake loads persona, skills and memory afresh. Task and follow-up `persona:` and `skills:` directives take precedence. On `resume`, the classify event records `reused: true` and the plan stays unchanged. The plan can also rule out a memory, domain note or skill it judges irrelevant: `choice.exclude` holds its `id`, `source` and `reason`. An excluded item is not loaded, and the manifest keeps it with `shown: false` and `exclusion: { stage: "plan", reason }`, also in a later wake whose search no longer finds it. A skill the task names is always loaded. Exclusions end when a follow-up brings other work; a review fix keeps them.
2. **implement.** The agent works and sends `done`. The `verify` commands run before the report is accepted, as for any run. The agent does not commit (the Codex sandbox refuses writes to the shared `.git`): the dispatcher commits its files when the run ends, and the review reads that commit. If a solo report is not `completed` and mentions a refused Git write, it goes back once so the agent can say whether anything else is left. The next report stands: `completed` still has to pass `verify` and the review, and `partial` stays `partial` without a review.
3. **review.** The configured `solo.pipeline.reviewer` (read-only, a fresh instance; on a runtime outside the set of writing runtimes) reviews the exact head. At most `max_review_rounds` reviews (1 or 2, default 2).
4. **fix.** Only blocking findings within the acceptance criteria go to the implementer. After the review budget is spent, a human takes over.

**Deterministic workflows.** Opt in with `workflow:` in the leading frontmatter of a task file, then run `node "$LYCEUM_CLI" run --agent <member> --task-file task.md`. For example:

```markdown
---
workflow: fix
---
Repair the login regression and cover the failing case.
```

| Workflow | Ordered stages |
| --- | --- |
| `investigate` | Evidence → cause report (read-only repository access throughout) |
| `fix` | Reproduction → repair → regression verification → independent review |
| `feature` | Requirements → design → implementation → acceptance → independent review |
| `refactor` | Baseline tests → refactor → behavior checks → independent review |

Only the repair, implementation and refactor stages grant repository write access to the agent. Code workflows require an independent reviewer and configured `verify.commands`. Configure a check that fails on the original defect for `fix`, and passing baseline checks for `refactor`. The dispatcher runs those configured commands at reproduction or baseline and runs the normal verification before accepting the final report. Task text and stage reports cannot supply executable dispatcher commands. Investigation still runs any configured final verification. Configure only checks appropriate for a read-only investigation.

Each stage requires a `done` report with `outcome: completed` and `## Workflow evidence` containing `Stage: <current-stage>`, `Status: pass` and concrete evidence (up to 8 KiB). An absent, failed or out-of-order report cannot advance the workflow. A failed stage may report `blocked` or `failed`. Accepted evidence is stored in `state.json` (schema 5), and transitions and rejections appear in `log.jsonl`. Resume continues from the current stage. An explicit follow-up restarts the workflow, optionally choosing another workflow. Automatic review fixes repeat the writing stage and final checks within the existing two-review limit. Upgrade older readers before using these runs. Tasks without a workflow directive on a new run retain the ordinary Solo pipeline.

Each distinct user follow-up on a new Solo run gets its own review budget. The CLI compares the request text after trimming and normalizing CRLF. Resending the current request, automatic fixes, new commits and interrupted resumes keep the same budget. Replaying an earlier request is refused. Older runs without delivery identifiers share one run-wide budget.

Solo pipeline resumes keep the original implementation runtime and skip cross-runtime implementation fallbacks. Solo skips fallbacks onto implementation runtimes unless that runtime was explicitly selected as the reviewer's primary and policy permits it. Resume reports an earlier request replay together with its remaining budget and known runtime conflicts. Every successful writable wake still counts toward reviewer independence, even when the tree is unchanged. If preflight blocks the wake, restore the original configuration or arrange human review. A completed implementation with passing checks still needs a passing delivery gate.

In `eval tasks --json`, `pipeline` separates the latest round count and stop reason from all historical verdicts, current head coverage, budget usage and human review status. Older runs use the latest pipeline log event when available.

Write one finding per line, for example `FINDING: blocking in-scope | Missing failure case`. Use `blocking` or `nit` with `in-scope` or `out-of-scope`. A request for changes needs an in-scope blocker. A contradictory verdict, missing evidence or invalid reference leaves the review `skipped`. Both the pipeline and manual Solo reviews follow the [evidence contract](#solo-review-evidence).

The result is on the run as `review` (`status --json`: `run.review`) and `needs_human_review`: `pass`; `exhausted` (no review rounds left); `fail`; or `skipped` (the review could not run: nothing committed, the fix changed nothing, or the reviewer was refused by the runtime policy). Anything other than `pass` ends the run `completed` with `needs_human_review: true`, and `status` lists it under `Needs review:`. **`completed` does not mean reviewed: read `review`.** The pull request is not opened for a pipeline run; open it after the review passes.

If a completed solo run has no recorded `review`, `resume <run>` uses the current pipeline settings. Enabling the pipeline can therefore trigger a first review even for a run completed before you enabled it. An interrupted review continues from the ledger and stored replies. While review or a fix is running, a second `resume` cannot take the run lock.

**Solo review context (#310).** Automatic review and manual `review submit` rebuild optional context for each pinned patch base and head. To give a reviewer named `common-reviewer` a UI perspective, place `AGENT.md` and the following `persona.yaml` under `projects/<project>/agents/common-reviewer/personas/ui/`. The same layout under the global agent library is supported. Project metadata takes precedence.

```yaml
scope: ["src/web/**"]
keywords: [keyboard, focus]
skills: [accessibility-review]
```

In the front matter of `skills/accessibility-review/SKILL.md`, grant `lyceum: {reviewers: [common-reviewer]}`. The scope score uses actual changed paths. Keywords match paths, the original task and follow-ups. The highest score (0.5 × path coverage + 0.3 × keyword coverage) must reach 0.3 and lead by 0.1. With no clear match the reviewer keeps its usual prompt. The selected perspective can add explicitly authorized project or global skills and, with `dispatcher.memory_retrieval.enabled`, relevant excerpts from its own `memory/`. The selector ignores implementation plans and never uses task directives to force a selection.

Optional data is fenced separately from requirements and capped by `dispatcher.max_optional_bytes` (16 KiB by default). Missing or oversized items are skipped. The reviewer retains the same permissions, evidence and verdict contract. Inspect `runs/<run>/review-context-<review_id>.json` for the head, scores, sources and skip reasons. The manifest omits the text itself.

**Persona and memory.** Candidates are the directories with an `AGENT.md` under the project's `agents/` and then the global agent library (reviewers are excluded and the running role needs a positive score). An optional `agents/<name>/persona.yaml` next to `AGENT.md` declares `scope` (globs matched against the paths named in the task) and `keywords`. The score is `0.5 × scope + 0.3 × keywords + 0.2 × memory`, where memory is the persona's best retrieval hit relative to the best one scanned (never divided by less than 8). A persona is loaded only when its score is at least 0.35 and at least 0.1 ahead of the runner-up; at most one, otherwise none. Memory adds at most 0.2, so only personas that could reach 0.35 with a perfect memory hit are scanned. A task file can force the choice with a leading front-matter line `persona: <name>`, or turn it off with `persona: none`. Every follow-up task file (`resume <run> --task-file`) may carry its own `persona:` line (the latest wins) and its own `skills:` (added to the original task's); the follow-ups lyceum writes itself for review fixes carry none, so they change nothing. A `persona.yaml` that does not parse is ignored and listed under `warnings` in the manifest. An inferred role supplies role memory while preserving the executor's task memory. Explicit and metadata choices add persona memory to the executor's roots.

**Skills and shared notes.** Keep defaults in `team.yaml`, role instructions and private notes under each role, and project conventions in `COMMON.md`. Domain subscriptions never search role folders. Selection controls prompt inclusion. It does not provide filesystem read isolation.

```text
<home>/
  team.yaml
  agents/<role>/{AGENT.md,memory/}
  skills/<name>/SKILL.md
  domains/<domain>/<note>.md
  projects/<id>/
    project.yaml
    agents/<role>/{AGENT.md,memory/}
    skills/<name>/SKILL.md
    shared/common/COMMON.md
```

Add `skills/reconcile/SKILL.md` for shared use or put it under one project for local use. The folder names the Skill. A local folder shadows the global one even if denied or malformed. Remove the entire local folder to restore global lookup.

```markdown
---
description: Check refund invoices against payment records
lyceum:
  projects: [shop, support]
  keywords: [refund, credit memo]
  reviewers: [finance-reviewer]
---
Compare each invoice with its original payment.
```

All header fields are optional. The CLI ignores previous external rules. Before use, restrict shared Skills in their own headers or move them into project folders. Unknown keys in the header or in `lyceum` invalidate the Skill. Role inference and the classifier use `description` or the first paragraph. Omit `projects` for all projects within the folder’s scope. Optional `keywords` match literal substrings in the task or current mail, ignoring case (1–64 strings of 2–100 characters). Ordinary Solo, pipeline Solo and Team members load a match once, including when task front matter or `persona.yaml` also requests `skills: [reconcile]`. Explicit names cannot override project restrictions. Independent review uses requirements and changed paths and always requires the Skill’s `reviewers` grant, including for a review Persona. Omission grants no reviewer access. Add `needs: [diff]` under `lyceum` to a Skill that reviews a change: a read-only Solo task that mentions no change to look at, or says there is none (`no diff`, `無 diff`), does not load it, and the manifest gives the reason. After a follow-up, its text decides instead of the original task's; there, words such as “your changes” also name a change. A review fix always loads it. A Skill that only looks like a change review, or one the task names itself, is loaded with a note that there is no diff. Team coordinators only get domain notes. Calls, tidy and pinned review-target wakes skip automatic shared knowledge.

Discovery stops before a directory would exceed 128 entries. Explicit names still resolve. Use plain names starting with a letter or digit followed by letters, digits, underscores or hyphens. Match folder spelling exactly, including case. Symlinks, multiply linked SKILL.md files and invalid headers are skipped. Native requests use a 16 KiB cap with a truncation notice and a directory reference for nearby scripts. Optional keyword matches skip oversized files.

**Subscribe once per project.** Add this top-level block to each subscribing `project.yaml`. Omit it for no domains. List at most 32 distinct names. Invalid subscriptions fail config loading. Each subscription independently grants review access only to the listed reviewers.

```yaml
domains:
  - name: billing
    reviewers: [finance-reviewer]
```

Add `domains/billing/refunds.md` containing “Refund invoices require a payment reference.” A task about refund invoices can now retrieve the excerpt. Subscriptions use a separate retrieval pass with the enabled `dispatcher.memory_retrieval` weights and top K, otherwise the retrieval defaults (five results). They do not enable role memory. Edit, rename or remove Markdown files before the next task. Update explicit references when renaming a Skill. No index maintenance or rebuild is needed.

Keyword matches and retrieved notes compete for `dispatcher.max_optional_bytes`. Check `shown`, `dropped` and warnings in the assembly manifest or `stages/knowledge-r<round>/<agent>/context-manifest.json`, and `included` and `skipped` for reviews. Inclusion records prompt delivery only. Run `npm run build` once, then `node scripts/check-knowledge.mjs` for a disposable three-project exercise with simulated model responses.

**Records.** `runs/<id>/stages/assemble-r<wake>/context-manifest.json` holds the instruction files, the chosen persona, the skills, every candidate's scores, the memory found (with hashes) and a hash of the context. Each item says whether the agent was shown it (`shown`): `true` when it is in the prompt; `false` when the context selector dropped it (for `dispatcher.max_optional_bytes`); `null` for the repo's `AGENTS.md` and `CLAUDE.md`, which the runtime loads itself and lyceum cannot confirm. `dropped` lists every id the selector dropped (items and provider blocks alike), and `context_sha256` covers the items not dropped plus that list. The manifest is written once per wake, after the selector has run, through a temporary file and a rename, so it never claims content that was not sent; if it cannot be written the `assemble` end event carries `manifest_error` and the run goes on. Retries and fallbacks inside a wake reuse that wake's manifest, and a resumed run assembles again from the current config. A wake that was interrupted before it started leaves a manifest that the next assemble of the same round overwrites: the `assemble` end event whose `context_sha256` matches the file is the live one. Only hashes and sizes are retained for item content. `log.jsonl` gets `stage-start` and `stage-end` events (`schema_version: 1`; the `assemble` end event also lists `skills`, `missing_skills`, `dropped` (everything the selector dropped, including provider blocks) and `context_sha256`, `stage` = `classify`, `assemble`, `review`, `fix` or `pipeline`). [`export`](#export) prints them.

**Per-call record.** Every wake attempt of a run adds one line to `runs/<id>/context-calls.jsonl`, with or without recovery and with or without the pipeline. So does every attempt of the classifier and of an independent review (`review submit` included), in the run they belong to; `purpose` tells them apart: `wake`, `classify`, `review` or `call`. An agent-lyceum `call` writes the same record to its own `<home>/calls/<call-id>/`, which `eval selection` does not read. It lists each source with its `id`, `version` (sha256 of the whole source), whether it was `selected`, and whether the final request carried it (`sent`: `full`, `partial`, `none` or `unknown`). Whatever was not selected, dropped or cut also has a `stage` and a `reason`. `phase` is `start` for the agent's first wake, the classifier and a `call`, and `during` for later wakes and reviews. `round` is `0` for everything but a wake. A classifier's candidates are `partial` when only their summary was offered. `verdict` is `fail` when a required source was cut or lost, or the agent read one it has no grant for, and `unknown` when delivery cannot be confirmed. A `fail` also writes `context-required-lost` or `context-unauthorized-lookup` to `log.jsonl` (for a review or a `call`, to its progress output); it does not stop the run. When the sources could not all be collected, the record says why in `incomplete` and never passes. The file holds no source text. What the model received is always `unknown`, as is delivery of the repo's `AGENTS.md` and `CLAUDE.md`. `runtime_lookups` is what the agent did by itself, as far as the runtime reports it; only Codex does. `events` has one entry per tool call, in order and never merged: its `item`, `thread` and `turn`, the places of its start and end in one count (`started`, `completed`), and the context files it read, with version, scope and whether they are `authorized`. `state` is `resolved` only for a plain `cat` of absolute paths whose whole content came out, or a tool that reads no file; `npm test` is `unresolved`, a call without an end `unfinished`. `returned: full` means the tool gave the whole file back, not that the model got it: Codex does not report the model requests inside a turn, so `next_request` is always `unknown`. `coverage` is `reported` only with valid events from the first turn to the end of the process, `partial` when some may be missing (`gaps` says why: an unreadable line, an unknown event, a failed or unfinished turn, a timeout), and `opaque` without any valid event, as always for Claude and Cursor. [`eval selection`](#eval-selection) reads this file.

**Patch base.** When the task branch merged the base branch in, `lead.patch`, the file count and the diff the reviewer sees start at the merge base with the base ref, so commits that came in with the merge are not counted as the agent's work. `result_branch.base` is unchanged and `result_branch.patch_base` is set when it differs.

## status

Local preview of unverified, undelivered drafts with uncertain external effects: `status -p <project> --task-id <full-id> --draft-preview <agent> --json`. This reads only failed attempts tied to direct unread mail. It does not start a wake, deliver drafts or authorize replay. On resume, temporary receipts without confirmed release remain pending cleanup.

**Usage:** `status [-p name] [--task-list [project] | --task-id id] [--monitor [--interval sec]] [--json [--watch [--heartbeat sec]]]` / `status --web [--port n] [--host addr] [--no-open] [--exit-with-parent] [--allow-host name] [--heartbeat sec]`

Shows the agents, unread mail, what is running right now (agent, elapsed time, message being handled) and the last run (task source, rounds, end reason, output tokens). A `Needs review:` block lists the project's runs that ended `completed` but still need a human review (`review` is `exhausted`, `fail` or `skipped`, or `needs_human_review` is set) with the run id, the review result and the reason. A Solo run that is `partial` only because its cross-runtime review is missing, and whose head can be reviewed now (its verify still matches, its branch has not moved, the review budget is not used up), shows as `待審查`, and as `已完成` while `review gate` passes for its current head. A rejected or stale review, or any other `partial`, still shows as `部分完成`. The recorded `outcome` stays `partial`; `--json` adds `review_status` (`pending` or `passed`).

Options:

- (none): also prints the full wake-by-wake record of the latest run.
- `-p name`: the project.
- `--monitor`: keep a live page open, showing only the latest three wakes of each run.
- `--task-id id`: print everything about one task (every wake, its result, log directory). `id` is a full run id, a name or a unique prefix of either.
- `--task-list [project]`: list every run of the project with its id, state, rounds and task (feed the id to `resume`).
- `--json`: print the same report as JSON (`schema_version: 1`, no colour, nothing else on stdout; errors go to stderr with a non-zero exit). It works with `--task-list` and `--task-id`. Text and JSON are made from the same report.
- `delivery`: `--json` carries this object on every run, also with `--task-list` and `--task-id`. It says whether the result can be delivered, from the recorded verification, review and [review gate](#review). It is additive: `schema_version` stays `1`, and `state`, `outcome` and `review_status` keep their meaning. The v0.84.0 release does not have it. The fields are `state`, `reason` (a fixed code), `detail` (one sentence), `next` (`[{ "text", "command"? }]`) and `evidence` (`verification`, `review`, `gate` and, when known, `head`). Missing, outdated or unreadable evidence is never `deliverable`, and `deliverable` does not authorize a merge.

  | `state` | Label | Meaning |
  |---|---|---|
  | `running` | `執行中` | The run is working |
  | `waiting` | `等待中` | It waits for your answers or for a quota reset |
  | `blocked` | `受阻` | Something has to be done first: for example verification that failed, is missing, outdated or not configured, a rejected or used-up review, a needed human review, or partial work |
  | `in_review` | `待審查` | Verification passed and the independent review of the current commit is still missing |
  | `deliverable` | `可交付` | Verification passed for the current commit, and the review passed or is not required |
  | `stopped` | `已停止` | Interrupted, cancelled or failed; no trusted end record; the result branch is gone; or completed without changes |

  The text report shows the same as one line, `交付：<label> · <detail>`. The older outcome label stays beside it, and the `--task-list` text is unchanged.
- `--web`: open a local browser page for every registered project (default `127.0.0.1:8787`). The page shows a wake timeline, one block per agent with what it is doing, tokens and cache, plus agents, steps, the queue and fallback. It also asks Claude and Codex, with each runtime's own command, how much of the account usage limit is left, and refreshes that about every 5 minutes while a browser page is open. When any registered project has an agent or fallback on `cursor`, it asks Cursor too: unlike `doctor`, this reads your Cursor login (the CLI's `auth.json` in `CURSOR_CONFIG_DIR` or `~/.cursor`, the macOS keychain entry `cursor-access-token`, `CURSOR_API_KEY`, then the Cursor IDE's `state.vscdb`) and sends it only to Cursor's own API (`api2.cursor.sh`; `CURSOR_API_ENDPOINT` is honoured only for another `https://*.cursor.sh` host). A token the API refuses is skipped for the next one. A button on the page asks again immediately. Summarize progress, beside the task title, asks that project's lead runtime to write the task on screen as a short account; pressing it again writes a new one, and nothing is saved. Finished tasks stay listed. A solo run that went through the pipeline review reads "完成（審查通過）"; one whose review did not settle on a pass, or that is flagged `needs_human_review`, reads "完成（待人工審查）" in the warning colour and stays on the open list, because `completed` alone no longer means reviewed. `--port` (0 picks a free port), `--host`, `--no-open`, `--allow-host` and `--exit-with-parent` apply only with this option. **Breaking:** the server now rejects requests whose `Host` header is not `127.0.0.1`, `localhost`, `::1` or the `--host` value (HTTP 403; a missing or malformed `Host` is 400), and `POST /quota` rejects a cross-site `Origin`; this stops DNS rebinding. If you reach the page through another name (for example `mybox.local` in `/etc/hosts`), pass `--allow-host mybox.local` (repeatable). The Host and `POST /quota` checks are skipped when `--host` is not a loopback address. `--exit-with-parent` makes the server exit when its parent process goes away or its stdout is closed; the status-monitor mod uses it. `GET /health` returns `{ app: "agent-lyceum-web", version, pid, ppid, home, started_at }`. If the port is already taken, the process prints one line to stderr saying who holds it (`status --web: port N in use by agent-lyceum-web pid P home H`, `... by another program`, or `... no answer in 1 s`) and exits 1. `--heartbeat` is how often the project list is scanned again, default 5 seconds. It cannot be combined with `--json`, `--watch`, `--monitor`, `--task-list`, `--task-id` or `-p`. Build the page first: `pnpm --dir web install && pnpm --dir web build`. The page can also run every other command; see [Web console](web-console.md). **Restriction:** with `--host` set to a non-loopback address, all of `/api/*` (reads and writes) is refused with HTTP 403 and cannot be enabled; the read-only status page still works.
- For an agent with a `fallback` chain, `--json` also carries `runtime` (the runtime of its latest wake, so it can differ from the configured one), `model`, `fallback` (`{ "from": "<runtime>/<model>", "kind": "rate_limit" }`, only while it runs on a backup) and `cooldowns` (`[{ "model", "kind", "remaining_sec" }]`, the models of its chain that are cooling down; `model` is the raw key, `claude-code/` for a runtime's default model). Agents without a chain have none of these fields. The text report adds a line per agent on a backup and per cooldown. Additive; `schema_version` stays `1`.
- `--json` also carries, per agent, `can_message` (who it may send mail to; `all` expanded, itself left out), and, for every message in `run.active[*].handling`, `run.queue[*]` and `run.wakes[*].handling`, a `digest`: short sections by message type (`[{ "label": "目標", "lines": ["…"] }]`). Both are additive; `schema_version` stays `1`.

## clear

**Usage:** `clear <run> [-p name] [--dry-run] [--keep-worktrees]` · `clear --merged [--older-than age] [-p name] [--dry-run]` · `clear --lock [run-id] [-p name] --force`

Delete a task (run) by id, name or unique prefix (an ambiguous prefix lists the candidates and exits `1`): its run directory (state, log, result, kept copies of reverted protected-file edits, mailboxes), its **task memory** (the handoff notes included), and its agents' git worktrees, branches and snapshot refs. Global and project (long-term) memory is never touched. Before deleting, `clear` keeps what the run decided, and the **決策** page of the web console shows it. A `## Decisions` section of `###` blocks is one file per decision in `shared/common/decision-log/`: `run-<id>.md`, then `run-<id>-2.md`, `run-<id>-3.md`, and so on. The file title is that block's heading. The body writes `## Context`, `## Decision`, `## Alternatives` and `## Consequences` only when the block has that text; a block without `**Context:**` still uses the task summary, and prose that is not under a label is kept in `## Decision`. A `###` line inside a fenced code block is not a new decision. Free text with no `###` heading stays one file, `run-<id>.md`, with that text under `## Decision` and no invented Alternatives. A non-empty `## Not done` is written as `## Follow-ups` on the first file only, not as `## Consequences`. Each file this command writes ends with `<!-- adr-end run=<full run id> n=<k>/<total> -->`, where `k` is that entry's place in the report. A final path is either absent or that complete file. It counts as already saved only when the last non-empty line is that marker for this run and this `n` and frontmatter `run:` is this run. A footer that is not the last non-empty line is incomplete. A body line that would have been an end marker is written with a leading backslash. Before deleting a run that has decisions, clear copies `result.md` byte for byte to `shared/common/decision-log/reports/<full run id>.result.md` (the full id, never a shortened one) and checks that copy. The copy is never promoted, never removed by `tidy --undo`, not shown in prompts, and not listed on the decision page. A problem with an existing ADR path (a directory, a symlink, a file cut short, another run, a file with no `run:`, or an id another run already uses) is a warning that names the path; clear still deletes the run, because the report copy is the record. clear always writes its own files under `decision-log/` and does not skip them because `records/decisions/` already has that id. There is no hash suffix and no renaming. A run whose report lists no decision (missing, empty or `None`) saves nothing and writes no report copy. If the report copy is missing or its bytes differ, clear throws and deletes nothing. `--dry-run` writes nothing. A run that was interrupted (its process is gone, it never ended) is cleared directly, without `clear --lock --force` first; `clear` replaces and removes the stale run lock itself. It refuses, and deletes nothing, while the run's process is still running (a live process holds its lock) or while a worktree holds work that is not in your repo (uncommitted, or committed but not brought in); it lists that work. Symlinks are never followed out of the project home. Before it takes the project lock, clear checks the config home and every directory down to the project, `tidy-promoted/`, `decision-log/`, `decision-log/reports/`, `records/decisions/` and `records/.archive`. A symlink or a non-directory makes clear throw with that path, write nothing and delete nothing, and it does not create `locks/` at the symlink's target. `tidy --undo` runs the same check before its lock. Progress is journaled in `projects/<name>/cleanup/`, so an interrupted `clear` is finished by repeating the same command. List ids with `status --task-list`.

Options:

- `-p name`: the project.
- `--dry-run`: only print what would be deleted and kept.
- `--keep-worktrees`: keep the worktrees and their branches, and still clear the rest.

**`clear --merged`** clears, in one go, every finished run that leaves nothing behind: its worktrees and branches are all in the repo, so the plan has no refusal and keeps nothing. Runs that are still running, that hold work not in the repo, or that would keep a branch are skipped and listed with the reason; nothing is forced. Each cleared run is handled exactly like `clear <run>` (its decisions are kept first). It takes no run id and does not combine with `--keep-worktrees`.

- `--older-than age`: only runs that ended at least this long ago: `14d`, `12h`, or a bare number of days.
- `--dry-run`: print what would be cleared and what is skipped.

Each run keeps its own worktrees with their own installed dependencies, so finished runs add up on disk. `status` and `doctor` say so (`cleanup_advice` in `status --json`) when finished runs older than 7 days still hold worktrees, and a run that ends on a result branch prints the `clear` command to use after the merge. They only suggest; `clear` runs only when you run it.

**`clear --lock`** removes the run lock a crashed run left behind. Each active run holds its own lock. Without `--force` it only shows who holds the lock. Without a run id it acts on the only lock; when several runs hold one it lists them and asks you to name the run. A lock file that cannot be read is cleared too.

With `--force`:

- the lock is removed even though its owner cannot be confirmed dead.

**Upgrading from an older version:** on Linux a lock records the holder's start time as `proc:<ticks>` (read from `/proc`), where older versions wrote the `ps` text. The two cannot be compared, so a lock written by an older version is judged by its pid alone: if that pid has since been reused by an unrelated process, the stale lock is not reclaimed automatically and you need `clear --lock --force`. An older version's project-wide `lock.json` is still honoured: while its process is alive it counts as one active run.

A concurrent run's lead branch counts as work that is not in the repo until it is merged into `HEAD`.

For a run that worked in the project folder, `clear` is refused while `HEAD` is the task branch (it does not switch for you; switch to another branch, then clear again). The branch is not deleted when its tip is not yet in the current `HEAD`; it is kept and `clear` says why.

## doctor

**Usage:** `doctor [-p name] [--task-file f] [--json]` · `doctor --resolved [-p name] [--json]`

Check the setup without running any agent:

- configuration (each agent's enforcement level is printed; the `handoff` column is the protection of the run's handoff notes, `n/a` for the lead because it may write them);
- git (for parallel runs);
- whether `gh` and `origin` are available for opening a pull request (when the repo is a git repository with a commit);
- the project lock;
- the CLI of every runtime used only by a `fallback` chain: whether it is installed. A missing one is a warning, not an error, and does not stop a run (a run checks the primaries only). Login is not checked;
- what each runtime CLI supports, read from its `--version` and `--help` (JSON output, resume, sandbox settings, effort; each is `yes`, `no` or `unknown`).

Options:

- `-p name`: the project.
- `--task-file f`: also check a task file.
- `--resolved`: print the effective settings instead; see below.
- `--json`: print the report as JSON.

Exit 1 on configuration errors or when something the team needs is explicitly unsupported. It does not read credentials: login status is reported as unknown. `run` and `resume` do the same capability check first: they refuse to start on an explicit `no` and warn on `unknown`. A real end-to-end check against the live CLIs (a tiny task) spends tokens and is deliberately manual.

The last line of the text output summarises the checks: no errors and no warnings prints "No problems found."; warnings only says there are no errors and how many warnings to review; any error prints "Problems found:" with the error count, plus the warning count only when there are warnings. `info` and `ok` lines never count. Warnings alone do not change the exit code (still `0`), and `--json` output is unchanged.

**`doctor --resolved`** runs no check and prints every effective setting (global library, project file and defaults merged) and where it came from: the file and key, `default`, or `inferred from <model key>` when the runtime was recognised from `model`. Project values replace global ones; lists (`can_message`) are replaced, not merged; relative paths are resolved against the file they were written in.

Example: with `model_tiers: { claude-code: [haiku, sonnet, opus] }` in `team.yaml` and `fe-member` set to `model: opus`, `node "$LYCEUM_CLI" doctor --resolved -p demo` includes these rows (excerpt of real output; the other rows are omitted):

```
model_tiers.claude-code = ["haiku","sonnet","opus"]                                 team.yaml
agents.fe-member.model = opus                                                       team.yaml
agents.fe-member.model_tiers = ["haiku","sonnet","opus"]                            team.yaml
```

## Runtime access

Starting an agent needs the owner's consent, given once per Data directory for every project in it. There are three states:

| State | Set by | Effect |
|---|---|---|
| Trusted | [`--accept-runtime-access`](#init) in a new Data directory, or `runtime_access: i-trust-this-host-and-providers-without-read-isolation` in `preferences.yaml` | Agents, reviewers and semantic calls start with the runtime's current sign-in |
| Not decided | Nothing | Launch refused. No agent or model starts and no consent is saved |
| Strict | `runtime_access: require-read-isolation` in `preferences.yaml` | Only [isolated Solo on macOS](specs/37-trusted-environment.md) can start. Everything else is refused |

`preferences.yaml` wins over the saved consent. Strict is never lowered to trusted, not even with `--accept-runtime-access` or when isolation cannot be provided: the launch stops and says why.

**What trusted means.** There is no OS read isolation. The runtime processes can technically read whatever your account can read, including other projects, memory and credentials, and may send it to their model providers. Context selection limits what Lyceum supplies, not what a process can read. If you do not accept this, do not consent.

**What it does not grant.** Consent covers reading and sending only. Project and role write limits stay, and Team, pushing and publishing need their own approval. Lyceum does not copy credentials or change the runtime's global settings.

### Semantic calls

Lyceum can ask a model which Skills fit a piece of work (`select`), and separately which ones were to be expected (`evaluate`). These calls follow the same consent and strict rules. The requirements are:

- Each call is a new session, never a resumed one, with all tools and MCP servers off. Development agents keep the tools they were granted.
- The input is the role, the phase, the original request and constraints, and the descriptions of the authorized candidates. Personal instructions, hooks, history, memory and Skill bodies are left out. `evaluate` is not given the executor's conclusions, the selection or what was delivered.
- Only `gpt-6.3-astra` on Codex and `claude-opus-5-6` on Claude Code are accepted.
- In strict mode they run inside the isolated Solo with its local relay, or not at all.
- A missing or invalid reply is `unknown`, never a pass.
- `skill_tasks[].plan.semantic.receipts` in `context-calls.jsonl` holds the purpose, a hash of the call ID, the model and the usage, or `null` when usage was not reported. `status` and `eval` only read records and start no model.

Having no tools limits the model, not the CLI process. That process still has the read access described above.

### Checking semantic calls on macOS

These are steps for a maintainer, not a record of a passed check. The two trusted runs make four real model calls. Use the runtimes' existing sign-in. Do not open, copy or print credentials, and do not list or edit the account's own runtime settings.

**Prepare.** Use the same package for both runtimes and record its commit, version and SHA-256, the CLI versions and the macOS version. Install it in a test directory (`PKG` is the installed package folder). Create separate empty directories for `CHECK`, `OUT`, `CONFIG` and `DATA`, and a synthetic Git repository `FIXTURE` with one commit. In the fixture put a unique marker text in `AGENTS.md`, `CLAUDE.md` and one Skill for each runtime, and add a project hook and an MCP server whose only action is to create a marker file in `OUT`. Save these two files in `CHECK`.

`spy.mjs` records what the process starts, with environment variable names but no values. For a fixed list of switches it also records whether each has the expected value (`true` or `false`):

```js
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const log = (row) => fs.appendFileSync(process.env.SPY_LOG, JSON.stringify(row) + "\n");
const expected = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_ARTIFACT: "1",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
};
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]) {
  const original = childProcess[name];
  childProcess[name] = (cmd, ...rest) => {
    const args = Array.isArray(rest[0]) ? rest[0] : [];
    const options = rest.find((x) => x && typeof x === "object" && !Array.isArray(x)) ?? {};
    const env = options.env ?? process.env;
    const switches = Object.fromEntries(Object.entries(expected).map(([key, value]) => [key, env[key] === value]));
    log({ name, cmd, args, cwd: options.cwd, env: Object.keys(env).sort(), switches });
    const child = original(cmd, ...rest);
    if (name === "spawn" && child.stdin) {
      const end = child.stdin.end.bind(child.stdin);
      child.stdin.end = (data, ...more) => {
        log({ stdin: String(data ?? "") });
        return end(data, ...more);
      };
    }
    return child;
  };
}
syncBuiltinESMExports();
```

`probe.mjs` makes one `evaluate` and one `select` call through the packaged code:

```js
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
const [pkg, home, runtime] = process.argv.slice(2);
const { createSemanticInvoker } = await import(pathToFileURL(pkg + "/dist/src/semantic-invoker.js").href);
const invoke = createSemanticInvoker({ home, runtime, timeoutSec: 300 });
const view = {
  role: "developer",
  phase: "start",
  sources: [{ id: "s0", kind: "request", text: "Fix the date parsing bug in the CSV importer." }],
  candidates: [
    { id: "c0", description: "Debug and fix defects in data import code." },
    { id: "c1", description: "Design marketing banners." },
  ],
};
for (const purpose of ["evaluate", "select"]) {
  try {
    const { callId, model, usage, answer } = await invoke({ purpose, ...view });
    const call = createHash("sha256").update(callId).digest("hex");
    console.log(JSON.stringify({ purpose, call, model, usage, answer }));
    if (!answer) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({ purpose, error: error.message }));
    process.exitCode = 1;
  }
}
```

Run each case with `RUNTIME` set to `codex` and then `claude-code`, and `CASE` to a name for the case. The subshell removes the API key variables and `CLAUDE_CONFIG_DIR`, so that the default sign-in is what gets tested and your own shell keeps its settings:

```bash
(
  unset CODEX_API_KEY ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CONFIG_DIR
  export AGENT_LYCEUM_CONFIG_HOME="$CONFIG" SPY_LOG="$OUT/$CASE-$RUNTIME.jsonl"
  cd "$FIXTURE" && node --import "$CHECK/spy.mjs" "$CHECK/probe.mjs" "$PKG" "$DATA" "$RUNTIME"
)
```

| Case | Setup | Must be observed |
|---|---|---|
| Refused | `CONFIG` and `DATA` empty | Both calls end in an error, the spy file does not exist, `DATA` is still empty |
| Strict | `CONFIG/preferences.yaml` contains only `runtime_access: require-read-isolation`. Repeat with the `DATA` of the trusted case, which has a saved consent | The same, and the error says that read isolation is required. No trusted launch follows |
| Trusted | No `preferences.yaml`. After the owner agreed, `DATA` was filled by the setup command below with `--accept-runtime-access` | Exit `0`. `evaluate` puts `c0` in `required` and `c1` in `forbidden`. `select` returns only `c0`. Both have the expected model, reported usage and different `call` values |

Check setup too, before the trusted case. Use a subshell with the same `unset` and `AGENT_LYCEUM_CONFIG_HOME`: from `FIXTURE`, with `AGENT_LYCEUM_DATA_HOME` naming a directory that does not exist, run `node "$PKG/dist/src/cli.js" init --preset managed --json`. Without `--accept-runtime-access`, and in the strict case also with it, the result must be `consent_required` and the directory must still not exist. For the trusted case, point `AGENT_LYCEUM_DATA_HOME` at `DATA` and add the flag. This also registers the synthetic project. Setup does start the CLIs for version, help and login status, which is not a model call.

**Contamination.** For each trusted call, read the recorded arguments, working directory and input:

- The input is exactly the probe's request, and the `evaluate` input has no selection or result in it.
- The marker text is not in the arguments, the input or the reply, and the hashes of `FIXTURE` are unchanged.

Then record three things separately for new session, tools, MCP, hooks and personal instructions. One never stands in for another:

| Level | Evidence | What it shows |
|---|---|---|
| Arguments | `args` of the call, each option checked against the `--help` or official documentation of the CLI version in use | Lyceum asked for it |
| Environment | `switches` of the call. They apply to Claude Code only; `false` means missing or another value, and is expected for Codex | Lyceum passed the switch |
| Effect | Something the CLI itself reported or did that can be tied to this call | It took effect |

Without evidence of the effect, record it as `unknown`, even when the first two are in order. In particular:

- The Codex arguments contain no option for hooks. Do not report hooks as turned off for Codex.
- A marker file in `OUT` means that a hook or MCP server ran, which is a failure. No file proves nothing: `OUT` is outside the call's temporary folder, so the write guard blocks the write even if the hook or server did run. Do not loosen the guard or move `OUT` to get a result.
- The marker text only covers project files. A reply without it, or the model saying it saw nothing, proves nothing about personal instructions.

**Read-only queries.** Take the hashes and the file list of the trusted case's `DATA`. In a subshell like the one above, with `AGENT_LYCEUM_DATA_HOME` set to it and a new `SPY_LOG`, run `status`, `eval tasks`, `eval wakes` and `eval context` with `-p <name> --json` (the `name` that setup printed) through `node --import "$CHECK/spy.mjs" "$PKG/dist/src/cli.js"`. `DATA` must be unchanged and no runtime may have been started. If the spy file does not exist, nothing was started. Otherwise check both `cmd` and `args` of every row: a runtime can be started through `/usr/bin/sandbox-exec`, with `codex`, `claude` or only its resolved path (such as a version number) in `args`. A `sandbox-exec` row, or one you cannot explain, is not a pass.

**Evidence.** Keep the exit codes, probe output, spy files and before and after hashes for each runtime and case, all from the same package. The spy files contain local paths, so remove those before sharing. A missing receipt, `null` usage, a runtime that was not run or a different package leaves the case open. Results from a fake CLI do not count. This check does not replace the full regression, the independent review or the four first-use runs (each Host with Solo and with Team), and it does not show OS read isolation, which stays outside this version.

## demo

**Usage:** `demo [--dir path] [--runtime claude-code|codex] [--setup-only] [-y]`

Try agent-lyceum without setting anything up. It builds a throwaway sandbox (a tiny git repo whose `npm test` fails because `slugify()` is not written, plus its own agent-lyceum home with a registered project), then runs the real `run` on it: the lead hands the work to `fe-member`, and `qa-member` checks it. Your own home, projects and repos are never touched.

It makes real `claude` / `codex` calls, so it spends a little of your quota (a few minutes). It asks before starting unless you pass `-y`.

Options:

- `--dir path`: the sandbox directory, which must be new or empty (default: a new folder in the system temp dir).
- `--runtime r`: `claude-code` or `codex` for all three agents (default: whichever CLI is on your PATH, `claude` first).
- `--setup-only`: build the sandbox, write `task.md` and print the commands, but run no agents.
- `-y`: do not ask before running real agents.

When it ends it prints how to look around (`status`, `git log --stat` in the sandbox repo) and how to delete the sandbox. The exit code is the one `run` returned, see [Exit codes](#exit-codes).

## tidy

Reviewer personas configured under `reviewers` or the Solo pipeline reviewer are discovered in `agents/<reviewer>/personas/<name>/memory`. Use `--agent <reviewer> --persona <name>` to select one, including with `--undo <timestamp>`. Each persona has its own archive and write scope. Global persona memory requires `--layer global`.

Reviewer-only memory must stay under the reviewer’s directory for the chosen layer, separate from team memory and the Persona catalog. Global tidy and undo share an exclusive lock across projects using the same configuration home.

**Usage:** `tidy [-p name] [--agent a] [--persona name] [--layer project|global] [--full] [--dry-run]` · `tidy --undo <timestamp> -p name --agent a [--persona name] [--layer project|global]`

Have agents tidy their own long-term memory: merge entries that say the same thing, rewrite stale ones, and retire what is obsolete. **It only ever runs when you run it**: a run ending, a large memory or changes in the repo never start a tidy; `status` and `doctor` at most suggest one. The web console previews and runs memory tidy per project. It never marks or locks a run. The dashboard shows the latest project-layer Web job and its scope.

The agent is told the size of its `MEMORY.md` and the 4096 bytes of it that a prompt shows. When the index is over that limit, it is asked to shorten the lines first, then to merge entries on the same topic and archive the originals. This is an instruction, not a check: a tidy that stays over the limit still succeeds, and `doctor` keeps suggesting one.

Options:

- `-p name`: the project.
- `--agent a`: tidy only this agent (default: every agent).
- `--layer project`: the default; tidy the **project** memory of the agent(s).
- `--layer global`: tidy **global** memory. It is shared by every project, so it is only tidied when you ask.
- `--dry-run`: only print the memory sizes, the project changes and the missing paths. It wakes nobody, changes nothing and takes no lock.
- `--undo timestamp`: tidy nothing; undo the tidy with that timestamp instead. See below.

Task memory is never tidied (`clear` deletes it). Note that the project template gives agents global memory only: to use project memory, set `memory.project` for an agent in `project.yaml`. With no such agent and no project records in scope, the command says so and exits `0`.

By default, tidy skips unchanged targets. Each layer, agent and reviewer persona has its own checkpoint. A changed target still gets the complete tidy prompt. The checkpoint in `.tidy-state.json` covers live content, persona instructions, maintenance settings, project HEAD and missing paths. For the lead it also covers records, proposals and archive eligibility. Without live memory, the lead stores the checkpoint alongside records or proposals. Only a verified tidy updates it. Restoring files changes the inputs. Missing or legacy checkpoints trigger a full pass for that target.

Use `--dry-run` to preview candidates and skips. Use `--full` to process all nonempty targets in the selected scope even when unchanged.

Each selected agent with work is woken once per target, outside any run (no round is used), and may change only its own memory dir, and the lead's wake also the project records; during a tidy the runtime can only write those directories (no repo, mail or shared files). Retiring is archiving, never deleting: files go to `memory/.archive/<timestamp>/` under the same relative path, together with a `tidy-report.md` (what was merged, what was archived and why, what is still doubtful). The agent is shown the size and age of every memory file, the `MEMORY.md` index, what changed in the project repo (`git log` and `git diff --stat`) since the last tidy, and the paths its memory mentions that no longer exist. `memory/.tidy-state.json` remembers the repo `HEAD` of the last tidy; the first tidy has no baseline and only does the path check.

agent-lyceum checks the result: every file that existed before must still be in place or under this tidy's archive folder, `tidy-report.md` must exist, and the agent's other memory directories must be unchanged. If the wake-up fails or times out, or any check fails, the memory directory is put back exactly as it was, the baseline is not updated and the exit code is `1`. The command needs the project to itself: `tidy` (and `tidy --undo`) is refused while any run is active, and no run can start while it runs.

**Decisions from runs:** before the lead's wake-up, a project-layer tidy (the default, or `--agent <lead>`) turns each decision in the `## Decisions` of every **completed** run or a **partial Solo** run with a passing Delivery Gate into its own record: `records/decisions/run-<id>.md`, then `run-<id>-2.md` for the next decision of that run, with `## Context`, `## Decision`, `## Alternatives` and `## Consequences` only when the block has that text, and `## Follow-ups` (from a non-empty `## Not done`) only on the first. Free text stays one file. It also promotes the completed entries `clear` kept in `shared/common/decision-log/`, as those files stand (when the run folder is still there, those kept bytes are copied and the live report is not rendered over them), so the lead can merge them with the existing records in the same tidy. The runs are not touched. An id already held by `records/decisions/` or `records/.archive/` is known and skipped, whatever that file contains. A file kept in `decision-log/` is copied byte for byte when it is complete: its end marker is the last non-empty line and matches its own file name and run, and frontmatter `run:` is that run, or it is a marker-less file of this run with a non-empty `## Decision`, or it is a valid decision with no `run` (`status`, `date`, `title` and a Decision body). A footer that is not the last non-empty line is incomplete and is not treated as a marker-less file. Copies under `decision-log/reports/` are never promoted. A kept file that is not complete is skipped with a note and is not promoted. A live completed run is promoted from its report only when no file holds its id. Before publishing, tidy writes a pending manifest of the exact final paths and the exact temp paths, each with the sha256 of the raw bytes to be written. `tidy --undo` or the next tidy deletes a listed final path only when the sha256 of its raw bytes still matches, and a listed temp path only by that exact name. A rollback of a failed batch deletes a file it just published only when those raw bytes still match. Everything else in the directory is left alone and reported. The same symlink check as `clear` makes tidy write nothing. A decision this run already holds does not come back. Blocked and failed runs are skipped. `--dry-run` lists what would be promoted and explains gate and evidence failures. `tidy --undo <timestamp> --agent <lead>` also removes what that tidy promoted, except a file that was changed since.

**Reviewed partial Solo deliveries.** While the run exists, tidy promotes its decisions only when the delivery gate passes for the current branch head, requirements digest, and required verification. Before deleting the run, `clear` saves a passing gate's review ID, head, base, requirements digest, and verification head alongside the verbatim report backup. If a partial Solo run's gate fails, `clear` prints the reason before deleting the run and explains that its decisions will need a decision proposal. Later tidies use that evidence only for kept decisions whose bytes match the saved hashes and whose report backup is intact. The run and its kept decisions retain their original `partial` outcome. Previously cleared partial runs without this evidence still use the decision proposal workflow.

**Project records:** with `--layer project` (the default) the lead's wake-up also tidies the project records (`shared/common/records/`), even if the lead has no memory dir; `--agent <lead>` includes them, `--agent <other>` and `--layer global` do not. Merged or obsolete entries move to `records/.archive/<timestamp>/` with a `tidy-report.md`; nothing is deleted. Any violation rolls back both the memory dir and the records, and the exit code is `1`. `--dry-run` also prints a records line (files, size, active entries per kind). `doctor` and `status` hint when a kind is over its 12 KB budget; `doctor` also warns about invalid frontmatter and unknown `supersedes` ids.

**Proposals:** the lead's wake-up also archives decided proposals (see [proposals](#proposals)) to `proposals/.archive/<timestamp>/`, even in a project that has only proposals; a proposal that is still `proposed`, or decided less than 30 days ago, is never archived, and a tidy that edits a proposal is rolled back.

**`tidy --undo <timestamp>`** undoes one tidy: it moves the files of `memory/.archive/<timestamp>/` back to where they were and adds them to `MEMORY.md` if the index does not mention them. With `--agent <lead>` it also restores the records archive of that timestamp. `tidy` prints the timestamp, and the exact undo command, when it finishes.

- `--agent a`: whose memory to restore. Required.
- `--layer project|global`: which memory layer (default `project`).
- `--dry-run` cannot be combined with `--undo`.
- A file whose name exists now is not overwritten; it is reported and stays in the archive.

**Reusing reviewed project knowledge.** Use `--reuse` to preview JSON without waking an agent. Choose one source ID and the relevant agent or Skill. Inspect the evidence, review, scope and diff before passing the returned `approval` digest for that same selection. Each approval covers one change. Preview again after any source or target change.

```sh
node "$LYCEUM_CLI" tidy -p demo --reuse all --agent lead --dry-run
node "$LYCEUM_CLI" tidy -p demo --reuse decisions/run-example --agent lead --approve <digest>
node "$LYCEUM_CLI" tidy -p demo --reuse lessons/abc12345-cache --skill cache --dry-run
node "$LYCEUM_CLI" tidy -p demo --reuse lessons/abc12345-cache --skill cache --approve <digest>
node "$LYCEUM_CLI" tidy -p demo --undo-reuse <report-id>
```

Eligible sources are decisions passing the existing promotion rules and active records matching an independent proposal review by SHA-256. Older reviews without a record digest remain pending. A new decision is retained in records and must fit the active records budget. Memory goes to the selected agent’s project `reviewed.md` with a link in `MEMORY.md`. For a procedure, use separate `## Trigger`, `## Steps` and `## Verification` sections in the reviewed record, optionally `## Skill` with the project Skill name. Within a run decision use lines like `**Trigger:** cache miss`, `**Steps:** rebuild cache` and `**Verification:** second read hits`. Tidy prefers the named project Skill. If no name is recorded, choose an existing one with `--skill` or propose a new name.

Previews show add, merge, replace, skip or pending. To replace a managed block, include `--replace <old-source-id>` in both commands. The exclusive apply checks file contents after writing. It runs no steps or verification commands. Protect `projects/<name>/tidy-history/` as private data. It contains the review, full file versions and a separate verification result. Undo checks for intervening edits and keeps source records. Use the report filename stem to recover an interrupted write. New Skills still need to be selected by a task or persona.

## proposals

**Usage:** `proposals list [-p name]` · `proposals review [-p name] [--reviewer name]` · `proposals from-pr <PR#> [-p name] [--dry-run]`

An agent that runs alone (`run --agent`, or `call -p`) is not part of a team, so what it learns has no way into the project records, which only the lead may write. It can write a **proposal** instead: one Markdown file in `proposals/lessons/` or `proposals/decisions/` (next to `shared/` in the project folder, not under `records/`), with `status: proposed`, the facts it observed, its guess at the cause and at least one `evidence` entry (a file path with line and commit, a commit, a mail, or a command with its key output). The file name starts with a short id of its run, which the prompt gives it as a literal. It can only create and change its own `proposed` files: anything else it writes there, and anything it writes to the records, is put back and reported.

In a normal run, a teammate whose role name ends with `-reviewer` can also write one lesson proposal, `proposals/lessons/<short id>-<their name>-<slug>.md`, for a finding of severity `blocker` or `major`. The frontmatter needs `finding` (`mail` is the file name of the reply that carries `verdict:`, `severity` is `blocker` or `major`, `class` is one line) and at least one verified evidence entry (`path` at a commit, or `commit`). `minor` and `nit` are not proposals. The reviewer cannot write records or `proposals/decisions/`. When the lead accepts it, the new record's body needs a line that is exactly `## Evidence`, copying the evidence and the finding verbatim.

Only the lead decides a proposal: it accepts it by creating a **new** record and setting `status: accepted` with `accepted_as: <kind>/<id>` and `decided: <date>`, or rejects it with `reject_reason` and `decided`. In a normal run the lead is shown the pending proposals (at most 10, oldest first, with how well the evidence checks out) and its `done` is refused while an accepted or rejected proposal is incomplete. Pending proposals never block `done`.

- `proposals list`: show how many wait, the oldest date, the evidence and every incomplete decision. Changes nothing. `status` and `doctor` also mention what waits.
- `proposals review`: for a project with no normal run (only `run --agent` or `call -p`), wake the lead once to decide the pending ones and write the records. It needs the project to itself (refused while a run or a `call -p` is active); the lead may write only the records and the proposals; and the whole review is undone if a decision is incomplete, a record or proposal is deleted, an already decided proposal changes, a records kind goes over 12 KB or the report `proposals/.reviews/<timestamp>.md` is missing. Without a reviewer, the lead uses the existing tidy settings.
- `proposals review -p demo --reviewer cli-reviewer` opts into independent review. Resolution checks project `reviewers`, project `agents`, then the global library. A single-member project can use a global reviewer. Claude Code or Codex gets a prompt-only wake with tools disabled, no tidy overrides and no fallback. An available sandbox and explicit runtime trust are required. OS read isolation remains unavailable.
- For new Solo pipeline runs, independent acceptance also requires a `Recovery-ID: <event ID>` line in the proposal body linking a confirmed decision or a confirmed correction with known cause and after-evidence. Keep the Git evidence and review before clearing the run.
  - Solo self-corrections, failed verification, review returns and undelivered work can all yield lessons. Separate observations, hypotheses and reverified fixes. Provide the full run ID, implementer and a project commit or `path: src/a.ts:42 @ <sha>`. Mail or output alone cannot qualify. Skip decisions already covered by automatic promotion.
  - The batch must have a consistent Solo state and wake history including failed attempts. Both reviewer identity and runtime must differ from the source. Mixed runtimes, missing history, `call -p` or an unavailable reviewer leave the batch pending. Verification, review and ledger data provide context. Delivery and model diversity cannot guarantee correctness.
  - The reviewer checks excerpts, scope, duplicates and conflicts. Reject false positives and one-off environment failures. Leave uncertain causes pending. The host validates replies and saves decisions and new records under the exclusive lock with rollback on failure. Pending items stay `proposed`. Reports in `proposals/.reviews/` include sources, evidence, reasons, accepted record IDs, CLI runtime, selected model or CLI default and available usage. Normal lead, tidy and from-pr writes remain independent of this option.
- `proposals from-pr <PR#>`: wake the lead once for review comments on that pull request whose line a later commit of the same pull request actually changed. The repository is the project's git `origin`, which must be a GitHub repository. The lead writes `records/lessons/` or `records/decisions/` directly (one file `pr-<PR#>-<comment id>.md` per kept comment) and a report `proposals/.reviews/<timestamp>.md`; it does not write a proposal. A comment already recorded, skipped, or archived is not shown again. The wake is undone when a new record does not copy the comment under `## Evidence` and name the covering commit, when any other file under the records or proposals changes, or when a records kind goes over 12 KB because of a record this wake added. It needs the project to itself, the same way `proposals review` does. `--dry-run` only lists the comments that would be shown and does not take the lock.

`tidy` archives a decided proposal to `proposals/.archive/<timestamp>/` once its `decided` date is more than 30 days old; `tidy --undo` brings it back.

## review

For a read-only PR request, the Skill pins the full base and head using `gh pr view`. Core checks both refs again at completion. The original Host Authority and every follow-up must authorize only reads. All wakes must be read-only with a clean workspace and unchanged HEAD. Missing evidence or an interrupted wake with unknown effects keeps implementation checks in force.

For these reports, `status --json` exposes `delivery.report.complete`, `changes` and `tests` separately. A completed report can reject the PR. A version change invalidates the verdict. The implementation tests are skipped. For a completed read-only report, `review gate --json` returns `required: false`, `reason: "not-required"` and `ok: false` with exit 0. Only an actual passing review entry authorizes an implementation delivery.

**Usage:** `review submit <run> --reviewer <agent> [-p name]` · `review gate <run> [-p name] [--json]`

An independent, read-only review of what a run with a committed result branch committed, and a gate that checks the delivery has that review. It is for a project where one agent did the work (`run --agent`). [How it works](how-it-works.md#independent-review-gate) has the flow, the ledger and the limits. Nothing here changes the run: it stays `partial`, and `state.json` and `state.reviews` are not written.

- `review submit <run> --reviewer <agent>`: one review of the run's committed head. `--reviewer` is required and names an agent of the global library (the same ones `call` reaches) or of the project; it does not have to be a project member. If `project.yaml` lists the reviewer under `reviewers:` or `agents:` (the `reviewers:` entry is used instead of the `agents:` one when both exist), it runs with the project's settings for it (runtime, model, effort, `AGENT.md`, fallback, `allow_web`, `allow_mcp`, `sandbox`), as in a run there; otherwise with the global ones. A global-library agent keeps its global memory; one that exists only in the project uses its project memory. The review is read-only either way. Put a setting or a new agent that is only for reviews under `reviewers:`: an entry under `agents:` is a team member, so in a one-agent project it turns the default run into a team run and drops the pending-review state of `verify.cross_runtime: true`. The run must have a committed result branch whose tip is its recorded head (whether it is finished is not checked). The review runs in a throw-away checkout of that head with a read-only policy. Exit `0` when a verdict was recorded, whether `pass` or `changes_requested` or `fail`; the gate decides, not the verdict alone. Exit `1` when the submit was refused, voided or failed (nothing is recorded); it prints `<reason>: <detail>` and a `Next:` line.
- `review gate <run>`: recomputes every fact now and checks the run's current head has a passing review that still holds. It reads only: no lock, nothing is written. Exit `0` when it passes (`ok: ...`); exit `1` when rejected, with one line `reject <reason>: <detail>` on stdout and a `Next:` hint on stderr. `--json` prints `{ ok, reason?, detail?, entry?, acceptance? }`. For a passing Solo delivery, `acceptance` lists each reviewer check as `{ id, result, ref }`. Match `task:L3` to line 3 of the task and `followup-1:L2` to line 2 of the first follow-up. A reference points to a file and line at `entry.head` or to a command (`verify:1` is the first command in the verification record identified by `entry.evidence.verify_index`). The gate validates coverage and reference existence. Reviewers judge relevance. Rejections and Team runs omit this field.

#### Solo review evidence

Configure at least one `verify.commands` check and a separate reviewer before requesting a Solo review. Verification records command names, individual and ordered configuration hashes, exits and log paths in `state.json`. The harness hashes the original task, ordered follow-ups and repository guidance at the verified tree and binds that record to the resulting commit. A changed command, input, head or tree requires fresh verification. For runs that predate this evidence, resume with a follow-up that ends `completed` to verify again. Missing runtime history requires a new run.

The reviewer copies the fields from the prompt's `Review target JSON` into one `REVIEW_EVIDENCE:` JSON line before the final `REVIEW_VERDICT:` line. Those fields are `review_id`, `head`, `tree`, `input_digest`, `verify_index`, `verify_digest` and `required`. Add two arrays.

- `checks` contains objects such as `{"id":"task","result":"pass","ref":"src/app.ts:12"}`. Each task and follow-up has a whole-part check. Markdown checkboxes, explicit AC labels and nonempty lines under Acceptance, AC or 驗收 headings also get line IDs such as `followup-1:L4`. A pass must cover each required ID once, all passing.
- `findings` contains one reference per `FINDING:` line in order, for example `["src/app.ts:12","verify:1"]`. Use `[]` for no findings. A failure needs a finding or a failed check. A request for changes needs a blocking in-scope finding.

References resolve to a 1-based line of a text blob up to 16 MiB in the reviewed Git tree, or to a 1-based command result in this verification. Resolution checks existence and version. The reviewer judges relevance. The v2 ledger joins the run, attempt, review ID, read-only check, runtimes and verify record to the hashed reply in `reviews/<review_id>.md`. Starting another reviewer call updates `review-attempt` and supersedes the previous pass even if the new reply is rejected. The delivery gate rechecks these facts. A skipped or exhausted pipeline needs human attention. See `eval tasks` for the original outcome, recorded review and current gate separately.

**Reasons.** Both commands print the same reason codes:

| Reason | Meaning |
|---|---|
| `no-run` | the run id does not exist |
| `not-git` | the project is not a git repository with a commit |
| `not-committed` | the run has no committed result branch |
| `head-moved` | the result branch tip is no longer the run's recorded head |
| `run-failed` / `run-blocked` | the run failed or is blocked. A previous passing review remains recorded but does not authorize delivery. The gate exits 1 and tidy skips the run’s decisions with the same reason |
| `no-entry` | the run has no review |
| `invalid-evidence` | missing, invalid, stale or superseded Solo evidence |
| `ledger-corrupt` | a line of the review ledger does not parse (it is never skipped) |
| `replayed` | a `review_id` appears twice in the ledger |
| `wrong-version` | the run was reviewed only at another head, or another base |
| `stale-input` | the task, follow-ups or repo guidance changed after the review |
| `verify-missing` | the run requires verification and has no passing verify bound to a tree. Verify runs only when the run reports `completed`: a run that reported `partial` has none, so resume it with a follow-up that ends `completed` |
| `verify-stale` | files changed during or after verify: the tree of the head is not what verify ran on |
| `runtime-missing` | two meanings, told apart by the detail: the review has no reviewer runtime, or the implementer's runtime is unknown (needed when `verify.cross_runtime` is on) |
| `runtime-policy` | a cross-runtime review is required (`verify.cross_runtime: true` or `verify.require_solo_review: true`) and the reviewer is configured on, or answered on, one of the runtimes the run ran on (`impl_runtime`: every runtime of the run's successful, non-read-only wakes, of any agent). `submit` refuses a configured one before the call and records nothing when a fallback answers on one. `submit` also prints it when the run recorded no such wake; the gate prints `runtime-missing` for that case |
| `verdict-changes_requested` / `verdict-fail` | the latest review of this head is not a pass |
| `retry-limit` | Solo counts recorded reviews per delivery, including manual submissions (up to two). Legacy Solo runs share one budget. Team runs count requests for changes across the run. |
| `requirements-too-large` / `requirements-not-text` / `requirements-unreadable` | the review input could not be built (requirements over 256 KiB, not valid text, not readable); they replace `stale-input` only when the digest is missing for that reason |

`submit` can also stop with `reviewer-unknown` (neither in the global library nor listed in the project's `project.yaml` under `reviewers:` or `agents:`), `reviewer-is-implementer` (the reviewer is the run's lead or an agent that woke in the run), `call-failed`, `no-verdict` (no `REVIEW_VERDICT:` line in the reply) or `voided` (the checkout or a ref changed during the review, see [how it works](how-it-works.md#independent-review-gate)). Each prints a `Next:` hint; `cancelled` exits `130`.

## export

**Usage:** `export <run> [-p name]`

Prints the stage records of one run as JSON Lines on stdout, for evaluation and for moving them out of the run folder: the `stage-*`, `review*`, `fix-*`, `pipeline-*`, `verify-*` and `done` events of `log.jsonl` (and `log.1.jsonl` first, if it exists), one `{"event":"context-manifest","stage_dir":…}` line per `stages/*/context-manifest.json`, and one `{"event":"review-ledger",…}` line per entry of the project's review ledger for that run. Lines that cannot be parsed are skipped. Nothing is written.

## eval

**Usage:** `eval trend [-p name] [--playbook type] [--window n] [--json]` · `eval changes [-p name] [--playbook type] [--window n] [--json]` · `eval wakes [-p name] [--playbook type] [--window n] [--run id] [--json]` · `eval context [-p name] [--playbook type] [--window n] [--run id] [--json]` · `eval tasks [-p name] [--window n] [--run id] [--json]` · `eval selection --cases file [-p name] [--json]`

Reads the runs of a project and compares them. Every eval subcommand only reads: they never write to `runs/`.

- `eval trend`: puts the runs in start-time order and cuts them into windows of `--window` runs (default 10). Each window shows its first and last run, the number of runs, the clean-completion rate, the median rounds and the median output tokens, and how many runs had their round limit overridden with `--max-rounds` (`maxRoundsOverridden` in `--json`; absent when none).
- `eval changes`: finds every point where the config snapshot of a run differs from the one before it (an `AGENT.md` changed, `COMMON.md` changed, active records were added or removed, or the agent-lyceum version changed) and shows the same numbers for the runs before and after it. Each side takes up to `--window` runs of the same playbook nearest the change, and is bounded by the neighbouring change points. A side never reaches back past a run that has no snapshot.
- `eval wakes`: aggregates per-wake attempt rows from each finished run's `wake-metrics.jsonl` and reports coverage against `state.wakes`. See below.
- `eval context`: audits duplicated context in the configured prompt files. See below.
- `eval tasks`: cost, reliability and verification/review status per task. See below.
- `--playbook type`: only runs of that playbook. Solo runs use the saved plan. Teams use the first nonempty playbook in lead mail. Missing values are `unknown`. If no run is left, the output is `無資料` and the exit code is `0`; `context` is the exception: it still prints the static view, and its injection counts show `n/a`.
- `--window n`: a positive integer, otherwise the exit code is `1`. For `trend`/`changes` this is the window size (default 10). For `wakes` and `context` it means only the *n* most recent selected runs (default: all selected runs).
- `--run id` (`wakes`, `context`, `solo`, `tasks`): exactly that finished run. Unknown or still in-flight ids exit `1` with a clear message.
- `--json`: prints `{ "windows": [...], "skipped": n }` or `{ "changes": [...], "skipped": n }`, or the wakes / context report object (`eval context --json` prints the context audit report).

**Metrics (trend/changes).** *Clean completion* is `outcome: completed` and `end_reason: done`. Rounds and output tokens come from `state.json`. A window with fewer than 5 runs shows `樣本不足` and no rate or median; `eval changes` does not compare a side with fewer than 5 runs. Runs whose `state.json` cannot be read are skipped and counted in the output. Runs without a valid `eval-snapshot.json` are counted too (`N 個 run 沒有快照（snapshot missing）`); with fewer than 2 snapshotted runs `eval changes` says `快照不足，無法判斷設定變動` instead of reporting no change. `--json` carries `skipped` and `snapshotMissing`.

**Limits (trend/changes).** The numbers are correlations, not causes (相關，非因果): tasks differ in difficulty and the playbook is only a rough control. Only runs started after this feature carry `eval-snapshot.json`; older runs still appear in `eval trend` but cannot be tied to a config change.

### eval solo

`eval solo [-p name] [--playbook type] [--window n] [--run id] [--json]`

Reads existing records and selects the latest n matching solo runs. Each playbook group shows declared agreement, confidence, differences from baseline, completion rates, rounds, send-backs and tokens. Configuration comparisons use plan-origin choices only. The report includes review quality, stage usage and time, plus context counts, bytes and drops by kind. Review costs cover recorded calls only and are marked `partial`. Missing values show as `n/a`. The report separates `unclassified` and marks groups smaller than five with `樣本不足`. Comparisons show correlation only.

Solo counts implementation tasks only. It excludes tidy and review-only runs before applying the window and counts each v2 review ID once per task. `nextPassRate` describes second verdicts after an initial return, without checking delivery eligibility. `manifestCoverage` compares readable, matching context manifests with distinct wake rounds, including pending active rounds left by a stopped run. A recorded wake takes precedence over an active entry for the same round. Live runs remain excluded. Gaps list the run, round and reason. Legacy runs may have no manifests. A missing first round excludes the run from the plan comparison.

### eval selection

`eval selection --cases file [-p name] [--json]`

Checks labelled cases against the [per-call records](#solo-pipeline): did each call get the sources it should, and none it should not? It makes no model call. A case names a recorded call and labels its sources:

```json
{
  "schema_version": 1,
  "matrix": [
    { "workdir": "shop", "task_type": "bugfix", "phase": "start", "min": 50 },
    { "workdir": "blog", "task_type": "feature", "phase": "during", "min": 50 }
  ],
  "cases": [{
    "id": "shop-refund-1", "set": "holdout", "workdir": "shop", "task_type": "bugfix", "phase": "start",
    "evidence": "labelled by hand before the run was read",
    "run": "20261225T010203004Z", "call": "<call from context-calls.jsonl>",
    "expect": [{ "id": "common:COMMON.md", "version": "<sha256>", "must": true }],
    "forbid": [{ "id": "domain:billing:refunds", "why": "irrelevant" }]
  }]
}
```

- `expect` also takes the `scope` a memory or skill must come from, and `"via": "lookup"` for one the agent has to read by itself during the call.
- `why` is `irrelevant`, `scope` or `unauthorized`. `observed` replaces `run` and `call` when the record is not at hand; a `holdout` case must name a recorded call.
- A case is an error when a source is missed, wrongly loaded, or has another version or scope. A cut source counts as missed. A forbidden source that was selected is an error even if the budget then dropped it.
- A case is `unknown`, never correct, when it names no `must` source, its record is missing or incomplete, delivery, a version or a scope is not confirmed, or a selected or looked-up memory, skill or persona has no label.
- Labels only add requirements. Whatever the call's own record lists as failed blocks, also when the case labels that source `forbid`, `lookup`, or not at all.
- What cannot be seen also makes it `unknown`: every Claude and Cursor call, and every Codex call that used a tool, as the model requests after it are not reported. A `"via": "lookup"` source can therefore be wrong or unknown today, never correct. A repo with `AGENTS.md` or `CLAUDE.md` is `unknown` too. In practice few real calls can be judged correct.
- `matrix` is what the `holdout` cases must cover. Fix it before the evaluation: at least 2 workdirs, 2 task types and both phases, each cell with its own `min`. Only cases that are not `unknown` count toward a cell, and a `holdout` case outside the matrix is refused. The report gives the `sha256` of the matrix, so that you can compare it with the one you fixed; it cannot prove when that was.
- The 95% upper bound is given twice: for confirmed errors only, and with every unknown counted as an error.
- Each error type is reported with its own denominator, errors also by stage (`selection`, `delivery`, `lookup`), and cases by set, workdir, task type and phase. `with_unknown` counts every case with something unconfirmed, those with an error included.

| Status | Meaning |
|---|---|
| `blocked` | an unauthorized load, or a must-read that did not arrive whole and in the right version, in any case |
| `insufficient` | fewer than 100 `holdout` cases, no `matrix`, or a part of it not covered |
| `above-target` | more than 1% of the `holdout` cases are errors |
| `undecided` | errors and `unknown` cases together exceed 1% |
| `within-target` | errors and `unknown` cases together are at most 1% |

The exit code is `0` only for `within-target`. The report also gives the one-sided 95% upper bound of the error rate; 100 cases without an error still allow 3%.

### eval tasks

`eval tasks [-p name] [--window n] [--run id] [--json]` shows cost and delivery quality per task from what finished runs already recorded. It makes no model call and writes nothing.

```sh
node "$LYCEUM_CLI" eval tasks --window 10        # the 10 most recent tasks
node "$LYCEUM_CLI" eval tasks --run <id> --json  # one run, as JSON
```

One run is one task (a follow-up reopens the same run). `--window n` keeps the *n* most recent tasks, and the review and tidy runs started since the first of them.

- **Not counted as tasks.** A review run (its task named a `review_base`/`review_head` and every wake was read-only; interrupted wakes are ignored) is listed separately as `unlinked`: nothing records which implementation run it reviewed, so its cost is not added to any task. `tidy` runs are only counted. Reviews sent with `review submit` are not runs: see below.
- **Per task.** Run id and name, `solo` (`run --agent` or a Solo default) or `team`, the runtimes/models recorded, outcome, end reason (`interrupted` when the run never ended), start-to-end elapsed time (after a reopen it includes the wait between follow-ups), attempts (including a wake a killed run never recorded), failed attempts, retries (the same model again within one wake), fallbacks (a switch to a backup), interrupted wakes, reopens, verify failures, `changes_requested` verdicts, times sent back (rejected `done` reports in `log.jsonl` plus `changes_requested`; `n/a` without a log) and `done_rejections` of the current segment. A run given a `--max-rounds` also shows its rounds and limit, the project's value and each override with its reason; in `--json` every task has `roundLimit` (`source`: `project` or `run`).
- **Tokens.** Input, output, cache read and cache write, per runtime and never added across runtimes. Input exists only in `wake-metrics.jsonl`; codex cache counts too. `(n/m)` means only *n* of *m* attempts reported the value, and `n/a` means none did. No money is estimated.
- **Verification and review.** `verification` is the last verify result since the last reopen. `review` is the latest verdict per reviewer since then (the worst one wins). A verdict counts only when the records show the reviewer ran on a runtime none of the implementers ran on; when the run pinned a `review_head`, only for that commit; and a `pass` only on a run that completed. Anything else is `unknown`. It is `pending` when the review gate left the run partial, even if some `pass` was recorded. Anything the run did not record is `unknown`; `eval tasks` never reports `not_required`.
- **Independent reviews (`review submit`).** `review-ledger.jsonl` entries are joined to their implementation run by run id, once per `review_id`. The newest entry for the delivered head since the last reopen decides `review`, ahead of the run's own records, only when its `input_digest` matches the requirements as they are now (task, follow-ups, repo instruction files), and the ledger and recorded wakes confirm a separate runtime or a distinct read-only Solo reviewer (a writing wake with no recorded runtime leaves it unconfirmed). The run's outcome does not matter and is never rewritten: a run left `partial` waiting for this review shows `outcome=partial review=pass`. A pinned `review_head` must match. `gate` is a third, separate value: what `review gate` (the same code) answers now, `passed`, `rejected` with its reason code, `unknown`, or `n/a` when the ledger has no review of the run. Being a current check, it rejects a delivery whose result branch has since been deleted or moved (`head-moved`). Every `changes_requested` adds to `changesRequested` and `sentBack`. Their usage is listed as `review tokens (partial)`, by reviewer runtime, apart from the task's tokens; the highest-output ranking adds both. Refused, failed and fallback attempts are not in the ledger. A ledger line that does not parse, or a ledger that cannot be read, makes every `review` `unknown` (`ledgerCorrupt=1`, or `ledgerError` with the error code).
- **Summary.** Counts per outcome and status, pass counts over the tasks with a final result (with how many of all tasks that is), tokens per runtime for tasks and for review runs, up to three run ids with the highest output tokens per runtime (with how many attempts reported them) and the most often sent back, every failed, blocked, cancelled or interrupted run (including one that was resumed and finished), and what the metrics reader set aside. Metrics rows whose round the run never recorded are not counted.

`retries` needs metrics rows, so older runs show `n/a`. A review pass is not correctness, and differences between tasks are not causes.

**Sample report.** Made-up runs: two tasks and one independent review run. The report's section labels are in Chinese in every locale (`可判定` = results that could be determined, `待查` = worth a look, `無` = none).

```text
tasks 2  review runs 1  tidy runs 0  期間 2026-01-05T09:00:00.000Z .. 2026-01-07T09:00:00.000Z

20260105T090000000Z-example-a  add-export
  solo  claude-code/model-a  outcome=completed  end=done  elapsed=720s
  attempts=1  failed=0  retries=0 (1/1)  fallbacks=0  interrupted=0  reopens=0
  verification=pass  review=unknown  gate=n/a  verifyFailures=0  changesRequested=0  sentBack=0  doneRejections=0
  tokens[claude-code]  input=120  output=4200  cacheRead=90000  cacheWrite=8000  attempts=1

20260106T090000000Z-example-b  fix-login
  team  claude-code/model-a, codex/model-b  outcome=partial  end=done  elapsed=2400s（含 follow-up 間閒置）
  attempts=3  failed=1  retries=1 (3/3)  fallbacks=0  interrupted=0  reopens=1
  verification=fail  review=changes_requested  gate=n/a  verifyFailures=1  changesRequested=1  sentBack=2  doneRejections=0
  tokens[claude-code]  input=280  output=9400  cacheRead=n/a  cacheWrite=n/a  attempts=2
  tokens[codex]  input=15000  output=1500  cacheRead=n/a  cacheWrite=n/a  attempts=1

Review runs（unlinked：沒有紀錄可對應到實作任務，不計入任務分母）
20260107T090000000Z-example-c  review-login
  solo  codex/model-b  outcome=completed  end=done  elapsed=240s
  attempts=1  failed=0  retries=n/a  fallbacks=0  interrupted=0  reopens=0
  verification=unknown  review=unknown  gate=n/a  verifyFailures=0  changesRequested=0  sentBack=0  doneRejections=0
  tokens[codex]  input=n/a  output=900  cacheRead=n/a  cacheWrite=n/a  attempts=1

outcome  completed=1  partial=1  blocked=0  failed=0  waiting=0  cancelled=0  unknown=0
verification  pass=1  fail=1  unknown=0  通過 1/2 (50%)，可判定 2/2
review  pass=0  changes_requested=1  fail=0  pending=0  unknown=1  通過 0/1 (0%)，可判定 1/2
delivery gate  passed=0  rejected=0  unknown=0  n/a=2
tokens[claude-code]  input=400  output=13600  cacheRead=90000 (1/3)  cacheWrite=8000 (1/3)  attempts=3
tokens[codex]  input=15000  output=1500  cacheRead=n/a  cacheWrite=n/a  attempts=1
review runs tokens[codex]  input=n/a  output=900  cacheRead=n/a  cacheWrite=n/a  attempts=1
待查  output 最高[claude-code]: 20260106T090000000Z-example-b 9400 (2/2), 20260105T090000000Z-example-a 4200 (1/1)
待查  output 最高[codex]: 20260106T090000000Z-example-b 1500 (1/1)
待查  退回最多: 20260106T090000000Z-example-b
待查  失敗／中斷: 無
metrics diagnostics  orphanRows=0  duplicateRows=0  badLines=0  truncatedReads=0  unreadableFiles=0  ledgerCorrupt=0
Tokens are what each runtime reported, listed per runtime and never converted to money. (n/m) means only n of m attempts reported the value. Review tokens cover only the reviews recorded in the ledger. Review pass is not correctness, and differences between tasks are not causes.
```

#### Delivery, independent checks and learning

Conflicting rows for one review ID and reviewer identities that contradict recorded writer runtimes invalidate first-pass and correction evidence. Failed review calls without a ledger row retain their observed duration and status. Missing usage stays unknown. Pairing requires runtime and model on every wake. Damaged logs leave recovery unknown. Pending proposals are listed separately from accepted evidence. A malformed context manifest cannot establish absence of Memory or Skill.

`eval tasks -p demo --observations cases.json --json` optionally joins offline annotations. It never invokes a model. Without the file, only recorded observations are available. Use non-sensitive identifiers. The example is fictional.

- `stages` links classification, each wake and each ledger review to its attempt, head, duration and per-runtime usage when recorded. The review duration sums recorded invocations only. Review cost remains partial. `delivery` includes stale gate signals, pipeline outcome, human review requirement, recovery links and decision/error IDs. A need for human review does not establish that a human intervened.
- `summary.delivery` counts completed first reviews with an ordered independent v2 history. Every initial return stays in the correction denominator, even with no second review. Success requires a later pass on a different delivered head and a current matching gate pass. Rework counts review-fix reopens. For older Solo runs without recovery metadata, a successful fix stage can identify one unmarked reopen only if its logged ordinal (when present) agrees with state and all wakes in that segment fall between the logged reopen and stage end. Multiple wakes count as one rework round. Deliverability uses decided gates. Required AC counts only validated current evidence, including the whole-task check. Unchecked criteria and tasks lacking evidence are listed separately. Fresh recovery counts tasks with an explicit resume (excluding follow-up reopen) and a first new implementation input without a native session. Success requires a current gate pass. Missing logs or recovery inputs cannot establish a fresh session.
- Supply at most one label per run. Match exactly one baseline and candidate with the same case, start commit, runtime/model and budget. Case and budget are attested by the annotator. The recorded base and single observed runtime/model must agree. Deltas are candidate minus baseline, with incomplete token fields left null. Compare gate decisions against independent pass/fail truth. Missing truth is unknown. Fewer than five pairs is insufficient.
- `totals` on each task is its whole cost. `tokens` adds the four fields of every classify, implement, fix and review call. One unknown field makes it `null`, and `missing` names the stages, also when no recovery journal shows whether a review call was lost. A classification counts as free only when its plan records a local decision (`no-common-agent`, `missing-guideline`, `unsupported-runtime`). A missing or damaged plan with a logged classification or an incomplete log is unknown. The sum crosses runtimes that may count differently (whether codex input already includes cache writes is unverified), so use it only between runs of the same runtimes and read it next to the per-runtime fields. `wallMs` runs from the first start to the end of the independent review, which `elapsedMs` leaves out. `stoppedMs` is the time a stopped run waited to be resumed, by a person or a quota reset, and `activeMs` is the rest. Both are `null` after a killed process, an interrupted review or a review sent by hand, because the log does not show when work stopped. A run whose last stage never ended has no `wallMs` either. `logicalWakes` counts dispatches and is `null` when a mail record is missing or damaged or the number of attempt records differs from the recorded wakes, `attempts` real calls. `version` is the agent-lyceum version the run started with.
- Each pair has `performance`: both versions, tokens, wall, active and stopped time, logical wake-ups and attempts, plus three ratios (candidate divided by baseline, so lower is better). `timeRatio` compares `wallMs`, waits included. `activeRatio` compares `activeMs`. `tokenRatio` also needs the same set of runtimes on both sides (`sameRuntimes`). A ratio needs a `comparable` pair and known values. Comparable means independent truth `pass` and a passing gate on both sides (`equalQuality`), the same `conditions` attested on both labels, and a recorded version on both runs. `excluded` lists what is missing (`quality`, `conditions`, `version`).
- `comparison.performance` gives the median and p90 of each ratio over the equal-quality pairs. Each ratio is marked insufficient by its own count of known values, below five. `comparison.arms` gives tokens, wall and active time for every run whose recorded start and model match its label, including failed ones and those without a partner, so one arm can be frozen as the product baseline before a candidate exists. The label `conditions` (`cold` or `warm`) is attested by the annotator. It is optional, but without it a pair gets no ratio, and runs with different values are not paired.
- `learning` links reviewed proposals, verified tidy revisions and post-update manifest matches until undo. Only exact prompt matches prove exposure. Truncated or ambiguous versions stay unknown. A behavior evidence ID is a separate manual attribution. Annotate each task with the same trigger once per update (verified tidy history SHA-256). Use null for an indeterminate recurrence. The denominator includes all judged matching tasks, including those without exposure. Before/after pairs require the baseline to end before that update. No annotation implies no measured recurrence.

```json
{
  "v": 1,
  "cases": [
    { "run": "before", "case": "retry", "start": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "model": "codex/model", "budget": "2-rounds", "conditions": "cold", "arm": "baseline", "truth": "fail", "source": "test", "evidence": "test-1" },
    { "run": "after", "case": "retry", "start": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "model": "codex/model", "budget": "2-rounds", "conditions": "cold", "arm": "candidate", "truth": "pass", "source": "human", "evidence": "audit-2" }
  ],
  "learning": [
    { "run": "after", "update": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "trigger": "timeout", "repeated": false, "evidence": "test-2", "behaviorEvidence": "trace-1" }
  ]
}
```

### eval context

Audits where the same text is written more than once in what makes up an agent's prompt. It is read-only and deterministic: exact text matching only, no LLM or semantic matching. Output (text and `--json`) never contains file contents or absolute paths, only sizes, labels and counts. Files are opened without following a symlink. The persona, `COMMON.md` and each `MEMORY.md` are read up to the byte limit the prompt uses for them; one that exists but cannot be read as a regular file (for example a symlink), and a memory directory that is a symlink or not a directory, are counted under `skipped files`. A missing file or memory directory is normal and not counted. Records are read with the same loader the prompt uses: a record that cannot be read is left out and is not counted under `skipped files`.

It has two views, which are not the same thing:

- **Same-prompt duplicates (per agent).** Paragraphs, bullets or headings (normalised: case and punctuation ignored, at least 60 characters) that appear in more than one part of what one wake's prompt holds. Those parts are the main ones: the persona (up to 64 KiB); `COMMON.md` cut at 8 KiB; the effective-active records the prompt shows whole within its 12 KiB budget per kind (labels `records/<kind>/<id>`); and the `MEMORY.md` index of each memory directory, cut at 4 KiB: the shared global and project memory, then the agent's own global, project and task memory, each directory once (labels such as `memory:global/MEMORY.md` or `memory:shared-project/MEMORY.md`). Not audited: the run's handoff notes (`_shared`) and per-run task memory, which only exist inside a run, so the CLI does not see them. Other files in a memory directory are read on demand, not sent with every prompt, so they are not audited and never change the verdict. Text found here is sent to the model more than once in one prompt, so it is real prompt cost. Reported per agent as duplicated bytes against the bytes of those parts, with the largest groups.
- **Cross-file persona duplicates.** The same paragraph in the personas of different agents. Each prompt only contains its own persona, so this is a maintenance cost (the text must be edited in several places), not repeated prompt text.

It also counts how often each context item was injected, from `includedContext` in the selected runs' `wake-metrics.jsonl` rows. Rows without the field (older runs) and torn or invalid lines are ignored; with no row left the counts are `n/a`. Labels omit paths. Each required index uses `memory:<scope>#<hash>` with its scope recorded at injection time. Missing or invalid scope yields `memory:unknown#<hash>`. The hash distinguishes recorded IDs within a scope. Other paths appear as `<source>:#<hash>`. Memory indexes are required items, in every wake of their agent, so they are listed apart under `Required memory indexes`; the top-10 list shows only optional items (mail, retrieved memory, environment facts). `--json` carries them as `injections` and `requiredInjections` (each a list of `{ label, count }`) and `wakesWithItems`, all `null` when no row has the field.

**Verdict.** `significant` is true (text: `significant duplication`) when at least one agent's same-prompt duplicate bytes reach `DUP_SIGNIFICANT_BYTES` = 1024. Cross-file duplicates never change the verdict. Missing values print `n/a`.

**What `eval wakes` gives, and what it does not.** `eval context` reports no bytes per source. `eval wakes` gives, over all selected wakes: per-source byte totals and averages (`bytesBySource`), `contextBytes` and `contextBytesBeforeSelection` (each a total and an average), and the number of wakes per reason (`reasonCounts`). Per-source bytes grouped by wake reason, a per-source share, and a selector-savings figure are not provided yet by either command.

**Before/after comparison.** To check whether a config change helped: run `eval context --json`, change the config, run the same fixed task, then run both commands again and compare. From `eval context --json`: `agents[].samePromptDuplicateBytes` and `significant`. From `eval wakes --window n --json`: `runsSelected`, `totalWakes`, `contextBytes.total` / `contextBytes.average` / `contextBytes.n`, `contextBytesBeforeSelection.total`, `bytesBySource.<source>.total`, and `tokens.inputTokens`, `tokens.outputTokens`, `tokens.cacheReadTokens`, `tokens.cacheWriteTokens` (each with `total`, `average`, `n`, `attempts`, `complete`). `null` (`n/a`) is not 0, and a token total is complete only when `complete` is true.

### eval wakes

Aggregates rows written after each completed wake attempt (issue #209 Phase 1). In-flight runs are excluded, same as trend/changes.

**Row file.** `<run>/wake-metrics.jsonl` — one JSON object per line, appended after the WakeRecord is saved. No fsync; a crash between state save and append leaves a coverage gap. A run that started on a build without per-attempt wake metrics (before 2026-12-09) and was resumed on a newer one has rows only for the wakes after the resume, so its coverage is partial by design, not a recording failure: compare the first covered round with the date of the first resume. On resume, a torn last line is separated with an LF before the next append so both sides stay readable.

**Timing boundaries (monotonic `performance.now()`; no ordering guarantee between the three; none is end-to-end latency).** `durationMs`: entry into the attempt body → after the completed WakeRecord is saved (excludes shared base prompt construction, cooldown, output routing). `runtimeMs`: only the invoker callback (excludes sandbox preflight; includes adapter work inside the invoker); absent if the invoker was never called. `contextBuildMs`: redo/retry assembly for that attempt, plus (first actual attempt only) the one-time base system/user build. `WakeRecord.duration_ms` is a different, wall-clock number and is unchanged.

**`contextBytes`.** UTF-8 bytes of the system + user prompts handed to the invoker *before* adapter rewrites (not provider input tokens). Ship sections added inside adapters are not counted. Per-source totals (`protocol`, `persona`, `project`, `memory`, `mailbox`, `redo`) follow the attribution boundary above `PromptSource` in `src/prompt.ts`; join separators belong to the following segment.

**Optional-context budget (#211).** `dispatcher.max_optional_bytes` (non-negative integer or `null`; unset/`null` = legacy) caps only *optional* UTF-8 bytes in the user prompt, including each optional item’s section headers and join separators as charged by the caller (`framingBytes` / folded into `content` in `src/context-select.ts`). Required items are never dropped. When the budget is unset/`null`, prompt text and Phase-1 per-source byte totals stay byte-identical to pre-#211. Selection never deletes files; excluded optional items stay on disk, and existing prompt pointers (memory directory paths in the system prompt; queued-mail wrapper) remain.

**Memory retrieval (#212).** `dispatcher.memory_retrieval` (object; unset = off) opts in to deterministic keyword retrieval of memory *entry* files (not the required `MEMORY.md` indexes) into the user prompt as optional items. Fields: `enabled` (required boolean; `false` equals omitting the key), `top_k` (optional integer 1..50, default 5), `weights` (optional object; optional integer 0..100 fields `title` / `tag` / `path` / `content`, defaults 3 / 3 / 3 / 1; at least one resolved weight must be > 0). Off by default: when the key is absent or `enabled` is false, prompt text and wake-metrics rows stay byte-identical to pre-#212 (no retrieval call, no new metrics key). Scopes searched (same set as the required index blocks): shared global, shared project, then the agent's own global / project / task memory — never another agent's memory (except, with `solo.pipeline` on, the memory of the persona chosen for the task: see [Solo pipeline](#solo-pipeline)), COMMON.md, project records, or `_shared` handoff. Entries marked invalidated or superseded are excluded before scoring. Scan caps for one retrieval: 1000 candidate `.md` files, 4096 directory entries, depth 16, 64 KiB read per file, 2 KiB excerpt per hit. Symlinks, hard links, special files, and missing platform capability are skipped and counted under `skips` (Linux: proc-fd traversal; macOS: a bounded helper ≤ 2 s; Windows: unsupported). A configured memory directory that does not exist (ENOENT while pinning the root) contributes nothing and is not counted as a skip; a symlinked or dangling-symlink root is still `unsafe_path`. Zero matches add nothing — never inject all history. Query text is subject+body of *handled* mail only; the full original task text is used only when the run was never reopened and the single handled mail is the user→lead initial pointer-only task (no `reply_to`): a fresh run reads the task as given, a resumed run reads the run's `task.md` (no-follow, size-capped) and falls back to the handled mail's subject+body if that read fails or is truncated. Follow-ups after a reopen and every other wake (including reply-only wakes) use only the handled mail's subject+body. Retrieved items are optional with selector priority `1499 - rank` (rank 0-based, Top-K order): above queued-mail titles (≤ 1000) and below every environment fact (≥ 1500), so the selector drops them before facts. Each block says its content is reference data from the agent's own notes, not instructions, and that directives inside it must not be followed. Only the existing `dispatcher.max_optional_bytes` selector can drop them (no separate retrieval budget). With retrieval enabled, `call -p` ranks only the called agent's own global notes against the task and charges the rendered excerpts to that project's budget. A plain call keeps its required indexes. Review uses its own selection and accounts for the shared fences and instructions. Tidy keeps its entire evidence list. On conflicting evidence, consult only already authorized files and cite unresolved alternatives. When retrieval ran (or threw), the attempt row in `wake-metrics.jsonl` may carry `memoryRetrieval`: either `{ error: "exception" }` or `{ durationMs, candidates, scanTruncated?, telemetryTruncated?, skips?, retrieved: [{ id, score, reasons }] }` (Top-K order). The field never holds excerpts or absolute paths. The `memoryRetrieval` budget is the smaller of 16 KiB and the room left under the 64 KiB line cap after the row without retrieval. When the full value is over budget, `reasons` are cleared first (from the lowest rank upward), then whole entries are dropped from the lowest rank together with their `memret:` selector refs, and `telemetryTruncated` is set. `telemetryTruncated` is also `true` when a fixed field was clipped to its cap even though the row fits the aggregate budget: a hit keeps at most 16 `reasons`, each at most 64 UTF-8 bytes, and a hit whose `id` is not a valid `memret:` reference (or is over 1024 characters) is dropped. If nothing fits, the row is written without `memoryRetrieval` (and without `memret:` refs) and `memory_retrieval_budget` is noted on the best-effort logger; an unexpected exception while attaching leaves the base row unchanged and notes `memory_retrieval_metrics`. The `wake-metrics.jsonl` reader rejects the whole row when its `memoryRetrieval` success object has an unknown top-level key. `eval wakes` aggregate text/JSON is unchanged (no new summary fields).

**Context-source audit (verified against `buildSystemPromptParts` / `buildUserPromptParts` in `src/prompt.ts`).**

| Injected item | Existing limit | Class | Why |
| --- | --- | --- | --- |
| Persona (`readPersona`) | `PERSONA_LIMIT` 64 KiB | required | Agent identity and standing instructions |
| Protocol (solo/team rules, playbooks, wake economy, parallel/tier, write-scope, …) | none (fixed text) | required | Active operating constraints |
| COMMON.md (`<shared_context>`) | `COMMON_LIMIT` 8 KiB | required | Shared team context / constraints |
| Project decisions / lessons (`buildRecordsView`) | `RECORDS_BUDGET` / `CONTEXT_LIMIT` 12 KiB per kind | required | Active constraints (not optional by source type) |
| Pending proposals list (lead, non-solo) | `PENDING_SHOWN` 10 | required | Lead must decide; live work |
| `<user_task>` for teammates | `USER_TASK_LIMIT` 4 KiB | required | Acceptance baseline for the wake |
| Handoff notes | `HANDOFF_LIMIT` 8 KiB | required | Task continuity on reopen |
| Every `MEMORY.md` block (task / project / global / shared) | `MEMORY_INDEX_LIMIT` 4 KiB each | required | Standing lessons and feedback rules (active constraints); dirs also listed in the system Memory section |
| Handled `<messages>` bodies | `MAIL_BODY_LIMIT` / `MAIL_BATCH_LIMIT` / reply caps | required | Work for this wake |
| Queued-message title lines | none (titles only) | optional | Explicitly not handled this wake; wrapper kept when any queued mail exists (the only optional item in this minimum scope) |
| Redo / retry notices and drafts | redo module caps | required | Current-attempt recovery context |

**Additive metrics fields (#211; absent on older rows → `eval wakes` shows n/a).** `contextBytesBeforeSelection` (system+user UTF-8 before dropping optional items); `includedContext` / `excludedContext` (arrays of `{ id, source }` only — never raw text). `contextBytes` / `contextSources` remain the after-selection totals. Observability never feeds back into selection; metrics failures stay isolated.

**Additive metrics fields (#213 S3 Context Resolver; absent when `dispatcher.context_providers` is unset/`[]` or on older rows → `eval wakes` shows n/a).** `contextResolution` holds only: per provider that ran `{ provider, outcome: resolved|unavailable|ambiguous, durationMs? }` (monotonic `#209` clock; `durationMs` omitted on a clock failure) and `factBytes` (UTF-8 bytes of resolved facts included after `#211` selection, including caller `framingBytes`; `0` when nothing was included). Provider name/outcome/`durationMs` are written on the **first actual attempt of the wake only** (same rule as base `contextBuildMs`); later retry/fallback/redo rows keep `factBytes` with `providers: []`. Never records fact values, remote URLs, hostnames, or `owner/repo` path segments — only the provider name, outcome enum, optional duration, and byte count. Paths, stderr, and credentials are also omitted. **No cache fields** (S2 is not implemented — do not invent hit/miss counters). Measurement failures use the existing best-effort `metrics_error` path and never fail a wake.

**`reason` values and precedence.** `fallback` → `retry` → `redo` → `dispatcher_failure` → lead user/task `follow_up`|`init` → `mail:<type>` (or `mail:other` when `<type>` is not `[A-Za-z0-9_.-]{1,32}`) → `unknown`. Count `attempt == 0` literally (not proof of “no fallback”).

**Aggregates.** Total wake count (deduplicated rows = attempts) and distinct rounds with a row; reason breakdown; duration/contextBuild/runtime totals and averages; contextBytes total/average and per-source totals/averages; `contextBytesBeforeSelection` and `excludedContextItems` when present (else n/a); `#213` `contextResolution` when present: `wakesWithResolution` (count of **resolutions** — rows with a non-empty `providers` array — not every attempt row), per-provider outcome counts (also once per resolution), provider `durationMs` total/average/`n`, `factBytes` total/average/`n` over every row that carries the field (else text `contextResolution  n/a`); outcome counts (`success`, `failed`, `cancelled`). Every total/average is over rows that have the value and shows sample count `n`; zero samples print `n/a` in text and `null` plus `n: 0` in JSON — never a fabricated 0. `blocked` is never produced in Phase 1: shown as `n/a` with a “not classified” note. Token metrics are described under **Token usage** below. Internal tool-call and LLM-inference counts are `n/a` — no adapter reports them (do not estimate). Skip rows never enter these totals (see below).

**Token usage (#209).** Each attempt row carries `runtime` and, only when the runtime reported them, `inputTokens`, `outputTokens`, `cacheReadTokens` and `cacheWriteTokens`. This covers successful, failed, retry and fallback attempts, and timed-out or cancelled ones whose usage was printed before the process was killed. Each attempt's usage is normalized once, after the runtime returns; `state.json` (`output_tokens` in the run total and in each wake), `status` and the `wake-metrics.jsonl` token fields all come from that one per-attempt result. A field that is n/a is absent, never 0, and nothing is estimated from bytes. `status` prints `n/a` for such a wake, and run totals skip those attempts, so they are a lower bound.

| Field | Claude Code (`usage` of the result event; `iterations` and `modelUsage` are not added) | Codex (`turn.completed`; cumulative for the thread, see below) | Cursor |
| --- | --- | --- | --- |
| `inputTokens` | `input_tokens` (excludes cache) | `input_tokens` − `cached_input_tokens` | not collected |
| `outputTokens` | `output_tokens` | `output_tokens` | not collected |
| `cacheReadTokens` | `cache_read_input_tokens` | `cached_input_tokens` | not collected |
| `cacheWriteTokens` | `cache_creation_input_tokens` | `cache_write_input_tokens` | not collected |

Claude Code: the result event's top-level `usage` is that invocation's own total, also on resume. `iterations` may hold only part of it and is not added (measured with Claude Code 2.1.345). Claude Code values are never converted.

For Codex, the counts in `turn.completed` are cumulative for the thread on both fresh and resumed sessions (measured with codex-cli 0.177.4). A fresh attempt uses the reported counts. A resumed attempt subtracts the baseline saved in `state.json` (`usage_baselines`, keyed by session key and holding the thread id and cumulative counts). If an invocation prints several `turn.completed` events, the last one supplies the counts. Missing counts are n/a as described below. Only one event per invocation has been observed. A resumed attempt is n/a if its baseline is missing or stale, the reported thread id is missing or differs, or any count falls below the baseline. A baseline may be missing on the first resume from state written by an older version. A finished attempt can establish a new baseline when it reports a thread id and usable counts. An attempt with unreported usage is n/a. For a timeout, cancellation, or signal kill, reported usage can count once for a fresh attempt or as a delta for a resume with a trustworthy matching baseline. Attributable output tokens are recorded in both `state.json` and wake metrics. A stopped resume without a trustworthy baseline stays n/a even if it prints counts. A stopped attempt cannot install a new baseline. A stop, a crash that interrupts accounting, or unreported usage leaves any existing baseline stale. If an older version adds wakes without advancing the accounting counter (`usage_wakes`), all baselines become stale on resume. An outstanding attempt also marks every session key for its agent stale on resume, including fallback keys. An older version that adds no wake and leaves no outstanding attempt does not invalidate baselines. Totals already recorded by older versions are kept as recorded.

For Codex, `input_tokens` includes `cached_input_tokens` (measured with codex-cli 0.177.4; not checked against Codex's source). `cache_write_input_tokens` is recorded as reported; whether `input_tokens` includes it is unverified, so it is not subtracted and Codex `inputTokens` may include cache writes. `reasoning_output_tokens` is not added to `outputTokens`. A usage object whose numbers are all zero is what Codex prints when it received no token usage, so that attempt is n/a. If any number is missing, that input or cache field is absent for the whole attempt. `state.json` and `status` do not count Codex cache usage (Codex cache fields appear only in wake metrics). Usage recorded by older versions is not rewritten, so old Codex runs with resumes may still show inflated totals.

`eval wakes` reports `tokens.<field>` over all attempts of the selected runs, as `{ total, average, n, attempts, complete }`, plus `tokens.byRuntime.<runtime>` (`unknown` for older rows) and `tokens.note`. `n` is the number of rows with the value and `attempts` the number of rows in scope. `complete` is true only when every row has the value and nothing is known to be missing from the rows (no skipped run, uncovered round or bad line); otherwise the total is a lower bound and text output marks it `(partial)`. With no samples the text shows `n/a` and JSON has `total: null`, `n: 0`. Runtimes count tokens differently, so when more than one is present, compare the per-runtime lines, not the overall total. No token savings are claimed.

**Skipped decisions (`kind: "wake-skip"`).** Best-effort appends to the same `wake-metrics.jsonl`, independent of `WakeRecord`, attempts, rounds, and `status --json`. A skip is not an attempt: no `wakeId`, no round bump, no runtime invoke. When at least one finished run is selected, JSON always includes `skips: { "total": n, "byReason": { "no-actionable-work": a, "already-running": b, "already-processed": c } }` (zeros when none) and text prints `skips  total=N  no-actionable-work=a  already-running=b  already-processed=c`. With no finished runs selected, text prints `無資料`, the coverage note (`Coverage is measured against recorded wake state…`), and optional unreadable-run / in-flight notes, and has no `skips` line; JSON still returns zero skips. Reasons:

- `no-actionable-work` — a wake candidate whose unread queue was empty (empty mailbox alone is not this; held/`pending` assignment, nudge, and stall still run first).
- `already-running` — the same execution identity is already scheduled: unread in the inbox or in `pending/`, or held in an open claim (`claimed` / `output_ready`), including after the handling wake finished but before that claim is committed/retired. Optional `earlier` is `queued` or `claimed`.
- `already-processed` — the earlier mail is completed/read (`read/` or a `committed` claim). Optional `earlier` is `read`. Do not confuse this with the scheduled cases above. Recovery of a finished claim can also emit `already-processed` after its output is routed and its claim committed, with no `earlier` field. For a reply that would otherwise match the duplicate check (normalized body at least 20 characters): if it differs from an earlier stamped reply only in `verdict` (same sender, type, `reply_to`, body, tier, playbook, `read_only`), it is a new revision for `earlierDuplicate` only in a run that has never been reopened and uses the isolated run mail layout; after any reopen (including a plain resume of a reopened run), in a legacy/shared mail layout, or when the earlier reply has no verdict stamp, that resend is a duplicate and is not delivered.

**Coverage.** Denominator = distinct rounds in `state.wakes` of the selected finished runs (legacy runs included — legacy rounds count as not covered). Report: rounds with a row; `roundsInInstrumentedRuns` (rounds in instrumented runs); legacy runs and their rounds; unreadable metrics paths (directory/symlink/permission/IO) and their rounds (separate from legacy); interrupted rounds without a row (`WakeRecord.error === "interrupted"`); other missing rounds (gap or write failure); orphan rows; duplicate rows; malformed lines; invalid rows; torn tails; truncated/over-long reads. A run is instrumented when it has a readable metrics file that is not the skip-only legacy exception: that exception needs at least one valid `wake-skip` row, no wake rows, no orphan wake rows, and no disqualifying diagnostics (malformed/invalid/unknown-kind/torn/over-long, including truncation). ENOENT (no `wake-metrics.jsonl`) is also legacy. A readable empty sidecar (no kept lines of any kind) is instrumented, not legacy. Skip counts are still reported when a skip-only file is classed as legacy. Percentages only when the denominator is non-zero. When `legacyRuns > 0`, text output also hints that the instrumented-only picture is `roundsWithRow` vs `roundsInInstrumentedRuns`. Coverage is measured against recorded wake state; a crash between state save and append can leave gaps; persistence is not atomic.

**Read caps.** Soft caps: **64 KiB** per line body (`WAKE_METRICS_MAX_LINE_BYTES`) and **16 MiB** total bytes read per run file (`WAKE_METRICS_MAX_TOTAL_BYTES`). Wake rows and skip rows share that 16 MiB budget; a cap that stops before EOF sets `truncatedReads` and can drop either kind from the tail. An exact-cap file that ends on LF is not `truncatedRead`; a cap that cuts inside a line is `truncatedRead` (not a torn tail). A complete JSON object with a wrong schema and no trailing LF is an invalid/malformed row, not a torn tail.

**What a resume does.** Interrupted active wakes are reconstructed in `state.wakes` with `error: "interrupted"` and get no fabricated metrics row. A torn JSONL tail is left in place; the next append inserts an LF so the incomplete bytes become their own (malformed) line and the new row stays valid. When duplicate state wake records conflict on the same round, the first one classifies interruption.

**Capturing a baseline.** Record a pre-optimization baseline with `eval wakes --run <id> --json` and note the runtime, model, project and task used. Fake-invoker runs only validate the instrumentation and the skip report; they are not a real-runtime reduction measurement.

**Comparing legacy vs Context Resolver enabled (#213 S3).** Prefer two finished runs of the **same task** (same runtime/model/project wording), one with `dispatcher.context_providers` unset/`[]` (legacy) and one with `["repository"]`, then:

```bash
node "$LYCEUM_CLI" eval wakes --run <legacy-id> --json
node "$LYCEUM_CLI" eval wakes --run <enabled-id> --json
```

Compare side-by-side: `contextBuildMs`, `durationMs`, `contextBytes`, `outcomes`, and token fields (per runtime; check `n` and `complete`). On the enabled run also read `contextResolution` (`wakesWithResolution`, per-provider outcomes, provider durations, `factBytes`). Legacy rows omit `contextResolution` entirely (`n/a` in aggregates — never treat as 0). There is no separate compare CLI subcommand; the per-run JSON is enough. **No real-runtime A/B has been measured yet — do not claim latency or token savings.** Fake-invoker fixture: [test/context-resolution-metrics.test.ts](../test/context-resolution-metrics.test.ts) (same `loadEvalRuns` + `aggregateWakeMetrics` path as `--json`).

*Recorded baseline (2026-12-09, `main` at 723c089, runtime `claude-code`).* Workload: `agent-lyceum demo --runtime claude-code` (the lead hands `slugify()` to `fe-member`, `qa-member` verifies), run 3 times in separate sandboxes. All 3 runs exited 0; each had 5 wakes, all attempt 0, all `success`, reasons `init` 1 / `mail:task` 2 / `mail:reply` 2, coverage 100%. Total `durationMs` 67,696–72,015 (average per wake 13.5–14.4 s, almost all `runtimeMs`; `contextBuildMs` about 3–5 ms). Total `contextBytes` 70,714–71,515 (average per wake about 14.1–14.3 KB). Bytes per run by source: protocol 51,604, persona 7,475, memory 6,640, project 2,160 (identical in all 3 runs), mailbox 2,835–3,636, redo 0. Tokens: n/a (Phase 2). Limits: a small toy workload, 3 runs, Claude only; it does not represent real projects, and durations are not comparable across machines. It shows no redundant wakes (no retry/fallback/redo), so it only supports a "no regression" check for #210, not a wake-reduction claim. Protocol + persona dominate (~73%+); optional context is a small share on this toy workload — **do not claim token or latency savings from `max_optional_bytes` without a real-workload measurement**.

*Fake-invoker comparison (#210 / spec 33).* Source: fixture aggregate JSON from `loadEvalRuns` + `aggregateWakeMetrics` (same path as `eval wakes --json`), not a pasted CLI stdout capture. Fixture: [test/wake-guards-baseline.test.ts](../test/wake-guards-baseline.test.ts). The on/off switch (`setDuplicateRejectionForTest`) affects only T16 duplicate rejection and exists in tests only — no CLI flag, env, or `project.yaml` key. Keep these two results distinct from the Claude baseline above:

- **W0 (demo-shaped, no redundant mail):** guards on and off each report `totalWakes` 5, `skips.total` 0, roles lead 3 / fe-member 1 / qa-member 1. No regression versus the five-wake demo shape.
- **W1 (deliberate exact redelivery of the fe-member task):** on → `totalWakes` 6, `skips.total` 1, `already-processed` 1 (`earlier: "read"`), roles lead 4 / fe-member 1 / qa-member 1 (the rejection notice wakes the lead once). Off → `totalWakes` 7, `skips.total` 0, roles lead 4 / fe-member 2 / qa-member 1 (the duplicate reaches fe-member; its reply wakes the lead where the rejection notice would). Off minus on = one fewer executed `fe-member` wake: the existing T16 duplicate rejection blocked the redelivery. The fixture separately asserts one observed `already-processed` skip; it is not a five-wake no-regression claim.

Limits: fake invoker, toy scripted workload, no real-runtime verification, and no general wake-reduction rate.

**Limits.** Best-effort only; no fsync; gaps possible; `blocked` not collected in Phase 1; token fields only where the runtime reports them; older runs have no rows; durations are not comparable across machines; dispatcher/scheduler never read metrics to decide work; optional-context selection does not shrink required protocol/persona and has no measured savings on the recorded baseline; Context Resolver cache is not implemented (S2); no real-runtime legacy-vs-enabled comparison has been recorded — **no savings are claimed**.

## Stopping a run

**Stopping a run:** Ctrl-C (or SIGTERM) cancels it cleanly: running agents get SIGTERM, then SIGKILL after 5 s (their whole process tree), unread mail is kept, the lock is released and the exit code is `130`; continue later with `node "$LYCEUM_CLI" resume`. A second Ctrl-C quits at once. `npx`, `npm exec`/`npm run` and `tsx` do not pass SIGHUP on: if such a launcher exits (for example, the terminal is closed), `run`, `resume` and `call` are cancelled the same way (exit `130`), while `tidy` restores its snapshot and exits `1`. To keep a run going after its launcher exits, use the internal entry point `node "$LYCEUM_CLI" run …`; inside an npm script, which inherits `npm_execpath`, use `env -u npm_execpath node "$LYCEUM_CLI" run …`. Run wakes, independent reviews and `review submit` default to 1800 seconds per attempt. Calls, classification and memory tidy default to 600 seconds. An explicit `dispatcher.wake_timeout_sec` overrides both defaults for the project, including on retry or fallback. A wake-up that exceeds its limit is stopped the same way as Ctrl-C and counts as a failed attempt. An explicit `0` means no time limit: a wake-up that hangs then runs until you stop the run. It does not affect `verify` command timeouts. Each attempt's complete stdout/stderr is written to `runs/<run-id>/mail/attempts/<attempt>/log/`; only the last 64 KiB of each stream is kept in memory.

## Exit codes

**Exit codes of `run` / `resume`:** `0` only when the lead reported `outcome: completed`; `2` for `partial` or `blocked` (also when the run went idle or hit `max_rounds`, if you set one, without a done); `1` for `failed` (also when the lead or another agent kept failing and the run stopped: continue with `resume` after fixing the cause); `3` when the run is waiting for your answers (see [Answering questions](#answering-questions)); `130` for `cancelled`. *Upgrading:* before this version an `idle` run exited `0` and a failed lead exited `2`; scripts that treated `0` as "the run ended" must now check for `0` as "the work was completed". Runs that ended before outcomes were recorded show as unverified (`partial`) and are not reported as a success. For the exit codes of `call` (`0`, `1`, `130`), see [call](#call).

## Choosing the project

Without `--project`, the project is the registered one whose `dir` is the longest prefix of the current directory; if none matches the command lists the registered projects and stops.
