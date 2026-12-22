import fs from "node:fs";
import path from "node:path";
import { assertName, homePaths, projectPaths } from "./paths.js";
import { RECORDS_BUDGET } from "./records.js";

/** The lead's guidance on `parallel: true` (spec 23.12 point 5). Only `init` writes it, into a new lead AGENT.md. */
export const LEAD_PARALLEL_HINT =
  "Mark a task `parallel: true` only when it is independent and touches different files from the other open tasks; list each task's files in `## Scope` first; shared components, types, routes and tokens go first, alone.";

/** The lead's guidance on the `## Decisions` and `## Not done` sections of `done`. Only `init` writes it, into a new lead AGENT.md. */
export const LEAD_DONE_HINT =
  " Under `## Decisions` hold one `### <short decision title>` block per decision or assumption made without an answer from the user, each with `**Context:**`, `**Decision:**`, `**Alternatives:**` (what was rejected and why) and `**Consequences:**` (what follows from the choice); under `## Not done` say what the checks did not cover. When a new lesson repeats an active lesson's title, do not add a second file. Set `seen` to the next integer on the existing one. Set `guard: verify-configured` only when the fix is that project.yaml should list verify commands. Do not put a shell command in the lesson.";

const PERSONAS: Record<string, string> = {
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
    memory: { global: agents/lead/memory }
    # model: opus          # most capable model: keep it for the lead
  fe-member:
    runtime: claude-code
    agent_md: agents/fe-member/AGENT.md
    memory: { global: agents/fe-member/memory }
    # model: sonnet        # cheaper model for routine work
  qa-member:
    runtime: claude-code
    agent_md: agents/qa-member/AGENT.md
    memory: { global: agents/qa-member/memory }
    # model: sonnet        # cheaper model for routine work
  # Model hints (comments only):
  # - a read-only search/explorer role suits "model: haiku", the cheapest tier (the alias resolves per provider; on the Anthropic API it is claude-haiku-5-5).
  # - a reviewer can run on the other runtime ("runtime: codex"); leave the codex model unset to use the CLI default.
`;

export interface InitResult {
  home: string;
  created: string[];
  skipped: string[];
}

export function initHome(home: string): InitResult {
  const hp = homePaths(home);
  const created: string[] = [];
  const skipped: string[] = [];
  const writeOnce = (file: string, content: string) => {
    if (fs.existsSync(file)) {
      skipped.push(file);
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    created.push(file);
  };
  fs.mkdirSync(hp.projectsDir, { recursive: true });
  writeOnce(hp.globalConfig, GLOBAL_TEAM_YAML);
  for (const [name, text] of Object.entries(PERSONAS)) {
    writeOnce(path.join(hp.globalAgentsDir, name, "AGENT.md"), text);
    fs.mkdirSync(path.join(hp.globalAgentsDir, name, "memory"), { recursive: true });
  }
  return { home, created, skipped };
}

export function addProject(home: string, name: string, dir: string): { root: string; config: string } {
  assertName("project", name);
  const hp = homePaths(home);
  if (!fs.existsSync(hp.globalConfig)) {
    throw new Error(`Not initialised: ${hp.globalConfig} is missing. Run \`agent-lyceum init\` first.`);
  }
  const repo = path.resolve(dir);
  if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) throw new Error(`--dir is not a directory: ${repo}`);
  const pp = projectPaths(home, name);
  if (fs.existsSync(pp.config)) throw new Error(`Project "${name}" already exists (${pp.config}).`);

  fs.mkdirSync(path.join(pp.shared, "common"), { recursive: true });
  fs.mkdirSync(pp.runs, { recursive: true });
  const yaml = `# Project "${name}". Paths here are relative to this folder; "~" is allowed.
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
  # Fields not set here are inherited from the global team.yaml.
  lead:
    resume: true        # a retry or redo of the same mail may reload its session
    # resume_across_mail: false   # default true: new mail continues the session of the lead and of members doing implementation work
    can_message: all
    can_edit_agent_md: true
  fe-member:
    can_message: [lead]
    # memory: { project: agents/fe-member/memory }
  qa-member:
    can_message: [lead]
`;
  fs.writeFileSync(pp.config, yaml);
  const common = path.join(pp.shared, "common", "COMMON.md");
  if (!fs.existsSync(common)) {
    fs.writeFileSync(
      common,
      `# ${name} — shared team context\n\n(The lead maintains this file. Goal, architecture decisions, conventions. Keep it under 8 KB.)\n`,
    );
  }
  return { root: pp.root, config: pp.config };
}

export function removeProject(home: string, name: string, purge: boolean): string {
  const pp = projectPaths(home, name);
  if (!fs.existsSync(pp.config)) throw new Error(`Project "${name}" is not registered.`);
  if (purge) {
    fs.rmSync(pp.root, { recursive: true, force: true });
    return `Removed ${pp.root} (registration and all context).`;
  }
  const dest = `${pp.config}.removed-${Date.now()}`;
  fs.renameSync(pp.config, dest);
  return `Unregistered "${name}". Context kept in ${pp.root} (config renamed to ${path.basename(dest)}). Use --purge to delete it.`;
}
