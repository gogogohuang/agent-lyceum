# agent-lyceum

[![npm version](https://img.shields.io/npm/v/agent-lyceum)](https://www.npmjs.com/package/agent-lyceum)

**English** | [繁體中文](README.zh-TW.md) | [Technical overview (Traditional Chinese)](https://gogogohuang.github.io/agent-lyceum/)

Run Claude Code, Codex and Cursor agents with reusable project context, controlled permissions, verification and a recorded delivery process. Use **Solo** for one specialist, enable the **Solo pipeline** for independent review and automatic fixes, or use **Team** when a task needs coordination among several roles.

## Why

- **Choose how to work.** Solo and Team share the same project configuration, roles and knowledge. Start with one agent for a focused task, or let a lead delegate work to multiple agents.
- **Give agents relevant context.** Persona (`AGENT.md`) defines a role. Skills describe reusable procedures, Memory retains prior experience, and project records hold decisions and lessons. Lyceum selects relevant optional context within a byte budget and records what it included.
- **Verify deliveries.** Run configured checks, review the committed revision with an independent agent on another runtime, and use the Delivery Gate to check whether the review and its evidence still apply.
- **Learn across runs.** Agents retain scoped memory and can propose lessons and decisions. Reviewed knowledge can be promoted to project records, agent Memory or project Skills through the explicit review and tidy workflow.
- **Control permissions and runtime access.** Agents have scoped write permissions, restricted messaging and configurable web access. The Team lead maintains shared rules and records, and independent reviewers have read-only access to the review target. OS sandboxing enforces supported restrictions. See [Write scope](docs/write-scope.md).
- **Inspect and recover.** File-based mailboxes, run state, context manifests, verification logs and review ledgers make runs inspectable. Resume interrupted work, use configured fallback models when eligible, and inspect costs and quality in the CLI or browser.

A direct runtime session is still useful for a small, one-shot edit. Lyceum is useful when you want reusable roles, project knowledge, recovery, verification or independent review.

## Quick start

Requires Node 22+ and the runtime CLIs you use on your `PATH` and logged in: `claude` (Claude Code), `codex` (Codex), and/or `agent` (Cursor, with a Grok-capable account). Supported platforms are macOS (the latest two versions, currently 26 and 27) and Linux (Linux needs `bwrap` for OS sandboxing). Windows only gets warnings.

```bash
npx agent-lyceum@latest init                       # create the config home and global agent library
```

**Before running agents**, consider that agents and reviewers can read other projects and credentials and send data to providers. Only if you accept this risk, set `runtime_access: i-trust-this-host-and-providers-without-read-isolation` at the top of your home’s `team.yaml`. Missing consent blocks launch. [Isolated Solo on macOS](docs/specs/37-trusted-environment.md) supports `require-read-isolation` with separate implementation, verification and review environments and local model relays. Context roots and shared Memory control input selection. For verification commands and host permissions, see [Verify](docs/configuration.md#verify).

```bash
cd ~/code/web-app                                 # your own repository
npx agent-lyceum@latest project add web --dir .
npx agent-lyceum@latest doctor --project web       # check config and enforcement levels
# Prepare spec.md with scope, acceptance criteria and verification commands.
npx agent-lyceum@latest run --agent fe-member --name first-task --task-file spec.md
npx agent-lyceum@latest status
npx agent-lyceum@latest status --web               # open the local console
```

For a Team run, use `run --team --task-file spec.md`. To try a three-agent team fixing a failing test on a throwaway sample repo, run `npx agent-lyceum@latest demo` (real model calls). See the [task template](docs/task-template.md) and the configuration example below.

To run unreleased code, use `npx github:gogogohuang/agent-lyceum <command>`.

## Lyceum Skill (unreleased)

One skill for Claude Code and Codex that hands a task to Lyceum, continues the same run, reports progress and checks delivery. It is a development version, pending release. See [Lyceum Skill](docs/lyceum-skill.md) for installation, consent, compatibility and removal, and the [acceptance matrix](docs/lyceum-skill-acceptance.md) for what has been checked.

## Solo and Team

| Mode | When to use it | How to start |
|---|---|---|
| Solo | Focused work by one agent, with its own task memory and result. | `run --agent <name>` |
| Solo pipeline | Work by one agent with context selection, verification and independent review. | Enable `solo.pipeline` and start a Solo run. |
| Team | Work that needs several roles, coordination or parallel execution. | `run --team` |

A one-member project defaults to Solo. A multi-member project defaults to Team unless you set `solo.default_agent`. An explicit `--agent` or `--team` overrides that default. Resume keeps the original mode and owner. See [Configuration](docs/configuration.md#default-to-solo-with-multiple-members).

With the Solo pipeline enabled, the dispatcher follows these stages:

1. **Classify and assemble** — select a playbook, Persona, relevant Skills and Memory under the project's context rules.
2. **Implement and verify** — the agent works on the task, then the dispatcher runs configured verification commands.
3. **Review** — a fresh, read-only reviewer on a different runtime examines the committed revision against the task, verification and repository guidance.
4. **Fix and re-review** — return in-scope blocking findings to the implementer, with a limit of one or two review rounds per delivery (default two).

Inspect the review result and `needs_human_review` even when the implementation is `completed`. For an independently reviewed delivery, the read-only Delivery Gate rechecks the recorded branch head, requirements, verified tree, review evidence and runtime independence. A failed or blocked run cannot pass. See [Solo pipeline](docs/commands.md#solo-pipeline) and [Independent review gate](docs/how-it-works.md#independent-review-gate).

```bash
# With verification and a reviewer configured, review a Solo run manually if needed:
npx agent-lyceum@latest review submit first-task --reviewer qa-member
# Check delivery eligibility (also for pipeline runs):
npx agent-lyceum@latest review gate first-task
# Continue the same task with new requirements or review feedback:
npx agent-lyceum@latest resume first-task --task-file followup.md
```

Use the name or ID of your run from `status`. Manual submissions and pipeline reviews share the applicable review budget. Open the pipeline's PR after the gate passes.

## How it works

1. A task becomes mail for the Solo owner or Team lead. In Team mode the lead delegates to members.
2. The dispatcher assembles each wake's context and invokes the runtime headlessly (`claude -p`, `codex exec` or Cursor's `agent`).
3. Agents write replies to their own `outbox/`; the dispatcher checks messaging permissions and delivers mail. Team members can work in parallel.
4. A `done` report specifies the outcome, files, verification, decisions and open items. The dispatcher applies the configured completion checks and, when enabled, the Solo pipeline review.

Lyceum stores config, mailboxes, logs, Memory and auxiliary worktrees under `~/agent-lyceum-config/` by default. In a Git repository with a commit, a run normally branches from the remote's default branch, using the project checkout when eligible. If the checkout is dirty, its HEAD differs from the base, HEAD is already on an `agent-lyceum/*` branch, or another run is using the checkout, Lyceum creates a separate worktree. Without a remote base, it uses local HEAD in a worktree. Uncommitted edits are excluded from worktree runs. Team members use their own worktrees, multiple runs may coexist, and a run returns a result branch (`agent-lyceum/<run-id>/<lead>`). Lyceum never merges automatically.

In a non-Git folder, a repo without a commit, or a repo using reftable, the run works directly in the folder with one agent at a time and allows one such run at once. A Team lead can also assign independent tasks to parallel instances of one role. New Solo pipeline runs retain private recovery snapshots so interrupted work can resume with recorded inputs and review evidence. If `dispatcher.quota_resume.enabled` is set, an exhausted run with a known quota reset time can wait and resume. See [How a run works](docs/how-it-works.md), including concurrency, failure recovery, model tiers and pull requests.

## Context and learning

Keep reusable knowledge in the Lyceum home and project directories. The same roles and implementation Skills can serve both Solo and Team.

| Context | Where it lives | Purpose |
|---|---|---|
| Persona | `agents/<role>/AGENT.md`, optional `persona.yaml` | Role instructions and task matching. |
| Memory | `agents/<role>/memory/`, project and task memory | Prior experience, scoped to the agent, project or run. |
| Skill | `skills/<name>/SKILL.md` | Reusable procedures selected by name, role or task keywords. |
| Domain | `<home>/domains/<domain>/*.md` | Shared subject knowledge retrieved by subscribing projects. |
| Project rules and records | Project `shared/common/COMMON.md` and `shared/common/records/` | Shared instructions, decisions and lessons. |

Persona, Memory and Skills can have global or project-specific definitions. Projects subscribe to domains through `domains` in `project.yaml`. Skills can restrict eligible projects and require an explicit grant for independent reviewers. Optional context competes for `dispatcher.max_optional_bytes`; memory retrieval for regular Team and Solo runs is configurable. Pipeline Solo includes retrieval defaults. Reviewer context is assembled independently from the requirements and changes. Inspect context manifests for selected and skipped items. See [Solo pipeline and shared knowledge](docs/commands.md#solo-pipeline).

Solo agents can propose decisions and lessons, and Team roles ending in `-reviewer` can propose lessons for blocker or major findings. `proposals review` supports independent cross-runtime proposal review. `tidy` consolidates and archives memory and project records; `tidy --reuse` previews the reuse of eligible reviewed knowledge in agent Memory or project Skills, with an explicit approval digest and undo support. See [Proposals](docs/commands.md#proposals) and [Tidy](docs/commands.md#tidy).

The companion package [`lyceum-ctx-tool`](docs/context-tool.md) also offers read-only queries and a TypeScript SDK for discovering project rules and verification facts, assembling context, searching Markdown memory and retrieving notes by handle. Try `npx lyceum-ctx-tool@latest inspect` from a project root.

To pass the rules from each directory along a file’s path to Codex, see the [run example](docs/context-tool.md#run). Codex uses your local permissions and may edit files.

## Commands

| Command | What it does |
|---|---|
| `init` | Create the home and global agent library. [Details](docs/commands.md#init) |
| `project add` / `project` / `project remove` | Register, list or remove projects. [Details](docs/commands.md#project-add) |
| `doctor` | Check configuration, Git, locks and runtime CLIs without waking agents. [Details](docs/commands.md#doctor) |
| `run` | Start a Solo or Team run, using the project default or `--agent` / `--team`. [Details](docs/commands.md#run) |
| `resume` | Continue an interrupted run or reopen a finished run with a follow-up. [Details](docs/commands.md#resume) |
| `status` | Inspect runs, mail and agents; `status --web` opens the local console for registered projects. Use `--allow-host` for additional trusted local hostnames. [Details](docs/commands.md#status) |
| `review submit` / `review gate` | Record an independent review or check whether the delivery still passes. [Details](docs/commands.md#review) |
| `export` | Export a run's stage events, context manifests and review data as JSON Lines. [Details](docs/commands.md#export) |
| `eval` | Compare runs and configuration changes (`trend`, `changes`), audit context (`context`), or inspect costs, reliability and quality (`wakes`, `solo`, `tasks`). Read-only. [Details](docs/commands.md#eval) |
| `proposals` | List or review lesson and decision proposals, or derive records from PR review comments addressed by later commits. [Details](docs/commands.md#proposals) |
| `tidy` | Consolidate memory and records, preview and reuse reviewed knowledge, or undo maintenance. [Details](docs/commands.md#tidy) |
| `clear` | Delete a run or remove a stale lock. [Details](docs/commands.md#clear) |
| `call <agent>` | Call a global agent outside a project run. `-p` optionally associates proposals with a project. [Details](docs/commands.md#call) |
| `demo` | Try a three-agent team on a throwaway sample repo. [Details](docs/commands.md#demo) |
| `ship` | Apply edits with verification and rollback in an enabled agent wake. [Details](docs/configuration.md#ship-edits-that-stay-only-if-tests-pass) |

`npx agent-lyceum@latest <command> --help` prints the full options. Ctrl-C cancels cleanly; [exit codes](docs/commands.md#exit-codes) tell scripts how a run ended.

## Configuration

`team.yaml` defines reusable agents and runtime access. A project's `project.yaml` picks agents and overrides their settings. This example uses agents from the initial global library, a Codex Solo default, and a Claude Code reviewer outside the Team roster. Adapt the verification command to the repository.

```yaml
# projects/web/project.yaml
dir: ~/code/web-app
team: { lead: lead }
agents:
  lead: { can_message: all, can_edit_agent_md: true }
  fe-member: { runtime: codex, can_message: [lead] }
reviewers:
  qa-member: { runtime: claude-code, model: sonnet }
solo:
  default_agent: fe-member
  pipeline:
    enabled: true
    reviewer: qa-member
    max_review_rounds: 2
verify:
  commands:
    - { name: test, run: "npm test" }
dispatcher:
  memory_retrieval: { enabled: true }
```

The pipeline is opt-in. You can also start a Team run with `--team`, configure ordered fallback models or model tiers, subscribe to domains and choose context providers. See [Configuration](docs/configuration.md), [Solo pipeline](docs/configuration.md#solo-pipeline) and [Verify](docs/configuration.md#verify).

## Downgrading

Upgrade every CLI that reads or writes a project before enabling newer fields such as `solo.pipeline`, `reviewers`, `domains` or `runtime_access`. Review ledgers with newer evidence formats can be incompatible with older clients. Check [Solo pipeline](docs/configuration.md#solo-pipeline) and [Upgrading to run v2](docs/upgrading-run-v2.md).

Older binaries reject configuration keys they do not recognize, including `model_tiers`, `verify`, newer `dispatcher` settings, `tidy`, `ship` and `sandbox`. Back up the configuration and run data before downgrading, and remove unsupported keys from the applicable configuration files. Finish any read-only wake first: older recovery code may integrate its changes. Check unread mail for unsupported frontmatter such as `playbook` and `read_only`. Older binaries also lack newer runtime-access protections.

## Topics

| Topic | Read |
|---|---|
| Run lifecycle, concurrency, follow-ups and PRs | [How a run works](docs/how-it-works.md) |
| Configuration, model routing and fallback | [Configuration](docs/configuration.md) |
| Solo stages and context selection | [Solo pipeline](docs/commands.md#solo-pipeline) |
| Evidence-based independent review and delivery | [Independent review gate](docs/how-it-works.md#independent-review-gate) |
| Recovery snapshots and retention | [Solo recovery](docs/specs/38-solo-recovery.md) |
| Permissions, sandbox levels and known gaps | [Write scope](docs/write-scope.md) |
| Letting an agent search or fetch the web | [Web access](docs/web-access.md) |
| Running commands from the browser | [Web console](docs/web-console.md) |
| Live run status inside Claude Code | [Monitor mod](docs/monitor.md) |
| Complete CLI reference | [Commands](docs/commands.md) |
| Scope, acceptance criteria and verification | [Task template](docs/task-template.md) |
| Standalone context CLI and SDK | [Context tool](docs/context-tool.md) |
| Coming from an older version | [Upgrading to run v2](docs/upgrading-run-v2.md) |
