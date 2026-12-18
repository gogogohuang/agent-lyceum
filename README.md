# agent-lyceum

[![npm version](https://img.shields.io/npm/v/agent-lyceum)](https://www.npmjs.com/package/agent-lyceum)

**English** | [繁體中文](README.zh-TW.md) | [Technical overview (Traditional Chinese)](https://gogogohuang.github.io/agent-lyceum/)

Give a task to a **team of agents** (Claude Code, Codex and/or Cursor) instead of one overloaded session. A lead splits the work, specialists such as a frontend dev, a reviewer or a PM do their part in your repo, and the run ends when the lead says it is done.

## Why

- **Roles that stay in role.** Each agent has its own persona (`AGENT.md`) and long-term memory, so a reviewer keeps reviewing instead of drifting into writing code.
- **Agents can't rewrite the rules.** An agent can write its own memory, its outbox, and its project agent directory (`agents/<name>/`, including a project persona it creates there). It can't touch other agents' context, `COMMON.md`, the project records, or a global persona. This is enforced by the OS sandbox where possible, not just by a prompt. See [Write scope](docs/write-scope.md).
- **Mix runtimes.** Claude Code, Codex and Cursor agents work in the same team.
- **Backup models.** If a model is rate-limited, out of quota or unreachable, a run can switch to a backup model or runtime instead of stopping. See [Configuration](docs/configuration.md#fallback-models).
- **Nothing hidden.** Agents talk through plain-file mailboxes, so every message, decision and memory is a file you can read, grep and diff. The dispatcher never merges for you.

**Not a fit** for small, one-shot edits: a single Claude Code, Codex or Cursor session is faster and cheaper. Use a team when the task is big enough to split, review or run in parallel.

## Quick start

Requires Node 22+, plus the runtime CLIs you use on your `PATH` and logged in: `claude` (Claude Code), `codex` (Codex), and/or `agent` (Cursor). macOS and Linux (Linux needs `bwrap` for OS sandboxing); Windows only gets warnings.

**Before running agents**, consider that agents and reviewers can read other projects and credentials and send data to providers. Only if you accept this risk, set `runtime_access: i-trust-this-host-and-providers-without-read-isolation` at the top of your home’s `team.yaml`. Missing consent blocks launch. [Isolated Solo on macOS](docs/specs/37-trusted-environment.md) supports `require-read-isolation` with a separate reviewer and local model relays. Context roots and sharedMemory only select inputs.

```bash
# on your own repo:
npx agent-lyceum init                       # create the home + global agent library
# Review team.yaml and decide whether to opt in
npx agent-lyceum demo                       # 3 agents fix a failing test in a throwaway sandbox (real calls)
npx agent-lyceum project add web --dir ~/code/web-app
npx agent-lyceum doctor --project web       # check config, show enforcement levels
npx agent-lyceum run --task-file spec.md    # inside the repo the project is auto-detected
npx agent-lyceum status
```

Latest unreleased code: `npx github:gogogohuang/agent-lyceum <command>`.

## How it works

1. Your task becomes the first mail to the **lead**.
2. The dispatcher wakes whichever agent has unread mail (`claude -p` / `codex exec` / Cursor's `agent`, headless).
3. Agents reply by writing mail to their own `outbox/`; the dispatcher checks `can_message` and delivers it.
4. The run ends when the lead sends `done`.

Its own data (config, mailboxes, logs, memory, worktrees) lives in `~/agent-lyceum-config/`, not in your repo. Concurrency needs no configuration. In a git repo with a commit, every run works in its own git worktree and ends on its own branch (`agent-lyceum/<run>/…`), members with pending mail wake in parallel, and any number of runs can be active at once; the result is not written into your working tree, so use `git merge <branch>` or `open_pr`, and note that a run starts from `HEAD` and does not see your uncommitted edits. In a non-git folder, a repo with no commit, or a repo using reftable, the run works directly in the folder, one agent at a time (an info line says why), and only one such run can be active. A lead can mark independent tasks `parallel: true` so one member works on several at once, each in its own worktree (worktree mode only, the lead decides, at most `dispatcher.max_instances` per member, default 4); see [How a run works](docs/how-it-works.md#parallel-instances-of-one-member). agent-lyceum never merges. Upgrading from a version with `owns`, `max_parallel`, `max_concurrent_runs` or `workspace_mode`: see [Upgrading](docs/upgrading-run-v2.md). More: [How a run works](docs/how-it-works.md), [Configuration](docs/configuration.md).

## Commands

| Command | What it does |
|---|---|
| `init` | Create the home and the global agent library. [details](docs/commands.md#init) |
| `project add` / `project` / `project remove` | Register, list or remove projects. [details](docs/commands.md#project-add) |
| `doctor` | Check config, git, lock and runtime CLIs without running agents. [details](docs/commands.md#doctor) |
| `status` | Show agents, mail, the current wake-up and past runs. `status --web` opens every registered project in a browser (**breaking:** it now rejects unknown `Host` names; use `--allow-host`). [details](docs/commands.md#status) |
| `eval` | Compare clean-completion rate, rounds and tokens across windows of runs (`eval trend`) and around config changes (`eval changes`); aggregate per-wake metrics (`eval wakes`); show cost and quality per task (`eval tasks`). Reads only; trend/changes are a correlation, not a cause. [details](docs/commands.md#eval) |
| `run` | Give the task to the lead and run until done. With `--agent <name>`, that one member runs alone (its own `done` ends the run). [details](docs/commands.md#run) |
| `resume` | Continue an interrupted run, or reopen a finished one with a follow-up. [details](docs/commands.md#resume) |
| `clear` | Delete a run, or remove a stale lock. [details](docs/commands.md#clear) |
| `call <agent>` | Ask one global agent on its own, outside any project. [details](docs/commands.md#call) |
| `demo` | Try a 3-agent team on a throwaway sample repo. [details](docs/commands.md#demo) |
| `tidy` | Have agents tidy their own memory (archives, never deletes). [details](docs/commands.md#tidy) |
| `proposals` | List proposals (`list`), have the lead decide them (`review`), or have the lead turn pull-request review comments that a later commit changed into records (`from-pr`). An agent that ran alone proposes a lesson or a decision; in a normal run, a role whose name ends with `-reviewer` can propose a lesson from a blocker or major finding. [details](docs/commands.md#proposals) |

`agent-lyceum <command> --help` prints the full options. Ctrl-C cancels cleanly; [exit codes](docs/commands.md#exit-codes) tell scripts how a run ended.

## Configuration

`team.yaml` defines reusable agents; `project.yaml` picks the team and overrides fields:

```yaml
# project.yaml
dir: ~/code/web-app
team: { lead: lead }
agents:
  lead:      { can_message: all, can_edit_agent_md: true }
  fe-member: { runtime: codex, can_message: [lead] }
  pm:        { can_message: [lead], allow_web: fetch }
```

Folder layout, every agent field and the rules `doctor` checks: [Configuration](docs/configuration.md).

## Downgrading

Older versions refuse a `team.yaml` or `project.yaml` that contains `model_tiers` (a load error, "Unrecognized key"). Before using an older binary, remove `model_tiers` from every `project.yaml` and from `team.yaml`. Other mail and run state are unaffected: older versions ignore a `tier` line in mail. See [Model tiers](docs/configuration.md#model-tiers). (Spec 24.3.2, 24.13)

Likewise, older versions refuse a `project.yaml` that contains `verify` ("Unrecognized key"). Remove the `verify` block before using an older binary. Run state is unaffected. See [Verify](docs/configuration.md#verify). (Spec 27.4)

Older versions also refuse a `project.yaml` that contains `dispatcher.max_awake`, `dispatcher.max_optional_bytes`, `dispatcher.context_providers`, `dispatcher.memory_retrieval`, `verify.bind_task` or `verify.cross_runtime` ("Unrecognized key"). Remove those keys before using an older binary. Omitting `verify.cross_runtime` leaves the gate on, so an existing file does not need the key. The same load error applies, in both `project.yaml` and `team.yaml`, to a top-level `tidy` block and to agent fields `ship` and `sandbox` that older binaries do not know. Current mail parsing ignores unknown frontmatter keys, so `playbook` and `read_only` on a letter do not by themselves make an older binary fail. Do not leave unread mail that carries those keys if the older parser you are going back to rejects unknown keys. Do not leave a run that still has an unfinished read-only wake: an older `recover()` integrates a claim that reached `output_ready`, and edits from that wake would enter the repo.

## Topics

| Topic | Read |
|---|---|
| Run lifecycle, parallel agents, several runs at once, follow-ups, opening a PR | [How a run works](docs/how-it-works.md) |
| What agents may write, sandbox levels, known gaps | [Write scope](docs/write-scope.md) |
| Letting an agent search or fetch the web | [Web access](docs/web-access.md) |
| Running commands from the browser | [Web console](docs/web-console.md) |
| Live run status inside Claude Code (a framed, state-coloured tree of agents; pane or full-width band) | [Monitor mod](docs/monitor.md) |
| All commands in full | [Commands](docs/commands.md) |
| A task file template (scope, acceptance criteria, verification) | [Task template](docs/task-template.md) |
| Assembling read-only project context with `npx lyceum-ctx-tool` (rules, memory search, handles) | [Context tool](docs/context-tool.md) |
| Coming from an older version | [Upgrading to run v2](docs/upgrading-run-v2.md) |
