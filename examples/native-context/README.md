# Native context with Codex

The [project prompt](AGENTS.md) is the first deliverable for [Native Context Integration (#217)](https://github.com/gogogohuang/agent-lyceum/issues/217). It keeps required rules in Codex's startup instructions and makes historical lookup conditional on the task.

## Use the project prompt

In a fresh workspace, place [AGENTS.md](AGENTS.md) at the root and start Codex there. In an existing project, merge the relevant instructions into its existing project guidance and keep its verification commands and constraints. Codex discovers the project instructions at session start. [Codex AGENTS.md guide](https://learn.chatgpt.com/docs/agent-configuration/agents-md)

The prompt works on its own and can direct lookup using the standalone CLI. Codex can discover the optional workflow at `.agents/skills/context-retrieval/SKILL.md`, and callers can use the underlying memory via the CLI or SDK without Codex. The runtime decides when to load the skill and applies its shell permissions to CLI calls. [Codex skill discovery](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills)

## Standalone CLI

The standalone package from [#245](https://github.com/gogogohuang/agent-lyceum/issues/245) provides these commands.

| Command | Purpose |
| --- | --- |
| `brief` | Resolve required context, environment facts and a relevant memory index |
| `search <query>` | Return relevant sources and handles |
| `get <handle>` | Read the relevant content through an authorized handle |
| `inspect` | Show effective configuration, sources and diagnostics |

The project fixture contains a normal TS/React package, project and global memory, an obsolete decision and a versioned context config. The SDK example `sdk.mts` uses the same fixture. The optional `context-retrieval` skill lives under `.agents/skills/`.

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

During the S0 rerun, the proposed standalone package path on GitHub and the npm registry entry both returned 404. The standalone install and historical lookup are now available through the fixture and runner below.

## Run the standalone example

From the repository root, build the tarball and make a disposable copy. This installs the CLI and SDK without installing Lyceum.

```sh
sample_dir="$(mktemp -d)"
cp -R examples/native-context/project "$sample_dir/project"
cp examples/native-context/AGENTS.md "$sample_dir/project/AGENTS.md"
cp -R examples/native-context/.agents "$sample_dir/project/"
cp examples/native-context/sdk.mts "$sample_dir/"
npm pack ./packages/lyceum-ctx-tool --pack-destination "$sample_dir"
npm --prefix "$sample_dir" install "$sample_dir/lyceum-ctx-tool-0.1.0.tgz"
cd "$sample_dir/project"
export PATH="$sample_dir/node_modules/.bin:$PATH"

lyceum-ctx brief --query 'Harbor retry jitter seed' --explain
lyceum-ctx search 'Harbor retry jitter seed'
lyceum-ctx get 'HANDLE_FROM_SEARCH'
node --experimental-strip-types ../sdk.mts
npm test
```

The expected search hit is `retry-current.md`. It names `workspaceId` and supersedes the old `requestId` proposal. `search 'keyboard IME'` hits the global lesson. `search 'quartzmanifold'` has no hits. A project handle used with `--scope global` returns exit 4. A brief with `--max-bytes 0` keeps the complete project prompt and reports optional exclusions.

## Reproduce the comparison

Run the following from the repository root after the standalone install. Supply an available Codex model and a new results directory. The runner uses identical prompts, source files and read-only permissions for both arms. It adds the native skill and the installed CLI to the context arm. Each task starts in a fresh copy.

```sh
node examples/native-context/evaluate.mjs \
  "$sample_dir/node_modules/.bin/lyceum-ctx" "$sample_dir/results" gpt-6.2-sol
```

The runner records raw JSONL, stderr and a report containing the expected source, evidence hits, successful handle retrieval, task and verification-rule outcomes, tool calls, UTF-8 output bytes, reported token usage and wall time. The recorded prompt bytes cover the task and project prompt fixtures. Command output bytes come from Codex tool events. Either measure can differ from the text delivered in model requests. Missing observations are `n/a`.

For additional negative cases and source expectations, see the [#246 memory fixtures](../../test/context-quality/memory-fixtures.ts). The runner records reported token usage from Codex's `turn.completed` event, consistent with [#209](https://github.com/gogogohuang/agent-lyceum/issues/209).

The recorded comparison contains all six task outcomes, tool usage and timings. [Native context comparison](RESULTS.md)
