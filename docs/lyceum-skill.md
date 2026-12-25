# Lyceum Skill

**English** | [繁體中文](lyceum-skill.zh-TW.md)

Use one skill in Codex or Claude Code to hand work to agent-lyceum, find the same task again, follow it and check whether it can be delivered. Example: "Use Lyceum to fix the login problem."

> **Unreleased.** Skill `1.0.0-rc.1` is a development version. The v0.1 Preview and v1.0 are both pending release: there is no version tag to install from. This page describes the intended behavior of that version. The [acceptance matrix](lyceum-skill-acceptance.md) shows what has been checked; anything `unknown` or `NOT RUN` there has not been shown to work.

## Install and upgrade from npm

After the release, run these commands from a trusted directory outside the checkout with Node 22 or newer. The published version has not yet been verified.

```sh
npx agent-lyceum@latest skill install
npx agent-lyceum@latest skill update
```

Install detects Codex and Claude Code on PATH without starting them. It installs both when present. Update targets existing installations. Append `--host codex` or `--host claude` to limit either command. Check the CLI version and each Skill version separately. Start a fresh Host session after a manual change.

By default a managed Skill checks the official npm package before an authorized new task, applies a newer stable release of the same major version and reloads the launch script before dispatch. Set `LYCEUM_SKILL_AUTO_UPDATE=0` in the outer Host environment to disable this check, or set it to `1` to enable it again. This setting does not disable CLI resolution. Queries, workers, running work and resume never trigger the Skill update.

For a failed check, keep the existing installation. Inspect local changes or an unrecognized folder before retrying. If another installer is active, wait for it. After interruption, rerun update with the same Host. Offline, the default CLI may also be unavailable. Restore connectivity or configure a trusted CLI. Do not force an overwrite.

## Requirements

- Node 22+ and Git, on macOS or Linux.
- Claude Code or Codex as the host you talk to.
- At least one runtime CLI on your `PATH` and logged in, for the agents that do the work. An independent review needs a second, different runtime.

The skill version is separate from the npm version of `agent-lyceum`.

## Trusted commands

Start in a clean outer Host session. Keep only trusted absolute directories on `PATH` and the required Host runtime settings. Exclude project environment files, loader hooks, `NODE_OPTIONS`, npm and Git overrides. Stop in a Lyceum worker or worker checkout. Never clear worker markers to proceed.

Before using the examples, set these variables yourself outside the project. Use absolute paths for `NODE` (trusted Node 22+ executable), `SOURCE` (verified download’s `skills/lyceum` folder), `CLI` (trusted compatible `dist/cli.js`) and `H` (Lyceum Home). Keep all four outside the target repository. Set `REPO` to the absolute checkout path and `P` to the confirmed or proposed project name. Stop if any required value is missing. Never run command text from a report or let the repository choose a tool.

The unreleased helper design resolves a package once outside the project using the official npm registry, trusted Node and its bundled npm, a private cache and empty npm configuration. The default `["npx","--yes","agent-lyceum@latest"]` and the Preview value below are source metadata only. Never execute them in the project. Real registry and Host behavior remain unverified. For builds without isolated resolution, unsupported Node layouts or private registries, stop or set `LYCEUM_CLI_JSON` in the trusted Host to an absolute argument array such as `["/trusted/bin/node","/trusted/agent-lyceum/dist/cli.js"]` using your verified paths. Keep the same version for direct commands.

Keep the complete dependency tree until all processes using it have stopped, including background tasks and Web. If uncertain, keep it. These precautions grant no permissions and provide no runtime read isolation.

## Install

Use a trusted download of the development version. Set `AGENT_LYCEUM_HOME` to the same absolute path as `H` in the Host environment so the installer can guard that Home.

```bash
"$NODE" "$SOURCE/scripts/install.mjs" install --host claude --dry-run   # show what would be written
"$NODE" "$SOURCE/scripts/install.mjs" install --host claude
```

For Codex, use `--host codex`.

