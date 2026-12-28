# Lyceum Skill

**English** | [繁體中文](lyceum-skill.zh-TW.md)

Use one skill in Codex or Claude Code to hand work to agent-lyceum, find the same task again, follow it and check whether it can be delivered. Example: "Use Lyceum to fix the login problem."

> **Skill 0.1.0 Preview.** The Skill and the npm package have separate versions. Managed updates stay within the installed major version. The [acceptance matrix](lyceum-skill-acceptance.md) records verification gaps, including public npm checks.

## First use and existing data

Supply the task or Epic. The Host detects signed-in runtimes, checks access, verification and Team authorization, creates built-in roles and continues the original request. The project ID uses the physical Git root. Check the prior registration before moving a checkout.

v1 uses only `~/.local/share/agent-lyceum` or a separate `AGENT_LYCEUM_DATA_HOME`. Configuration is optional. History, search and resume cover only records created in v1.

Optional settings live in `~/.config/agent-lyceum/` or `AGENT_LYCEUM_CONFIG_HOME`. The two roots must be disjoint. Legacy environment variables cannot select a data source.

## Install and upgrade from npm

Run these commands from a trusted directory outside the checkout with Node 22 or newer.

```sh
npx agent-lyceum@latest skill install
```

The CLI (`agent-lyceum`) and Skill (`agent-lyceum-skill`) ship separately. Install and update fetch a compatible Skill from the official npm registry and verify its version and SHA-512 digest. Removal does not download the Skill.

For later updates, run `npx agent-lyceum@latest skill update`. Run the following command only to uninstall the Skill.

```sh
npx agent-lyceum@latest skill remove
```

Install detects Codex and Claude Code on PATH without starting them. It installs both when present. Update targets existing installations. Append `--host codex` or `--host claude` to limit either command. Check the CLI version and each Skill version separately. Start a fresh Host session after a manual change.

By default a managed Skill checks the official npm package before an authorized new task, applies a newer stable release of the same major version and reloads the launch script before dispatch. Set `LYCEUM_SKILL_AUTO_UPDATE=0` in the outer Host environment to disable this check, or set it to `1` to enable it again. This setting does not disable CLI resolution. Queries, workers, running work and resume never trigger the Skill update.

For a failed check, keep the existing installation. Inspect local changes or an unrecognized folder before retrying. If another installer is active, wait for it. After interruption, rerun update with the same Host. Offline, the default CLI may also be unavailable. Restore connectivity or configure a trusted CLI. Do not force an overwrite.

## Requirements

- Node 22+ and Git, on macOS or Linux.
- Claude Code or Codex as the host you talk to.
- At least one runtime CLI on your `PATH` and logged in, for the agents that do the work. An independent review needs a second, different runtime.

The skill version is separate from the npm version of `agent-lyceum`.

## Start in a Git project

1. Install from a trusted directory using the command above. Restart the Host and open a conversation in the project. For GitHub issues, sign in to gh with read access.
2. Try “Use Lyceum to complete #123”. The Skill reads the issue and its children and selects a mode. Review the data access risks below before granting first access. No YAML, Persona setup or manual Skill mapping is required.
3. Keep the Run ID from the receipt. Ask “Show progress on the Web”, “Continue the original Run and add a test” or “Check each acceptance criterion”. Check the evidence before delivery.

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

Explicit mode requests take precedence. One specialist can work in Solo. Cross-role work or an Epic with independent assignments uses Team. Existing authorization applies within its scope. Without Team permission the Skill waits for consent before starting. Runtime access, Team, pushing and publishing require separate authorization.

## Verification limits

Web shows Runs in the current Data directory and excludes the outer conversation. For a missing task, check the physical Git root, Data location and Run ID. Keep the directories in place and avoid editing active records.

## Publishing the Skill

Use `pnpm release:skill minor --dry-run` to preview the version locally. From an up-to-date main checkout, `pnpm release:skill minor` dispatches `npm-publish-skill.yml`. The first release uses the checked-in VERSION (0.1.0). Later releases bump the newest stable skill-v tag and stamp the package's VERSION without editing the CLI. Choose `major`, `minor`, `patch`, or an explicit stable version. The CLI selects stable API 1 packages. Managed automatic updates stay on the installed major.

Before first use, verify control of the npm name and configure Trusted Publishing for `agent-lyceum-skill`, this repository, `npm-publish-skill.yml` and environment `npm`. The dedicated workflow checks the Skill, verifies the archive, publishes it and creates a skill-v tag and a non-latest GitHub Release. If npm already holds the target version, only a matching latest tag and identical SHA-512 allow recovery. Confirm the Skill release before running `pnpm release minor` for the CLI. The CLI release checks the Skill's registry integrity against its GitHub Release.
