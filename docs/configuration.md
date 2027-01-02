# Layout

Ask the Lyceum Skill for a task in a Git project. The Skill checks authorization and registers the project. Without read isolation, agents and reviewers can read other projects and credentials and send them to model providers. Review this risk before granting access. Access applies to every project in this Data directory. Team authorization is separate.

Configuration is optional. If you override the roots with `AGENT_LYCEUM_CONFIG_HOME` or `AGENT_LYCEUM_DATA_HOME`, keep the directories disjoint.

```text
~/.config/agent-lyceum/
├── preferences.yaml
├── agents/<agent>/AGENT.md
├── projects/<project-id>/{project.yaml,agents/,skills/}
├── skills/
└── templates/

~/.local/share/agent-lyceum/
├── access.json
├── projects/<project-id>/
│   ├── registration.json
│   ├── runs/<run-id>/
│   ├── memory/
│   ├── task-memory/
│   ├── proposals/
│   ├── shared/
│   └── review-ledger.jsonl
├── worktrees/
└── logs/
```

The registration determines the project directory. Built-in roles prefer the project Persona, then the global Persona, then the packaged default. An explicit `agents` block replaces the preset roster. To adjust concurrency alone, set just this field.

```yaml
# projects/<project-id>/project.yaml
dispatcher:
  max_instances: 4
```


