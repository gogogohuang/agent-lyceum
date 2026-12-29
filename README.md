# agent-lyceum

[![npm version](https://img.shields.io/npm/v/agent-lyceum)](https://www.npmjs.com/package/agent-lyceum)

**English** | [繁體中文](README.zh-TW.md) | [Technical overview (Traditional Chinese)](https://gogogohuang.github.io/agent-lyceum/)

Run Claude Code, Codex and Cursor agents with reusable project context, controlled permissions, verification and a recorded delivery process. Use **Solo** for one specialist, enable the **Solo pipeline** for independent review and automatic fixes, or use **Team** when a task needs coordination among several roles.

## Why

- **Choose how to work.** Solo and Team share the same project configuration, roles and knowledge. Start with one agent for a focused task, or let a lead delegate work to multiple agents.
- **Give agents relevant context.** Persona (`AGENT.md`) defines a role. Skills describe reusable procedures, Memory retains prior experience, and project records hold decisions and lessons. Lyceum selects relevant optional context within a byte budget and records what it included.
- **Verify deliveries.** Run configured checks, review the committed revision with an independent read-only agent, and use the Delivery Gate to check whether the review and its evidence still apply.
- **Learn across runs.** Agents retain scoped memory and can propose lessons and decisions. Reviewed knowledge can be promoted to project records, agent Memory or project Skills through the explicit review and tidy workflow.
- **Control permissions and runtime access.** Agents have scoped write permissions, restricted messaging and configurable web access. The Team lead maintains shared rules and records, and independent reviewers have read-only access to the review target. OS sandboxing enforces supported restrictions. See [Write scope](docs/write-scope.md).
- **Inspect and recover.** File-based mailboxes, run state, context manifests, verification logs and review ledgers make runs inspectable. Resume interrupted work, use configured fallback models when eligible, and inspect costs and quality through the Skill or browser.

A direct runtime session is still useful for a small, one-shot edit. Lyceum is useful when you want reusable roles, project knowledge, recovery, verification or independent review.

## Quick start

Install Lyceum Skill Preview from a trusted folder with Node 22+.

```sh
npx agent-lyceum-skill@latest install
```

The standalone installer works without the Lyceum CLI. Running tasks requires a compatible CLI. The installer keeps your settings and Run history.

For later updates, run `npx agent-lyceum-skill@latest update`. Run the following command only to uninstall the Skill.

```sh
npx agent-lyceum-skill@latest remove
```

Add `--host codex` or `--host claude` to target one Host. Restart the Host, then ask “Use Lyceum to complete #123”. The Skill chooses Solo or Team and checks authorization. To inspect or continue work, ask for progress or a follow-up with the original Run ID. Removal keeps the Home and history. Reinstall to resume.

## Lyceum Skill (Preview)

One skill for Claude Code and Codex that hands a task to Lyceum, continues the same run, reports progress and checks delivery. See [Lyceum Skill](docs/lyceum-skill.md) for installation, consent and removal, and the [acceptance matrix](docs/lyceum-skill-acceptance.md) for what has been checked.

## Solo and Team

| Mode | When to use it | How to start |
|---|---|---|
| Solo | Focused work by one agent, with its own task memory and result. | Ask for Solo |
| Solo pipeline | Work by one agent with context selection, verification and independent review. | Enable `solo.pipeline` and start a Solo run. |
| Team | Work that needs several roles, coordination or parallel execution. | Authorize Team |

A one-member project defaults to Solo. A multi-member project defaults to Team unless you set `solo.default_agent`. The Skill honors an explicit mode and selects Team for independent Epic work even with a Solo default. Resume keeps the original mode and owner. See [Configuration](docs/configuration.md#default-to-solo-with-multiple-members).

With the Solo pipeline enabled, the dispatcher follows these stages:

1. **Classify and assemble** — select a playbook, Persona, relevant Skills and Memory under the project's context rules.
2. **Implement and verify** — the agent works on the task, then the dispatcher runs configured verification commands.
3. **Review** — a read-only reviewer in a fresh session examines the committed revision against the task, verification and repository guidance.
4. **Fix and re-review** — return in-scope blocking findings to the implementer, with a limit of one or two review rounds per delivery (default two).

Inspect the review result and `needs_human_review` even when the implementation is `completed`. For an independently reviewed delivery, the read-only Delivery Gate rechecks the recorded branch head, requirements, verified tree, review evidence and the configured runtime policy. A failed or blocked run cannot pass. See [Solo pipeline](docs/commands.md#solo-pipeline) and [Independent review gate](docs/how-it-works.md#independent-review-gate).

Ask Lyceum to review the original Run and continue it with confirmed feedback.

## How it works

1. A task becomes mail for the Solo owner or Team lead. In Team mode the lead delegates to members.
2. The dispatcher assembles each wake's context and invokes the runtime headlessly (`claude -p`, `codex exec` or Cursor's `agent`).
3. Agents write replies to their own `outbox/`; the dispatcher checks messaging permissions and delivers mail. Team members can work in parallel.
4. A `done` report specifies the outcome, files, verification, decisions and open items. The dispatcher applies the configured completion checks and, when enabled, the Solo pipeline review.

New installations use `~/.local/share/agent-lyceum` for durable project registrations, mailboxes, logs, Memory and worktrees. v1 never uses legacy Homes. Only v1 records are searchable and resumable. An optional configuration checkout is not required. Keep ignored data when backing up. In a Git repository with a commit, a run normally branches from the remote's default branch, using the project checkout when eligible. If the checkout is dirty, its HEAD differs from the base, HEAD is already on an `agent-lyceum/*` branch, or another run is using the checkout, Lyceum creates a separate worktree. Without a remote base, it uses local HEAD in a worktree. Uncommitted edits are excluded from worktree runs. Team members use their own worktrees, multiple runs may coexist, and a run returns a result branch (`agent-lyceum/<run-id>/<lead>`). Lyceum never merges automatically.

Optional settings live in `~/.config/agent-lyceum/` or `AGENT_LYCEUM_CONFIG_HOME`. The two roots must be disjoint. Legacy environment variables cannot select a data source.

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

Public commands manage the Skill. Use `--help` and `--version` for package information. Ask the Host to perform tasks.

| Former operations | Ask Lyceum |
|---|---|
| init, project, doctor | Set up or check this project |
| run, call | Complete #123, or explicitly request analysis only |
| status, resume, review | Show the Web view, continue or review the original Run |
| eval, tidy, proposals | Compare the last ten tasks, inspect memory or list proposals |

Replace old shell aliases, scheduled tasks and external Agent instructions separately. Point trusted Web and monitoring integrations to the matching package’s private `dist/src/cli.js`, never the public binary. Internal options are version-specific. Do not edit active Run files.

## Configuration

For your first task, install the Skill, sign in to the runtime and ask in a Git project. No configuration files are required. To adjust concurrency for a registered project, use this optional setting in `~/.config/agent-lyceum/projects/<project-id>/project.yaml`.

```yaml
dispatcher:
  max_instances: 4
```

The package supplies roles and Personas. With verification configured, the preset prefers a second available runtime for review. To use one runtime for all four roles, explicitly select `--developer codex --reviewer codex` during setup. You can then pin the same model for each role in [Configuration](docs/configuration.md#shared-model). Ask the Skill for Team when you need collaboration. See [Configuration](docs/configuration.md).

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