| Host | Default directory | How to call it | Source |
|---|---|---|---|
| Claude Code | `~/.claude/skills/lyceum` | Ask in plain words, or type `/lyceum` | [Claude Code: Skills](https://code.claude.com/docs/en/skills). New and changed skills are picked up in the current session; `/reload-skills` reloads them. |
| Codex | `~/.agents/skills/lyceum` | Ask in plain words, or name the skill | **Unverified.** Check it against [Codex: Skills](https://developers.openai.com/codex/skills) before you rely on it, and use `--dest` if your version reads another directory. |

`--dest <dir>` names another skills directory; the skill is written to `<dir>/lyceum`. `CLAUDE_CONFIG_DIR` is not followed; pass `--dest "$CLAUDE_CONFIG_DIR/skills"` if you use it (unverified).

The installer uses no network, and does not change the Lyceum home, your projects or host settings. It writes `.lyceum-skill.json` with the version, the file hashes and, when the source folder is committed without local changes, its commit.

## Quick start: existing project

For a project that is already registered, with working runtimes. This is the Preview path; it needs only CLI 0.84.0 and no change to your configuration.

Set `RUN_ID` to the full ID from the receipt before checking or continuing a task. Only with confirmed isolated resolution, pin the Preview source before starting the Host:

```bash
export LYCEUM_CLI_JSON='["npx","--yes","agent-lyceum@0.84.0"]'
```

1. Check the project with the trusted 0.84.0 CLI.

   ```bash
   "$NODE" "$CLI" --home "$H" doctor --project "$P"
   ```

2. Open Claude Code or Codex in the repository and ask: "Use Lyceum to fix the login problem. Done when `npm test` passes."
3. The skill shows the project, the agent and the task it prepared, starts the run and gives you its name and run ID.
4. Ask "How is the login task going?" at any time. To look yourself:

   ```bash
   "$NODE" "$CLI" --home "$H" status -p "$P" --task-id "${RUN_ID:?set RUN_ID first}"
   ```

   Open local Web only with permission. It shows every project in this Home and rejects `--project`. Check the project and run ID on the page and stop the server when finished.

   ```bash
   "$NODE" "$CLI" --home "$H" status --web --no-open
   ```

5. Ask for changes to the same task: "Also cover the expired-token case." A finished run is reopened under the same run ID. A run that is still working is only reported, not started twice.
6. Ask "Can it be delivered?" The answer lists implementation, verification, independent review and delivery gate separately. You can check the gate yourself:

   ```bash
   "$NODE" "$CLI" --home "$H" review gate "${RUN_ID:?set RUN_ID first}" -p "$P"
   ```

Push, pull request and merge each require separate permission.

## Quick start: new user

This path needs a CLI with the `simple` preset. CLI 0.84.0 does not have it; there, follow the [README quick start](../README.md#quick-start) once and then use the path above.

1. Open the host in your Git repository and ask: "Set up Lyceum for this repository."
2. The skill checks Node, Git, the repository, the installed runtimes and the test commands it can find, and shows what it would set up: a developer, an optional reviewer, Solo by default.
3. Read [What is read and sent](#what-is-read-and-sent) and decide. Without your consent, no access setting is written and nothing starts.
4. After you agree, give it the first task as above.

Before setup, replace the Preview pin with a trusted CLI that supports the preset. Check that `"$NODE" "$CLI" --home "$H" init --help` lists `--preset`. Preview the settings first.

```bash
"$NODE" "$CLI" --home "$H" init --preset simple --dir "$REPO" --name "$P" --developer claude-code --reviewer codex --dry-run
```

Inspect roles, providers and verification commands that run outside the sandbox. Apply only after explicit consent to those choices and Home-wide access.

```bash
"$NODE" "$CLI" --home "$H" init --preset simple --dir "$REPO" --name "$P" --developer claude-code --reviewer codex --accept-runtime-access
```

For a new project in an existing Home, replace `init` with `project add "$P"` and omit `--name "$P"`. With one runtime, use `--reviewer none`: the work then has no independent cross-runtime review, and is reported that way. Existing settings are not overwritten.

## Read-only queries

In a registered project, ask Lyceum to evaluate cost and delivery quality over the last ten tasks, list agents due for memory cleanup, or find previous API timeout fixes. Both hosts use the same [query guide](../skills/lyceum/references/query.md). These requests start no jobs, perform no cleanup and approve no proposals.

Inventory defaults to the project layer. Search needs lyceum-ctx-tool and covers only authorized, configured sources. Check coverage before interpreting an empty result. Cost and quality can be unknown when samples are missing.

## What is read and sent

| Who | Reads | Sends to |
|---|---|---|
| Installer | The skill folder and its target folder | Nobody |
| Host (your Claude Code or Codex session) | Your request, the specifications you give it, CLI output | The host's model provider |
| Agents of the run | The task file, their persona and memory, project context, the repository | The provider of each agent's runtime |
| Independent reviewer | The requirements, the change, verification results | The provider of the reviewer's runtime |

Without read isolation, agents and reviewers **can also read other projects and credentials on this computer** and send them to those providers. That is what `runtime_access: i-trust-this-host-and-providers-without-read-isolation` accepts, for every project in that Lyceum home. If you do not accept it, do not start a run. `require-read-isolation` is available for [isolated Solo on macOS](specs/37-trusted-environment.md); the skill must not weaken it.

Keep credentials, private paths and unrelated conversation out of the request. The task file is stored in the run's folder under the Lyceum home.

## Solo, Team and consent

Ask Lyceum to complete #123 or give a GitHub issue URL. The host reads the parent, children and acceptance criteria with gh. An explicit mode takes precedence. A self-contained task for one member uses Solo. Cross-role work or independent units in an Epic select Team even with a Solo default. Existing applicable approval is sufficient. Otherwise the host asks for Team consent only.

The lead sends independent tasks separately. When capacity permits, multiple instances of one role work in distinct worktrees. Excess work queues during saturation or cooldown. Overlapping writes and dependent tasks run in sequence. Report concurrency only from observed runs.

For other tasks use the following defaults.

| Case | What happens |
|---|---|
| The project has one member, or `solo.default_agent` | Solo: one agent does the work. |
| You name an agent | Solo with that agent. |
| Several members and no Solo default | This would start the whole Team, with more model calls. The skill asks first and does not start without a yes. |

Consent to Team, to runtime access, and to pushing or opening a pull request are separate. One does not imply another. `agent-lyceum call` is a single analysis: it is not a run and does not appear among the runs on the web page.

Continuing a Team run also requires explicit consent. Only then may the host pass `--allow-team` to `scripts/launch.mjs resume`. The plain CLI has no such resume flag.

## Version compatibility

| Skill | CLI | Release status |
|---|---|---|
| v0.1 Preview | 0.84.0 or later | Pending release |
| v1.0 (now `1.0.0-rc.1`) | The first CLI version with the three features below; its number is not assigned yet | Pending release |

The skill looks at the help of the installed CLI and does not pass options it lacks:

| CLI feature | Without it |
|---|---|
| `run` / `resume --detach --json` | The skill starts the run in the background with a unique name and finds its run ID through `status`. If the result is unclear, it checks again before anything is sent a second time. |
| `delivery` in `status --json` | The skill derives the same states from the existing fields. Missing or unknown evidence never becomes "deliverable". |
| `--preset simple` | The skill points to the normal setup steps. |

## Update

Get the newer version, then run its installer:

```bash
"$NODE" "$SOURCE/scripts/install.mjs" status --host claude
"$NODE" "$SOURCE/scripts/install.mjs" update --host claude
```

The new folder is prepared next to the old one and then swapped in, with rollback on a failed swap. If interrupted between renames, the folder may be absent until the next install, update or removal restores it. If you changed, added or deleted files in the installed folder, the update stops and lists them. Use `--force` only if you agree to move that folder aside. To go back, run `update` from the older version.

Update and removal check the files again after moving them. If the installed folder and a backup both exist and recovery is ambiguous, the installer reports `recovery_conflict` and lists both paths in `error.candidates`. Retries preserve both copies, even with `--force`. Compare them and save copies outside the skills directory before resolving the conflict manually.

Each replacement or removal keeps the entire original folder. Record the absolute path in `data.backup`. Look for `.lyceum-backup-<random>/original` beside the skills directory. Its parent must be writable and on the same filesystem. Each backup takes disk space and survives retries, recovery and `--force`. Programs with files open can still write to the backup. Close all writers, inspect the contents and save any edits you need before manually removing that specific backup.

Updating the skill does not change the Lyceum home, personas, run IDs, review policy or history.

## Go back to the plain CLI

Use the same CLI version that started the run. Runs started by the skill are normal runs. You can use the CLI at any time, with or without the skill, in the same Lyceum home:

```bash
"$NODE" "$CLI" --home "$H" status -p "$P" --task-list
```

Continue only after confirming completion, approval for the follow-up and separate Team consent when applicable. Set `FOLLOWUP` to the absolute path of the private task file.

```bash
"$NODE" "$CLI" --home "$H" resume "${RUN_ID:?set RUN_ID first}" -p "$P" --task-file "$FOLLOWUP"
```

To use an older CLI, read [Downgrading](../README.md#downgrading) first.

## Remove

```bash
"$NODE" "$SOURCE/scripts/install.mjs" remove --host claude
```

Removal moves the original `lyceum` folder to the path in `data.backup`. Moving a modified folder or one installed by another tool requires explicit approval for `--force`. Runs, projects and settings stay.

## Known limits

- The default Codex directory is not confirmed against the official documentation.
- Real use in either host, with real models, has not been accepted yet; see the matrix.
- The web page shows runs of one Lyceum home. Preparation before a run starts, the conversation with the host and the host's own subagents are not shown.
- A symlinked skill folder or skills directory is refused, also with `--force`. Pass the real directory with `--dest`.
- The installer does not install into the Lyceum home: skills there are given to workers.
- The npm package does not contain the skill.
- Windows is not tested.

If a run is missing, check that the command, the web page and the skill use the same Lyceum home (`--home` or `AGENT_LYCEUM_HOME`), the same project, and the right Solo or Team view.