Agent fields: `runtime` (`claude-code`|`codex`|`cursor`; optional when `model` is recognizable: `opus`/`sonnet`/`haiku`/`claude-*` → Claude Code, `gpt-*`/`o3`/`*codex*` → Codex, `grok-*` → Cursor; precedence: project runtime > project model > global runtime > global model), `model`, `effort` (Claude Code: `low`|`medium`|`high`|`xhigh`|`max` via `--effort`; Codex: `minimal`|`low`|`medium`|`high`|`xhigh` via `model_reasoning_effort`; Cursor: **not supported** — do not set `effort`; unset = CLI default for Claude Code and Codex), `agent_md`, `memory.global` / `memory.project`, `resume` (a retry or redo of the same mail may reload its session; default only the lead), `resume_across_mail` (new mail continues the agent's session; default `true`, see [Sessions across mail](#sessions-across-mail-and-the-wake-limit)), `can_message` (`all` or list; default `[lead]`, lead default `all`), `can_edit_agent_md` (default only the lead; a member may still write its own `agents/<name>/AGENT.md`, which does not grant editing anyone else's persona or the repo instructions), `can_ask_user` (may send `type: ask` mail to you and pause the run for an answer; default only the lead), `allow_web` (`none`|`search`|`fetch`; what the agent may use of the web, off unless set; see "Web access" below), `allow_mcp` (list of exact MCP tool names such as `mcp__<server>__<tool>`, Claude Code only; agents run in `dontAsk` mode, so a connected server's tools are denied unless listed; no wildcards, so keep write tools out), `sandbox` (`write`, `network`, `local_binding`, `unix_sockets`; per-agent sandbox allowances, all off unless set; see [Sandbox allowances](#sandbox-allowances)), `ship` (`true` or `{ verify?, timeout_sec? }`; Claude Code **and** Codex wakes get a ship session plus the `internal ship` CLI in the prompt; off by default; see [Ship](#ship-edits-that-stay-only-if-tests-pass)).

Rules checked by `doctor`: ≥ 2 agents (the lead and one member; the template has three), the lead is a listed agent, every agent has a runtime (explicit or inferred from `model`) and an existing `AGENT.md`, `effort` is valid for the agent's runtime (warning if `runtime` contradicts a recognizable `model`), `can_message` targets exist, and memory dirs don't overlap. Settings removed in the zero-config concurrency change (see [Upgrading](upgrading-run-v2.md)) still load and only produce a warning.

### Cursor runtime

Use the Cursor CLI binary `agent` with a **grok-\*** model (a Grok-capable Cursor account). Explicit `runtime: cursor` requires an explicit grok model; `inferRuntime` maps any recognizable `grok-*` `model` to Cursor.

```yaml
# project.yaml (or preferences.yaml)
agents:
  grok-reviewer: { runtime: cursor, model: grok-4.7 }
```

`doctor` probes `agent` like the other runtimes. Resume passes the stored `session_id`; Cursor sessions may be scoped to the config dir (the per-run `workDir`), so resuming across runs is unverified. See [Write scope](write-scope.md) for sandbox and `allow_web` behavior.

A new run reuses a pinned local approval only when the verification commands, their main and pre/post scripts and the committed root `.npmrc` match exactly. Tests, configuration, called scripts and dependencies from the new commit can then run outside the sandbox without another prompt. This grants no install, network, extra write or PR permission. Under the project lock, Core atomically replaces `registration.json` with a new commit-specific approval. `reuse.sourceCommit` is the immediately preceding commit on the registration. The reason, Node and npm versions and dependency status are audit data only. Dispatcher timing and instance limits are allowed. Check the named field if project settings change roles, verification or permissions. Commit or restore a dirty `package.json` before launching. Existing runs keep their original approval.

A project may omit `model` or use the exact string approved for that role under `agents.developer`, `agents.coordinator`, `agents.inspector` or `reviewers.reviewer`. Automatic reuse preserves the saved values even if you remove a model. A new or changed custom model, including one missing from an older approval, requires one explicit renewal. Compare `previousModels` with `models` in the preview (`consent_required`) before approving the full SHA. Differences in `effort`, `agent_md` (including omission of a preset path), runtime, permissions, fallback, review settings or `model_tiers` still block renewal. Version 2 of `registration.json` stores custom models by role in `models` outside the approval digest. Older CLIs reject this field. It is omitted when no custom model is approved.

Concurrency needs no configuration: in a git repo with a commit a run by default branches from the remote's default branch as `agent-lyceum/<run-id>/<lead>` and you stay in the project folder, with each member in its own worktree. The lead uses a worktree instead when the tree is dirty, `HEAD` is not that branch's commit, `HEAD` is already on `agent-lyceum/*`, or another checkout run holds the folder; the base is still that commit, and with no remote base the worktree starts from your local `HEAD`. After the run, `HEAD` stays on the task branch, and a `resume` needs you to still be on `task_branch`. Two projects that share one repo do not share a lock. Otherwise the run works directly in the folder, one agent at a time. See [How a run works](how-it-works.md#several-runs-at-once).

## Default to Solo with multiple members

Keep `team.lead` and the full `agents` roster. Add the following setting under `solo` in `project.yaml`. This example assumes that `agents` includes `fe-member`.

```yaml
solo:
  default_agent: fe-member
```

Tell the Skill if you want a specific mode. An Epic with independent assignments can use Team even with a Solo default.

## Shared model

During managed setup, choose `--developer codex --reviewer codex` (or use `claude-code` twice). Without an explicit reviewer, setup still looks for a second ready runtime. Review requires verification commands. After registration, set the same supported model for all four roles in `preferences.yaml`. These preferences apply across projects.

```yaml
agents:
  developer:   { model: gpt-5 }
  coordinator: { model: gpt-5 }
  inspector:   { model: gpt-5 }
  reviewer:    { model: gpt-5 }
```

Solo starts a fresh read-only session for each review and never resumes the implementation session. A participant in the run cannot review it. Explicit `verify.cross_runtime: true` requires another runtime even after fallback. Team keeps its existing in-run rule. When all members use one runtime, the coordinator can request an inspection, but completion does not require a cross-runtime pass.

## Single-agent projects

For a custom roster of one, set the lead to that member.

```yaml

team:
  lead: fe-member
agents:
  fe-member: {}
```

Ask the Skill for Solo. A cross-runtime review policy still requires an independent reviewer.

For a one-agent project that requires independent review, set `verify.cross_runtime: true` explicitly. A completed delivery with repository changes finishes as `partial` pending a separate read-only review of the delivered revision, even if the verification commands pass. A failed repository check is treated as a change. A delivery with no repository changes can complete. Review it with [`review submit`](commands.md) and a reviewer on another runtime, then check with `review gate`. To give the reviewer project settings, or to define one only for this project, add it under `reviewers:`, not `agents:` (a second `agents:` entry ends the one-agent setup):

```yaml
reviewers:
  code-reviewer:
    model: gpt-5   # or runtime: claude-code, when the implementer runs on codex
```

`review submit` looks a reviewer up in `reviewers:`, then `agents:`, then the global `preferences.yaml`; runs never wake a `reviewers:` entry. Omit the key for Solo tasks that do not require independent review.

### One Skill folder for every runtime

Built-in Skills need no manual mapping. Put optional Skills under `projects/<project-id>/skills/<name>/SKILL.md` or `skills/<name>/SKILL.md` in Config. Selection follows the task and permissions. No symlinks between Hosts are needed.


## Solo pipeline

`solo.pipeline` in `project.yaml` turns a solo run into classify, assemble, implement, review, fix, with the review done by an independent reviewer. It is off by default.

```yaml
solo:
  pipeline:
    enabled: true
    max_review_rounds: 2   # 1 or 2 (default 2)
    reviewer: frontend-reviewer   # required when enabled: the read-only reviewer agent
    common_agent:             # optional
      runtime: codex
      model: gpt-5
      effort: low
```

Upgrade every CLI that reads or writes this project before enabling the pipeline or adding `common_agent`. Older clients treat a ledger containing v2 reviews as corrupt. They can ignore the new `review_reason` field in `state.json`.

All three fields under `common_agent` are optional. The runtime defaults to the one inferred from the model, then to the implementer's runtime. Model and effort otherwise use runtime defaults. Classification supports Codex and Claude Code. Cursor lacks equivalent tool restrictions and falls back to deterministic selection. Omitting the block skips the model call.

Write one `PLAYBOOK.md` each for `investigate`, `fix`, `feature` and `refactor`. The project file at `projects/<project>/playbooks/<name>/PLAYBOOK.md` takes precedence over `<home>/playbooks/<name>/PLAYBOOK.md`. Describe how to choose context in plain language. For example, “For a regression, prefer a persona familiar with the module. Look for prior failures and testing skills. Prefer low for a local change.” If any guideline is missing, classification skips the model and records `unclassified`.

- With it on, a one-agent project with `verify.cross_runtime: true` no longer ends `partial` waiting for review: the run ends `completed` and the pipeline reviews it, so read `review` (`pass`, `exhausted`, `fail`, `skipped`) and `needs_human_review` instead of trusting `completed`. Details: [Solo pipeline](commands.md#solo-pipeline).
- Persona selection uses an optional `agents/<name>/persona.yaml` (`scope`, `keywords`, `skills`); keep keyword lists short, because the score is the fraction of listed keywords found in the task.
- Skills are folders with a `SKILL.md` under `projects/<name>/skills/` or `<Config>/skills/`; a task file (`skills: [a, b]` in its front matter) or a persona (`skills` in `persona.yaml`) asks for them by name. See [commands.md](commands.md#solo-pipeline).

## Wake timeouts

Omit `dispatcher.wake_timeout_sec` or the entire `dispatcher` section in `project.yaml` to give each Run wake, independent Run review and `review submit` attempt 1800 seconds. Each `call`, classification and memory tidy attempt gets 600 seconds. Semantic Skill selection during Runs and reviews also defaults to 600 seconds per attempt.

An explicit nonnegative integer applies to all these operations, including semantic Skill selection, when they use that project. For example, `dispatcher: { wake_timeout_sec: 600 }` also limits Run wakes and reviews to 600 seconds. Setting `0` disables the timer, so a stalled attempt may need manual cancellation. A standalone `call` without a project always gets 600 seconds. Verification uses its own `verify.commands[].timeout_sec`.

With the key omitted, `doctor --resolved` shows `dispatcher.wake_timeout_sec = 600` and `effective.run_and_review_timeout_sec = 1800`, both from `default`. The second key is for display only. With an explicit setting it shows the single shared value and its source in `project.yaml`.

## Parallel instances

A lead can run one member as several instances at once; see [Parallel instances of one member](how-it-works.md#parallel-instances-of-one-member). The only setting is optional:

```yaml
# project.yaml
dispatcher:
  max_instances: 2   # optional, 1–8; unset = 4; 1 = no parallel instances
```

- `max_instances` is the most instances one member can have in a run. It is `1`–`8` (a whole number); anything else fails to load and names `dispatcher.max_instances`. It is not shown by `doctor --resolved` unless you write it. (Spec 23.4, 23.13)
- `max_awake` is how many members (not the lead) may wake in one worktree round. It is `1`–`16`; anything else fails to load and names `dispatcher.max_awake`. Unset means 8. It is not shown by `doctor --resolved` unless you write it. The lead still wakes alone. A run that works in the folder still wakes one agent at a time. People who still have mail wait for the next round.
- `max_optional_bytes` caps only *optional* UTF-8 bytes in the user prompt (issue #211): non-negative integer or `null`; unset/`null` = legacy (include every optional item). The budget counts each optional item’s content plus caller-charged headers/separators (`framingBytes` in `src/context-select.ts`); required items are never dropped. It is not shown by `doctor --resolved` unless you write it. See [Commands — eval wakes](commands.md#eval-wakes). Older binaries refuse a `project.yaml` that contains `dispatcher.max_optional_bytes` ("Unrecognized key"); remove the key before using an older binary.
- `context_providers` opts in environment facts for the wake prompt (issue #213): an array of provider names; `"repository"` (local Git origin), `"workspace"` (effective checkout, HEAD and read-only policy), `"verification_environment"`, `"run_baseline"`, and `"task_references"`. Unset or `[]` = legacy (no resolution; prompts and `wake-metrics.jsonl` rows stay byte-identical — no `contextResolution` field). Unknown names fail to load and name `dispatcher.context_providers`. A resolved fact becomes an optional `<environment_facts>` ContextItem (issue #211); unavailable/ambiguous results are omitted. Credentials in a remote URL are stripped and never injected or logged. When non-empty, each wake metrics row may include `contextResolution` (provider outcome, duration, post-selection fact bytes only — see [Commands — eval wakes](commands.md#eval-wakes)); there is no cache yet (S2). It is not shown by `doctor --resolved` unless you write it. Older binaries refuse a `project.yaml` that contains `dispatcher.context_providers` ("Unrecognized key"); remove the key before using an older binary.

  - `verification_environment` reports up to six local Node packages with their lockfiles and dependency availability. For pnpm it compares the project and installed lockfiles byte for byte. It also reports the agent's working directory and primary runtime's sandbox allowances, plus the dispatcher verification directory, check names and any previous dispatcher result. Recognized package-script commands are shown literally. Other shell commands are represented by their configured names. Runtime capabilities such as loopback and IPC are unprobed.
  - `run_baseline` reports the recorded base ref and commit, the workspace start commit when different, and any pinned review base and head. Each field uses the state already recorded for the run or workspace.
  - `task_references` reports up to eight explicit references from the original user task and latest user follow-up. It recognizes issue keys such as `LT-30591`, `PR #729`, Jira-style issue URLs, GitHub issue and PR URLs, GitHub file URLs pinned to a full commit ID, and full Lyceum run IDs. For an explicitly cited finished run in the same project, it also shows the recorded outcome, result commit, and last dispatcher verification when present. URLs are references only.

  All providers use local reads. The lead also receives the current cross-runtime review blocker after changes are integrated, outside the optional byte budget.

- The effective cap is 1 whatever you set when the run is not in worktree mode (see [How a run works](how-it-works.md#several-runs-at-once)), for the lead, for a solo run, for a run that uses the legacy mailbox layout, and for a member whose name is not a valid branch name. Two cases lower the cap instead of setting it to 1: a configured agent whose name an instance would get (see Names), and, in a given run, an instance that could write the member's shared memory (below). Instances are checked from 2 upward and the cap stops just before the first one that collides or conflicts (cap `k-1`). (`instanceCap` in `src/instances.ts`)
- **Mixed versions:** older binaries reject a `project.yaml` that contains `dispatcher.max_instances` ("Unrecognized key"), like any new key, and cannot see a run that has used instances (state `schema_version: 3`); see [Upgrading](upgrading-run-v2.md#parallel-instances-run-state-v3). If you switch between versions, leave the key out (the default is 4). (23.4, 23.10)
- **Memory paths:** a member's `memory.global` / `memory.project` must not be inside, or contain, the run data folders (`task-memory/`, `runs/`, `worktrees/`, the repo's git dir), because the member's other instances write there. The cap drops only in a run where the shared memory actually overlaps a writable path of that instance (its worktree, git dir or run folders): the check is made per run and per instance, and a conflicting instance is not opened (cap `k-1`). `doctor` checks more broadly and its warning is advisory: a certain conflict (the memory contains a folder) is worded "runs one task at a time", a memory inside one of those folders is worded "may prevent extra instances for some runs". A run that already has instances is refused by `resume` if one of them would now be able to write the shared memory. Other `doctor` lines about instances (all under the subject `instances`): a warning when you wrote `max_instances` above 1 but runs here take turns in the checkout; an info line when a member's name is not a valid branch name; for a member on Codex without an OS sandbox, an info line (a warning if you wrote `max_instances`) saying that only the member itself writes its memory and its other instances are only told not to. (`src/instance-containment.ts`, `src/instances.ts`, `src/doctor-instances.ts`)
- **Names:** a configured agent named like an instance (`frontend--2` when `frontend` is also a role) limits `frontend` to fewer instances and gets a `doctor` warning that names the colliding agent. (`src/doctor-instances.ts`)

### Lead AGENT.md guidance for parallel tasks

When the feature is available the harness adds a `## Parallel tasks` section to the lead's system prompt. `init` also puts a short rule into the lead persona it creates. It does not change existing `AGENT.md` files: the text the harness adds is `PARALLEL_SECTION` in `src/prompt.ts`, and the line `init` writes is `LEAD_PARALLEL_HINT` in `src/scaffold.ts`. To give your own lead a similar rule, the section below is an example you can adapt (a shorter paraphrase, not the exact harness text). (23.12)

```markdown
## Parallel tasks
- Mark a task `parallel: true` only when it is independent of the other open tasks and changes different files.
- Before sending tasks you want in parallel, list in each task's `## Scope` the files it will touch. If two lists overlap, do not mark them parallel.
- Work on shared components, types, routes, configuration or design tokens goes first, alone and without the flag; send the dependent tasks after it is integrated.
- Send each parallel task as its own new `task` (not a reply). Instance 1 keeps the member's name; the others are `<member>--2`, `<member>--3`.
- Send revisions as a reply (`reply_to`) to the mail of the instance that did the work. An instance whose work is blocked takes no new task until that work is in the repo: reply to the failure about it to redo it.
- After parallel work is back, have one member type-check and test the combined result before you send `done`.
```

## Sandbox allowances

Per-agent opt-in widening of the OS sandbox. Everything is off unless set; an agent without `sandbox` gets exactly the settings it got before. Design: [spec 25](specs/25-sandbox-allowances.md). Spec 25 is implemented in 0.28.0; end-to-end effects marked "unverified" have not been tested.

```yaml
# project.yaml (or preferences.yaml)
agents:
  fe-member:
    sandbox:
      write: [~/.cache/foo, /tmp/bar]        # extra paths outside the repo this agent may write
      network: [registry.npmjs.org]          # hosts Bash may reach
      local_binding: true                    # bind ports / accept connections locally
      unix_sockets: [/private/tmp/tsx-501]   # Unix sockets under this path (bind and connect)
```

All four keys are optional; `[]` and `false` mean the same as leaving them out. Unknown keys under `sandbox` are a config error. A `sandbox` in `project.yaml` replaces the one in `preferences.yaml` as a whole; keys are not merged, so a project can narrow what the team file allows. The lead is treated like any other agent.

**Path rules** (`write` and `unix_sockets`):

- `~` is expanded. `$TMPDIR` and other environment variables are **not** expanded: resolve it yourself, for example `printf '%s\n' "$TMPDIR/tsx-$(id -u)"`, and paste the absolute result.
- The path must be absolute after `~` expansion; relative paths are refused.
- Pattern characters `* ? [ ] { } ( ) !`, backslashes and control characters are refused.
- A path may not equal, sit inside, or contain a protected path. Banned (from `protectedPathsFor`, `src/sandbox-invocation.ts`): the agent-lyceum config home and the repo (including your own memory), every agent's `AGENT.md`, memory folder, inbox and outbox, `COMMON.md` and other shared context files, the repo's `CLAUDE.md`/`AGENTS.md`, the records folder, `~/.claude`, `$CODEX_HOME` (`~/.codex` if unset), and any ancestor of these such as `~`. At invocation time the check also covers the run's folder, the worktrees root, other agents' worktrees and git dirs, the git common dir, and the agent's write-protected paths. The error names the key, the index and the protected path. The same check runs before every invocation on the real paths (symlinks resolved).
- **Refusal.** A refused invocation never starts the runtime. It logs a `sandbox-refused` event (`agent`, `runtime`, `reason`, and `path` when there is one) and returns a `config` failure: no retry, no backoff, no switch to a backup. In a run, the refused wake still counts as a round and the run ends as `agent_failed` (`lead_failed` if the lead was refused), with the reason in the run's failure record (`state.failure.error`); the lead is not woken. `call` runs the same checks, prints `sandbox` and `sandbox-refused` events as JSON lines on stderr, and a refusal exits non-zero (`Call failed: …`, `src/cli.ts:607`).
- A path that does not exist yet is allowed (`doctor` prints an info line); agent-lyceum does not create it.

`network` takes dotted host names such as `registry.npmjs.org` (lower-cased; one leading `*.` allowed; no scheme, port, path, IP or bare `*`; single-label hosts such as `localhost` are rejected, `DOMAIN_RE` in `src/schema.ts`). Whether Claude accepts `*.` is unverified.

**What each runtime gets:**

| Key | Claude Code | Codex | Cursor |
|---|---|---|---|
| `write` | added to the `Edit` rules, sandbox `allowWrite` and `--add-dir` | added to `sandbox_workspace_write.writable_roots`, and to the permission profile when there is one | added as `Write(...)` rules in the per-wake `cli-config.json` (`CURSOR_CONFIG_DIR`) with `--sandbox enabled`; paths outside `--workspace` also get `--add-dir` |
| `network` | `sandbox.network.allowedDomains` (per domain) | macOS: permission profile, per domain. Elsewhere any domain turns on `network_access=true`: **all hosts**, not only the ones listed; `doctor` warns | **not applied** (no network setting is emitted yet; `doctor` says "not applied by cursor") |
| `local_binding` | `sandbox.network.allowLocalBinding: true` | macOS: permission profile. Elsewhere not applied; `doctor` warns | not applied; `doctor` warns |
| `unix_sockets` | `sandbox.network.allowUnixSockets` | not applied; `doctor` warns | not applied; `doctor` warns |

**Codex permission profile (macOS).** With `network` or `local_binding` set, Codex gets a profile named `agent-lyceum` through `-c` flags for that invocation only; your `config.toml` is not changed. It extends `:workspace`, so `.git`, `.codex` and `.agents` stay read-only. Verified on codex-cli 0.179.0, new and resumed sessions:

- It replaces a `sandbox_mode` in your `config.toml`, `danger-full-access` included.
- Domains are enforced by Codex's `network_proxy` feature, which Codex marks experimental. With `local_binding` alone no outside host is reachable.
- **A command that reaches a host outside the list through the proxy is stopped as a whole**, a dev server included; the request does not just fail. List the hosts the command needs.
- `sandbox_mode="workspace-write"` is passed as well, meant as the floor for a Codex without profiles: it would open nothing extra (not tested on an older version).

A wake-up that runs with a policy override (such as the memory tidy) gets none of the allowances. With no OS sandbox (Windows, Linux without `bwrap`): Claude's `write` only widens the `Edit` tool rules and Bash can bypass them, the other keys have no effect; Codex is prompt-only, so no allowance is enforced. `doctor` says so per agent. What each key really allows is in [Write scope](write-scope.md#sandbox-allowances).

`doctor` lists the requested allowances per agent (`writes outside repo`, `network`, `local_binding`, `unix_sockets`, with whether the runtime applies them) and the warnings above; `doctor --resolved` shows `agents.<name>.sandbox` only for agents that set it. It shows what agent-lyceum generates, not the merged policy the runtime computes (a user-level Claude `settings.json` may add to it; unverified). Each wake-up with allowances writes a `sandbox` event to the run log, requested and applied values side by side.

## Chromium screenshots

Set this top-level option in the project's `project.yaml` to enable captures. It defaults to off.

```yaml
screenshots: true
```

On macOS, install Playwright Chromium Headless Shell with a trusted host installation of `playwright install chromium --only-shell` in the default account cache (`~/Library/Caches/ms-playwright`). Keep this cache outside worker write grants. The host selects the newest complete native shell build at its fixed path. It ignores browser path overrides and never launches desktop Chrome. Run `doctor` on the host. With screenshots enabled, `doctor` launches the same fixed browser on a small offline page and checks the PNG. A missing browser, a sandbox or launch failure, an invalid image or a 60-second timeout leaves visual checks **unverified**. The probe tests rendering only. In a source checkout, run `LYCEUM_TEST_CHROMIUM=1 npm test -- test/screenshots.test.ts` on the host to exercise a data page and both Solo and Team sessions with simulated workers. All three require real rendering and log PNG dimensions and a pixel that depends on the page having an opaque origin and no local storage access.

Writable Claude Code wakes in Solo and Team runs receive a fresh request path and result path. Codex and Cursor cannot request captures. Read-only reviews and standalone calls cannot launch the browser. No worker command is exempted from sandboxing.

1. Prepare a self-contained UTF-8 HTML page inside the worker sandbox. Fetch and inline any styles, scripts, fonts and images there, under the existing project network rules. Chromium renders offline, including subresources and redirects. Live URLs, local file paths and extra browser arguments are unsupported. Use only non-sensitive content. The HTML is present in the request. The host sends it as a data URL over a private DevTools pipe, waits for the matching page load, then requests the PNG over the same pipe. No debugging port is opened.
2. Write JSON like `{"html":"<p>Example</p>","width":390,"height":844}` to a temporary file in the indicated outbox, then rename it to the request path. Replace `N` in both paths with the same number from 1 to 6, in order. The maximum HTML size is 96 KiB, the total JSON limit is 256 KiB and each dimension must be an integer from 100 to 4096 pixels.
3. Wait up to 75 seconds for the result before sending another request or ending the wake. Inspect the PNG named by `png` and cite its path and how the page was prepared. On `unverified: true` report the error. A missing response or an incomplete page also leaves the relevant criterion unverified.

Each capture uses a fresh temporary browser profile. The dispatcher stores images and JSON receipts (including dimensions and the HTML SHA-256 on success) under the run's `screenshots/` directory, outside the Git checkout. Independent review receives the directory for inspection. Reviewers should check that each image corresponds to the current change. A worker-supplied page can be stale or synthetic.

## Ship (edits that stay only if tests pass)

A per-agent wake path through this package's **CLI** (`internal ship` — not Turnpack or an external MCP): multi-file search/replace, verify, byte-exact rollback on failure. Shared by Claude Code, Codex and Cursor. Does not change mail, the dispatcher, or the `done` contract; complements project-level `verify` (after the lead's `done`). Design: [spec](superpowers/specs/2026-11-15-agent-ship-design.md).

```yaml
# project.yaml
agents:
  fe-member:
    ship: { verify: "npm test -w web", timeout_sec: 120 }   # Claude Code, Codex or Cursor
```

- **Off by default.** Set `ship: true` or `{ verify: … }`. At least one verify command must resolve: `ship.verify` (one command), otherwise the **whole** `project.verify.commands` chain. If neither exists, no session is written, the agent is not offered ship, and `validate` / `doctor` warn about it.
- **All runtimes (Claude Code, Codex, Cursor):** the wake writes `ship-session.json` (root / verify `commands` / deny) and puts the **full CLI command** in the system prompt; the agent runs it via Bash (or equivalent) with `edits` JSON on stdin only.
- **Fixed verify:** only the session commands run, in order, and stop at the first failure (the result names the failing command); the request body must not supply another verify. They run in the agent's shell environment (same class of risk as built-in Bash).
- **Timeouts:** with the project chain, each command uses its own `timeout_sec`; `ship.verify` is a single command that uses `ship.timeout_sec` (default 120). If `ship.timeout_sec` is set it overrides every command's timeout. The prompt tells the agent the total maximum verify time so it can set its shell tool timeout above it.
- **Interruption:** on SIGINT / SIGTERM / SIGHUP the CLI cancels verify and restores every file, then exits 1. SIGKILL cannot be caught, so a hard kill can leave edited files behind.
- **Paths:** relative to the work directory only; `writePolicy.deny` is enforced; symlinks and `.git` are refused. Paths that differ only in letter case are rejected together (they may be one file on a case-insensitive filesystem), and `.git` / deny matching ignores case.
- **File mode:** the original permission bits are kept on success and on rollback. Files are replaced by writing a temp file and renaming it over the original, so hard links to the file and its owner are not preserved.
- **Not mandatory:** the agent may still use built-in Edit; the prompt recommends the ship CLI for multi-file or must-pass-tests changes.
- Policy wakes (e.g. `tidy`) do not write a ship session.

## Fallback models

When a model keeps failing for a temporary reason, a run can switch to a backup instead of stopping; see [When a wake-up fails](how-it-works.md#when-a-wake-up-fails). Backups are an ordered list, `fallback`, of entries with these fields:

- `model`, `runtime`, `effort`, all optional, but an entry needs `model` or `runtime`. A missing `runtime` is inferred from `model` (same rule as for agents), and if that finds nothing, the agent's own runtime is used. A runtime without a `model` means that runtime's default model. `effort` must be valid for the entry's runtime. An entry without `effort` runs at its runtime's CLI default: the primary's `effort` is not inherited.

Where to write it, from the strongest to the weakest:

1. `agents.<name>.fallback` in `project.yaml`;
2. `fallback` of the agent in `preferences.yaml`;
3. `dispatcher.fallback` in `project.yaml`, shared by every agent that has none of its own;
4. nothing: the agent has no backup.

`fallback: []` on an agent means no backup, even when `dispatcher.fallback` is set. `dispatcher.fallback_cooldown_sec` (default `300`) is how long a model that hit `rate_limit` or `quota` is skipped in this run; `0` means it is never cooled down.

```yaml
# project.yaml
dispatcher:
  fallback_cooldown_sec: 300
  fallback:                                   # backups for every agent without its own
    - { model: sonnet }                       # runtime inferred: claude-code
    - { runtime: codex, model: gpt-5, effort: high }
agents:
  reviewer: { fallback: [] }                  # this one never switches
  pm:       { fallback: [{ runtime: claude-code, model: haiku }] }
```

Config fails to load (`doctor` and `run` report an error) when:

- an entry has neither `model` nor `runtime`, or its runtime cannot be worked out;
- an entry's `effort` is not valid for its runtime;
- an entry is the same runtime and model as the agent's own, for the agent's own list. A shared `dispatcher.fallback` that contains an agent's own model is not an error: that entry is skipped for that agent;
- the backup would protect less than the primary: for memory, `AGENT.md`, other agents' context, the handoff notes or the repo's `CLAUDE.md`/`AGENTS.md`, the backup's enforcement is `prompt-only` where the primary's is stronger. For example, without an OS sandbox `claude-code` falls back to tool rules, but a `codex` backup would be prompt-only, so that switch is refused. See [Write scope](write-scope.md).
- the backup would be allowed more than the primary through `sandbox`: only what the runtime and platform actually apply counts, compared as `network` (none < domains < all), `local_binding` (off < on) and `unix_sockets` (off < on). For example a `claude-code` primary with `network: [registry.npmjs.org]` and a `codex` backup is accepted on macOS, where both apply it per domain, and refused elsewhere, because Codex would reach all hosts. The chain is re-checked before every invocation. See [Sandbox allowances](#sandbox-allowances).

`doctor --resolved` shows the effective chain and where it came from once any agent has one.

## Model tiers

An agent's `model` can be a ceiling instead of a fixed choice: the lead marks a task `tier: low|mid|high` and the dispatcher wakes the member on a cheaper model of the same runtime, never above its `model`. See [Model tiers per task](how-it-works.md#model-tiers-per-task) for how a tier is chosen and applied. (Spec 24.1)

```yaml
# preferences.yaml (global) or projects/<name>/project.yaml
model_tiers:
  claude-code: [claude-haiku-5-5, claude-sonnet-5-5, claude-opus-5-5]   # lowest → highest
  codex: [gpt-6.1-mini, gpt-6.1-sol]
agents:
  node-engineer: { model: claude-opus-5-5 }    # tiers: haiku, sonnet, opus
  docs-writer:   { model: claude-sonnet-5-5 }  # tiers: haiku, sonnet (ceiling = sonnet)
  cli-reviewer:  { model: gpt-6.1-sol }        # tiers: gpt-6.1-mini, gpt-6.1-sol
```

- **Where and merging:** `model_tiers` is a top-level key with one list per runtime (`claude-code`, `codex`), ordered lowest to highest. It may be written in `preferences.yaml` and in `project.yaml`. For each runtime the project's list replaces the team's whole; `model_tiers: { codex: [] }` in `project.yaml` turns the Codex ladder off for that project. (24.2 D-01, 24.3)
- **`model` is the ceiling:** an agent can use the ladder entries from the lowest up to and including its `model`; anything above is never used. The `model` must be on its runtime's ladder. An agent without a `model`, or whose `model` is the lowest entry, has nothing to lower and runs as before. (D-02, 24.3.3)
- **Runtimes stay apart:** an agent only moves on the ladder of its own runtime. A reviewer on the other runtime than the member it reviews is unaffected; tiers never switch runtime. `effort` is not tiered: the agent's setting is used at every tier. (24.1, D-09)
- **Mapping:** with `n` usable entries `A` (lowest first, `A[n-1]` = the ceiling), `low` = `A[0]`, `high` = `A[n-1]`, `mid` = `A[floor(n/2)]`, so `mid` rounds up when `n` is even. (D-03, 24.4)

  | usable entries | `low` | `mid` | `high` |
  |---|---|---|---|
  | 1 | 1st | 1st | 1st (no tiers apply) |
  | 2 | 1st | 2nd | 2nd |
  | 3 | 1st | 2nd | 3rd |

- **Suggestion:** when `verify` is not set and the project has a `package.json` with a `typecheck` (or `type-check`), `lint` or `test` script, `doctor` prints a ready-to-paste `verify:` block for them. It lists the same commands as the preset and leaves out empty and `no test specified` scripts.
- **Off by default:** no ladder, or a task without `tier`, means the member's own `model`, exactly as before. The lead's own model is never tiered. (24.1)

Config fails to load (`doctor` and `run` report an error) when: (24.3.4)

- a ladder entry is not a model of that runtime (`model_tiers.<rt>[<i>]: "<m>" is not a <rt> model ...`);
- a ladder lists the same model twice;
- an agent's `model` is not on its runtime's ladder (`Agent "<a>": model "<m>" is not on model_tiers.<rt> ...`). Add it to the ladder, or set `model_tiers.<rt>: []` in `project.yaml`.

`doctor` warns when an agent has no `model` (the ladder does not apply to it), and when no member can run below its `model` (tiers have no effect).

`doctor --resolved` lists `model_tiers.<runtime>` with the file it came from, and `agents.<name>.model_tiers` (the entries that agent can use). Neither line appears when no ladder is set. (24.9)


**Lead guidance:** when at least one member can run below its `model`, the harness adds a `## Task tiers` section to the lead's system prompt; without a ladder the prompt is unchanged. A resumed Claude lead may keep its old system prompt, so a ladder added mid-run may not reach it (unverified). (24.10)

## Tidy model

Every tidy wake ignores the agent's own `model`, tier ladder and fallback chain: `tidy` (incl. the web button), proposals review, from-pr, and `run --tidy`. They run on the `tidy` setting, each field optional:

```yaml
# preferences.yaml (global) or projects/<name>/project.yaml; project.yaml wins per field
tidy:
  runtime: claude-code        # default: the agent's own runtime
  model: claude-sonnet-5-5    # default: the runtime's own CLI default model
  effort: low                 # default: the agent's effort, or none when `runtime` differs from the agent's
```

There is no fallback: when that runtime is out of quota, the wake fails (a memory tidy restores the memory). Older binaries refuse a config with `tidy`.

## Verify

`verify` makes the dispatcher run your commands before it accepts a lead's `done` with `outcome: completed`. It is a `project.yaml` key only. See [How a run works](how-it-works.md#verifying-a-completed-done) for the flow. (Spec 27.4)

```yaml
# projects/<name>/project.yaml
verify:
  max_rejections: 2          # optional, 0-5, default 2
  commands:
    - { name: typecheck, run: "npm run typecheck" }
    - { name: test,      run: "npm test", timeout_sec: 900 }
```

- **Off by default:** `verify` absent, or `commands: []` without `bind_task: true`, is off; one command or more turns it on. Nothing runs and nothing changes for a project without it.
- **`bind_task`:** default off. When true, every check the task names in `## Verification` must already be a `commands[].run`. A check is either a bullet that is only one command in backticks, or a non-empty line inside a fence whose opening line is ` ``` ` or ` ```lang ` (for example ` ```bash `). A backtick inside a sentence does not count. A mismatch does not send the done back, does not use a `done` rejection, and does not change the outcome: the run notes it at the start. The dispatcher does not run text taken from the task. `bind_task: true` with an empty `commands` list is kept (so the mismatch can be reported) and `doctor` errors instead of printing the "about to run N commands" warning. When `commands` is not empty, that warning stays.
- **`cross_runtime`:** in a multi-agent project, the gate defaults to on and applies when an eligible teammate can give a cross-runtime `verdict: pass`. Set `false` to turn it off. In a [single-agent project](#single-agent-projects), setting `true` explicitly requires external review for repository changes.

A mixed-runtime solo run with repository changes ends as `partial` while an external review is pending. A solo delivery with no repository changes can complete. A task file can include quoted full commit IDs in frontmatter as `review_base` and `review_head` to pin a review range. A solo task with a pinned range runs read-only. The range is kept across retries, fallback and resume. A follow-up can supply a new range. A reviewer reply carrying a verdict for a pinned range must include the matching `review_head` to meet the gate. For a solo review, put `verdict` and `review_head` in the final `done` report.
- **`max_rejections`:** integer 0-5, default 2. How many times a failed verification sends the `done` back to the lead before the run is accepted as `partial`. `0` accepts as `partial` at once. The limit can end early: when a `done` fails exactly as the previously rejected one did and the lead's worktree has not changed, it is accepted as `partial` without using another rejection (see [How a run works](how-it-works.md#verifying-a-completed-done)). (Spec 28)
- **`commands[].name`:** lowercase letters, digits and `-`, unique within the list. It names the log file and appears in messages.
- **`commands[].run`:** one string, run with `sh -c` (macOS/Linux only).
- **`commands[].timeout_sec`:** integer 0–7200, default 0 (no time limit). On timeout the command's process group is stopped (SIGTERM, then SIGKILL) and the command counts as failed.
- Any other key under `verify` or a command is a load error that names the key. Only you write `project.yaml`; `verify` is not accepted in `preferences.yaml`.
- `project.yaml` is read when the run starts; editing `verify` during a run does not change that run.

**Security: read this before you turn it on.** These commands run **outside the agent sandbox, with your permissions and your unfiltered environment** (the dispatcher's env is passed on as is), and they run code the agents wrote: `npm test` executes the tests and build scripts any member just changed. Anything your account can do, that code can do, including editing `project.yaml` (`verify` itself) and `runs/`. Consequences:

- Exit code 0 does not prove the tests ran: an agent may have changed `package.json` so that `test` is `exit 0`.
- It is not isolation. With a lead worktree the command's working directory is that worktree, but it can still write anywhere you can. **Without worktrees (a non-git folder, or a repo with no commit) the commands run in `project.dir`, your real working directory.**
- Files a command creates that git does not ignore end up in the lead's commit.
- `doctor` lists every command and warns about this. The sandbox levels `doctor` reports and `dispatcher.strict` do not cover this path.
- Spec 14.2-9 ("the lead has no unrestricted shell") no longer holds for a project that sets `verify`.
- Running the commands inside an OS sandbox is not built.

**Measured** with fake commands in `test/verify.test.ts` (no real `claude` or `codex`, no real project):

- A verify command that appends to a protected file (the test uses `COMMON.md`) is kept: the guard does not detect it and does not restore it (`test/verify.test.ts:424`). `project.yaml` is not in the guard's list at all (spec 27.8).
- Output above 1 MiB: the log in `runs/<run-id>/verify/` keeps the last 1 MiB and starts with a line `[agent-lyceum: output truncated; ...]` (`:114`).
- CRLF output is written to the log as it came (`\r\n`); the (at most) 4 KB tail put in the mail to the lead has `\r\n` turned into `\n` (`:103`; `src/verify.ts:153`).

Not tested: a real `claude`/`codex` lead, a real project, and whether two runs of one project that both verify interfere (spec 27.11).

`doctor` prints a `verify` warning with each command, its timeout and the rejection limit, only when `verify` is set. `status` (text) adds a line with the last verification; `status --json` is unchanged.


## Saving tokens

Each wake-up re-reads the agent's whole context, so the number of wake-ups is the main cost of a run. The user measured this over 3 runs: about 156k output tokens against about 12.5M cache-read tokens, with each wake-up re-reading roughly 300k tokens of context. In one run, 6 of 13 rounds were lead re-dispatch or receive wakes, and for a one-line change the code review, docs review, QA and QA review ran; QA plus its review (about 14.6k output tokens) cost twice the implementation. These are one user's measurements, not a benchmark.

### Lead prompt rules

The lead's prompt has a lead-only `## Keeping wake-ups few` section. In summary, it tells the lead to:

- send all independent work in the same wake-up (for example an implementation and its matching docs), and decide once when the replies are back;
- skip the QA layer (the verification role and its reviewer) for a small fix: a few lines, a reproduction test that failed before and passes after, and an approving code review. Send QA for large, cross-module or user-visible changes;
- use the most capable (most expensive) model only at three moments: before the plan is final, when the same error shows up a second time, and before `done`.

These are prompt rules. Whether models follow them is not measured. The dispatcher does not hold wake-ups back: it still wakes the lead for each reply that arrives alone. Replies that are waiting together are handed to the lead in one wake-up, limited by the 64 KiB body budget (`MAIL_BATCH_LIMIT`) and at most 20 messages (`LEAD_REPLY_CAP`); one that would show none of its body stays unread. Other agents still take at most 5 same-thread replies (`LEAD_BATCH_LIMIT`), all in `src/prompt.ts`, so the saving comes from fewer mails, not from the dispatcher delaying wake-ups.

### Choosing models per role

Models are set in your own `preferences.yaml` or `project.yaml`; the repo does not change your config. The aliases `opus`, `sonnet` and `haiku` are accepted and infer the `claude-code` runtime (`inferRuntime` in `src/schema.ts`). The Claude CLI resolves an alias to a concrete model, which depends on your provider and CLI version (on the Anthropic API `haiku` is Haiku 5.5, `claude-haiku-5-5`; see [Model aliases](https://code.claude.com/docs/en/model-config#model-aliases)); write the full model ID if you need a fixed one.

```yaml
# preferences.yaml (or agents: in project.yaml)
agents:
  tech-lead:      { runtime: claude-code, model: opus }
  cli-architect:  { runtime: claude-code, model: opus }
  node-engineer:  { runtime: claude-code, model: sonnet }
  code-explorer:  { runtime: claude-code, model: haiku }   # read-only search
```

A cheaper search model may miss things. Keep the role's reviewer when its answer drives a decision.

For Codex, keep reviewers on the other runtime (`codex`) and search and implementation on Claude. No cheap Codex model id is verified here, so leave Codex on its CLI default and use the existing [`fallback`](#fallback-models) chain unchanged.

### When you do not need the whole team

Cost is counted in wake-ups, and a team run is multi-agent from the start (in one user's run of 65 wake-ups the lead took 27). Solo mode already exists. Ask four questions about the task:

1. Do you need maker-checker review on the other runtime?
2. Can the work be split into independent, parallel parts?
3. Does it need different expertise?
4. Would a single agent run out of context?

If all four answers are "no", give the task to one member with `run --agent <name>` (see [run](commands.md#run), the `--agent` option); outside any project use [call](commands.md#call).

This is a rule of thumb adapted for this project. It is not copied from the "Graph Engineering" article's rule ("answer no to any question: keep a single loop"): the questions differ, and so does the rule (here solo only when all four are "no"). Its effect on cost and quality is not measured, so there is no guarantee and no saving percentage. In this project the first question is usually "yes", because cross-runtime review is deliberate.

### Sessions across mail and the wake limit

With `agents.<name>.resume_across_mail` (default `true`, in `preferences.yaml` or `project.yaml`; the project wins) the next mail continues the agent's session instead of starting a new one. Every wake-up is still a new process.

- **Who:** the lead (also the agent of a solo run) and members whose dispatch may edit the repo, on Claude Code or Codex. A review or another `read_only` dispatch, a role that is a reviewer, an isolated run and Cursor always start fresh.
- **`resume` is separate:** it only decides whether a retry or redo of the same mail loads a session. `resume: false` does not turn `resume_across_mail` off.
- **Handoff at 60%:** when the last model call left the session at 60% of the model's context window or more, the turn finishes and the next mail starts a new session. Its prompt gets the task and follow-ups, the user's answers to the agent's questions, the checklist, handled and waiting mail, changed files and the agent's own reports; a solo pipeline run adds the last progress note of its checkpoint. A session is also handed over when the model (also through a tier) or working folder changes and when the runtime cannot continue it.
- **Plain fresh session:** when the context use or window is unknown, when the memory grants changed, when it saw memory of a persona that is no longer selected, or when knowledge shown earlier is gone from its file. The reason is in `log.jsonl` (`session_fresh`, `session_handoff`). If a required handoff document is missing, unreadable or a symbolic link, the dispatch stops before calling the model. Restore the document and resume the same run. See `handoff_failed`.
- **Wake limit:** 2 dispatches per agent and run (counted again after a human follow-up) for an agent with `resume_across_mail: false`, and for the implementation work of a member that cannot continue a session (Cursor, isolated runs). Retries, fallbacks, redos and resumes of one dispatch count once. At the third the run stops as `wake_limit` with outcome `blocked`, and the mail stays unread. Allow more with `resume <run> --allow-wakes <agent>=<n> --reason "<why>"`; the exception is kept in the run. Everything else has no such limit and is bounded by `max_rounds`: work that continues its session, reviews and other read-only dispatches, and the lead on any runtime.

Continuing is not always cheaper: every model call reads the whole session again, so an agent whose mails are unrelated may cost less with `resume_across_mail: false` (which brings the wake limit back).

### What max_rounds limits

`dispatcher.max_rounds` caps wake-up attempts, retries and fallback attempts included: `state.rounds` is incremented once per invoke attempt (`const round = ++state.rounds;` in `src/run-session.ts`) and checked before each attempt and before each batch. It can be used to bound how much work a run does.

It is not a token or money budget and guarantees no spending cap: the cost of a wake-up varies with the model, retries, output length and cache hits. The ~300k-token figure above is one user's measurement, not a benchmark.

- At the limit the run ends `partial` ("Stopped at the round limit before the lead sent done.", `src/run-outcome.ts`), and [`resume`](commands.md#resume) refuses until you give this run a higher total with `--max-rounds` (`src/cli.ts`). After a reopen the limit counts from the reopen; see `resume` in the same page.
- For longer tasks, ask the Skill to continue the original Run ID and explain any change to the round limit.
- The default is `0`, which means no limit (`src/schema.ts`; validated as an integer of at least 0).

### Not done

- `claude --advisor`: `claude --help` of the local claude 2.1.310 lists no such flag.
- "JEV": not found in the repo or the CLI, so it cannot be verified.

## Worktree installation approval

A writable Solo run can request a separate grant in the project's Data directory, `dependency-install.json`. It binds the registered checkout, manager (npm or pnpm), exact version, registry (`https://registry.npmjs.org/`) and relative directories such as `.` and `web`. Inspect the request with `status --dependencies` before approving. A verification pin or runtime consent grants no installation rights. A changed manager, version or expanded scope requires a new grant.

Use independent npm v2/v3 or pnpm v9 lockfiles and Git-ignored, untracked, unlinked `node_modules`. Custom registry configuration, workspaces with shared lockfiles, non-registry sources, Yarn and Bun are unsupported. Installation stages a private copy of the inputs with lifecycle scripts disabled. Only the resulting modules and explicitly approved lock updates go into the run worktree. The run's `install.jsonl` records fixed argument arrays, exit codes and elapsed milliseconds. An incomplete installation is retried on resume.

An explicit `packageManager` pin is part of the grant. Keep the full Corepack hash suffix. A hashed install needs the matching Corepack cache entry on the host. Corepack downloads are disabled. Changing the policy, pin, registry or directory scope invalidates a pending plan. A shared-lock child can be reviewed without installing there. Automatic installation requires an independent supported lock at the actual install root.

The run saves proposals and per-directory progress in `dependency-progress.json`. Directories marked `pending` or `installing` still need installation. For older `manual` and `checking` records, resume checks the grant, inputs, lock, links and saved package identities before repeating preflight. Old diagnostics cannot establish success or trigger a reinstall over a manual repair.

1. **Installed** means the manager succeeded, the manifest and lock agree, and the managed worktree passed dependency preflight. Required tools and entries come only from #543 or an approved preflight. The installer does not traverse the installed dependency graph or infer script requirements from package names, entry declarations or native file formats.
2. **Verified** covers only approved commands that actually passed for the given versions and inputs. Without verification, untested behavior stays **unknown**. Installation never loads packages or runs extra probes.
3. A failed authorized verification can identify a missing package-local tool or module. The dispatcher checks the installed entry, physical path, package version and lock before reporting a gap. The check matches pnpm peer directories against the exact lock snapshot and resolves root `exports` in Node condition order. Ambiguous errors and paths it cannot corroborate, such as a destructured `join(...)` or `__dirname + "/bin/tool"`, follow ordinary verification handling. No new commands are inferred from output.

For a confirmed gap, repair the named relative file in the same locked installation, then resume the original run. The pending report stays in place. Repeated resumes while the file is absent spend no verification retries. After repair, the approved checks run again from the beginning. Ordinary failures still count toward the rejection limit. Changed inputs require reassessment. A review-only `recheck` cannot authorize installation or verification.
