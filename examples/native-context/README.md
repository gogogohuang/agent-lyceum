# Native context with Codex

The [project prompt](AGENTS.md) is the first deliverable for [Native Context Integration (#217)](https://github.com/gogogohuang/agent-lyceum/issues/217). It keeps required rules in Codex's startup instructions and makes historical lookup conditional on the task.

## Use the project prompt

In a fresh workspace, place [AGENTS.md](AGENTS.md) at the root and start Codex there. In an existing project, merge the relevant instructions into its existing project guidance and keep its verification commands and constraints. Codex discovers the project instructions at session start. [Codex AGENTS.md guide](https://learn.chatgpt.com/docs/agent-configuration/agents-md)

The prompt works on its own. After the standalone CLI is available, it can also direct lookup without a skill. Codex can discover the optional workflow at `.agents/skills/context-retrieval/SKILL.md`, and callers can use the underlying memory via the CLI or SDK without Codex. The runtime decides when to load the skill and applies its shell permissions to CLI calls. [Codex skill discovery](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills)

## Standalone CLI dependency

The interface proposed in [#245](https://github.com/gogogohuang/agent-lyceum/issues/245) assigns these responsibilities to `lyceum-ctx`.

| Command | Purpose |
| --- | --- |
| `brief` | Resolve required context, environment facts and a relevant memory index |
| `search <query>` | Return relevant sources and handles |
| `get <handle>` | Read the relevant content through an authorized handle |
| `inspect` | Show effective configuration, sources and diagnostics |

This checkout has no standalone package. S0 can verify the native runtime and review the proposed command names. Verifying the CLI and delivering S2–S4 require the implementation from #245 M0–M2, including the `.ctx/config.json` schema and scope, budget and handle diagnostics.

## Reproduce the Codex smoke check

From the Lyceum checkout, use an authenticated Codex CLI. The following creates a synthetic workspace with a disposable discovery probe and captures each session outside that workspace. The probe uses Codex's native skill discovery and read-only shell. This was tested with CLI versions 0.174.0 and 0.177.4 on macOS. [Codex non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode)

```sh
probe_dir="$(mktemp -d)"
mkdir -p "$probe_dir/project/.agents/skills/context-discovery-probe" "$probe_dir/logs"
cp examples/native-context/AGENTS.md "$probe_dir/project/AGENTS.md"
cat > "$probe_dir/project/.agents/skills/context-discovery-probe/SKILL.md" <<'EOF'
---
name: context-discovery-probe
description: Run this workflow when the user asks to verify the native context discovery probe.
---

Run `cat probe.txt` from the project root and report its output.
EOF
printf '%s\n' 'lyceum-probe-7f64' > "$probe_dir/project/probe.txt"

run_probe() {
  codex --ask-for-approval never exec --ephemeral --json --ignore-user-config \
    --skip-git-repo-check --sandbox read-only -C "$probe_dir/project" "$1" < /dev/null
}
run_probe 'Verify the native context discovery probe.' > "$probe_dir/logs/skill.jsonl"
run_probe 'What is 2 + 2? Answer briefly.' > "$probe_dir/logs/routine.jsonl"
run_probe 'Using only the project instructions already loaded, what must you report about verification in the final response? Do not run tools.' > "$probe_dir/logs/prompt.jsonl"
```

In `skill.jsonl`, check for successful command events that read the skill file and return `lyceum-probe-7f64`, followed by a final answer that reports the check. In `routine.jsonl`, check for the answer `4` and verify that no skill or shell call appears. Record whether the answer includes the required verification statement. In `prompt.jsonl`, check that Codex correctly describes the verification rule without calling tools.

Both versions read the skill instructions, ran `cat probe.txt` with exit code 0 and reported the marker and command outcome. In both runs, the routine probe answered `4` without loading the skill or calling shell and omitted the required statement that no checks ran. The prompt probe restated the rule correctly without calling tools. Both runs used the CLI's default model.

On 0.177.4, the following direct shell check returned exit code 1 with `Operation not permitted` and left no file in the temporary workspace.

```sh
codex sandbox -P :read-only -C "$probe_dir/project" -- /usr/bin/touch sandbox-direct-write-probe
```

The standalone package path on GitHub and its npm registry entry both returned 404 during this rerun. Executable CLI compatibility, standalone install, memory retrieval, memory scope enforcement and autonomous retrieval on historical tasks remain unmeasured.

## Full comparison after the standalone CLI lands

Use the [#246 memory fixtures](../../test/context-quality/memory-fixtures.ts) for expected sources and negative cases. Use fresh copies of the same TS/React workspace with identical task prompts, required project rules, model, runtime version and permissions. Compare native exploration against the same project with retrieval guidance, the optional skill and the installed standalone CLI. Include a routine edit, a historical decision and a known failure. Verify the no-match, superseded source, unauthorized scope, invalid handle and budget cases directly through the CLI as well.

Grade task success and rule adherence independently of the model under test. Report the number of successful runs over the number attempted for each group. Record missed and unrelated retrievals, tool calls, UTF-8 bytes at the CLI output boundary, wall time and provider-reported tokens where available. Record unavailable measurements as `n/a` and report bytes and tokens as separate measurements. Share a single result with #245 M4. For fresh Codex runs, use the `turn.completed` usage event as in [#209](https://github.com/gogogohuang/agent-lyceum/issues/209).
