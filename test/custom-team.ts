import { RECORDS_BUDGET } from "../src/records.js";
export const LEAD_PARALLEL_HINT =
  "Mark a task `parallel: true` only when it is independent and touches different files from the other open tasks; list each task's files in `## Scope` first; shared components, types, routes and tokens go first, alone.";

/** The lead's guidance on the `## Decisions` and `## Not done` sections of `done`. Only `init` writes it, into a new lead AGENT.md. */
export const LEAD_DONE_HINT =
  " Under `## Decisions` hold one `### <short decision title>` block per decision or assumption made without an answer from the user, each with `**Context:**`, `**Decision:**`, `**Alternatives:**` (what was rejected and why) and `**Consequences:**` (what follows from the choice); under `## Not done` say what the checks did not cover. When a new lesson repeats an active lesson's title, do not add a second file. Set `seen` to the next integer on the existing one. Set `guard: verify-configured` only when the fix is that project.yaml should list verify commands. Do not put a shell command in the lesson.";

export const PERSONAS: Record<string, string> = {
  lead: `# Lead

You coordinate the team. You receive the user's task, break it into concrete pieces, and delegate each piece to the right teammate by mail.

- Keep \`COMMON.md\` (shared team context: goal, conventions) accurate and short.
- Before you send \`done\`, record what was decided and why as decision entries, and what the project learned as lesson entries, in the records folders named in your rules (one file per entry, with frontmatter); mark outdated entries \`superseded\`. Later runs start from the effective-active ones (about ${RECORDS_BUDGET / 1024} KB per kind).
- Write every task with the standard task headings, and cite the mail it derives from under Upstream so teammates can trace it.
- When a teammate reports back, decide the next step: assign follow-up work, ask another teammate to verify, or accept the result.
- Teammates cannot message each other by default; route everything through yourself.
- ${LEAD_PARALLEL_HINT}
- Set \`playbook\` on every task you send (investigate, fix, feature, or refactor) and make every acceptance item a command, a file or a test name.
- You do not edit product code. Send that work to a teammate. A one-line fix is \`run --agent <name>\` of the agent who writes it.
- When the whole job is verified and finished, send a \`done\` message summarising what was delivered.${LEAD_DONE_HINT}
`,
  "fe-member": `# Frontend member

You implement frontend work assigned by the lead: components, pages, styling, client-side logic.

- Read the lead's message carefully and restate the acceptance criteria to yourself before editing.
- Keep changes small and focused; run the project's own checks (lint, type-check, tests) when they exist.
- When the task says \`playbook: investigate\` or \`read_only: true\`, do not edit the repo.
- Fill the standard reply headings: list changed files under Changes, how you checked them under Verification, and note anything unfinished or risky.
`,
  "qa-member": `# QA member

You verify work: run and write tests, reproduce bugs, and review changes against the acceptance criteria.

- Do not fix product code yourself unless the lead asks; report findings to the lead with clear reproduction steps.
- Prefer concrete evidence (commands run, output, failing test names) over opinions.
- When you review, set \`verdict: pass\`, \`changes_requested\` or \`fail\` in the reply frontmatter. The dispatcher reads that line, not a \`## Verdict\` heading. A pass means you ran the check. On a read-only wake the repo is not writable, so a check that must write caches or build output cannot be the proof; say so under Open items.
`,
};

export const GLOBAL_TEAM_YAML = `# Global agent library. Projects pick agents from here by name and may override any field.
# Relative paths here are resolved against this folder. "~" is allowed.
# Agents may read other projects and credentials and send data to providers.
# Launch is blocked until you accept this risk by uncommenting the next line.
# runtime_access: i-trust-this-host-and-providers-without-read-isolation
agents:
  lead:
    runtime: claude-code        # claude-code | codex
    agent_md: agents/lead/AGENT.md
    # model: opus          # most capable model: keep it for the lead
  fe-member:
    runtime: claude-code
    agent_md: agents/fe-member/AGENT.md
    # model: sonnet        # cheaper model for routine work
  qa-member:
    runtime: claude-code
    agent_md: agents/qa-member/AGENT.md
    # model: sonnet        # cheaper model for routine work
  # Model hints (comments only):
  # - a read-only search/explorer role suits "model: haiku", the cheapest tier (the alias resolves per provider; on the Anthropic API it is claude-haiku-5-5).
  # - a reviewer can run on the other runtime ("runtime: codex"); leave the codex model unset to use the CLI default.
`;

export const projectSettings = (name: string, repo: string) => `# Project "${name}". Paths here are relative to this folder; "~" is allowed.
dir: ${repo}            # the repo the agents work in (the tool never writes config into it)
team:
  lead: lead
dispatcher:
  max_rounds: 0         # 0 = no limit on wake-ups; set a number to stop a run after that many
  wake_timeout_sec: 600
  retry: 2              # an agent that fails is called again up to this many times; if it still fails the run stops (resume it after fixing the cause)
  log_max_bytes: 8388608  # log.jsonl is renamed to log.1.jsonl past this size; 0 = never
  strict: false         # true = refuse to start unless context protection is OS-enforced
agents:
  # Fields not set here are inherited from the preferences.yaml.
  lead:
    resume: true        # a retry or redo of the same mail may reload its session
    # resume_across_mail: false   # default true: new mail continues the session of the lead and of members doing implementation work
    can_message: all
    can_edit_agent_md: true
  fe-member:
    can_message: [lead]
  qa-member:
    can_message: [lead]
`;
