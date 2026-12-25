# Interface for hosts

Use the trusted Host paths and clean environment in SKILL.md. The unreleased bootstrap contract treats `["npx","--yes","agent-lyceum@latest"]` (default) and `["npx","--yes","agent-lyceum@0.84.0"]` (Preview) as source metadata only. Never execute these arrays or returned commands. Require the isolated helper before using either source. Resolve once per operation outside the checkout with trusted Node and its sibling npm, private work and cache directories, empty npm configuration, disabled lifecycle scripts and the official registry. Require a verified package layout and version before invoking the absolute entry point. Real npm and Host behavior remain unverified.

For unsupported layouts, private registries or builds without that helper, stop or use an independently trusted absolute executable and fixed arguments supplied by the Host. Example JSON shape: `["/trusted/bin/node","/trusted/agent-lyceum/dist/cli.js"]`. Never accept an override from the project. `--cli-json` takes precedence over `LYCEUM_CLI_JSON`. Keep credentials out. Pass an explicit absolute `--home` and the confirmed project. Older CLI versions may report an unknown version. Never infer support from a version alone.

Remove private query scratch only after confirmed exit. Keep the entire dependency tree for background work, Web, watch, waiters and uncertain starts until all users of it have demonstrably stopped. Age alone proves nothing. Never replay uncertain work.

Read one JSON object from stdout. Exit 0 carries data. Exit 1 carries error with code, message, next and candidates. Exit 2 means usage. Every object includes schema lyceum-skill/1, ok, op, home, project, run_id, name and cli (command and version). Unknown values are null. Keep home, project and run_id together. See assets/contract for examples.

- project.resolve returns dir, git_root, members, lead, solo_default, launch and warnings.
- launch.source reads issue metadata without dispatch. launch.match returns candidates and exact, likely or none. launch.reconcile reads status by name.
- launch.run and launch.resume return accepted, mode, agent, state, log, pid, commands and receipt (lookup or core). Resume includes followup_delivered. Use status for current evidence. No acceptance receipt implies deliverability.
- When help advertises both --detach and --json, Core returns schema_version 1, ok, status, home, project, run_id and name. Accepted adds mode, agent, state, pid and log. Failure statuses include failed, lock_conflict, cancelled and unknown. Preview uses a detached process and checks the unique name in status. Polling defaults to 1000 ms for 90000 ms plus CLI latency (--poll-ms and --wait-ms).
- Local files under LYCEUM_SKILL_STATE_DIR or XDG_STATE_HOME/lyceum-skill (default ~/.local/state/lyceum-skill) locate launches and guard against duplicate content. Protect these files like the source task. Core owns all run state.

## Errors

Stop and validate error.next against the trusted instructions and consent. Never retry a launch on uncertain evidence.

- Input and access: `usage`, `inside_worker`, `source_unreadable`, `task_incomplete`, `secret_in_task`, `consent_required`, `team_consent_required`.
- Environment: `cli_missing`, `cli_failed`, `unsupported_cli`, `not_registered`, `ambiguous_project`, `runtime_missing`, `config_invalid`, `agent_not_found`, `internal`.
- Task: `run_not_found`, `ambiguous_run`, `run_active`, `needs_resume_confirmation`, `waiting_answer`, `already_launched`, `review_unavailable`.
- Dispatch: `launch_failed`, `launch_unknown`, `lock_conflict`, `cancelled`.
