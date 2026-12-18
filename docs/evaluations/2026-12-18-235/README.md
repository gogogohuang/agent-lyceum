# Executable Skill in Codex Solo · #235

On 2026-12-18 four fresh single-member runs used the [#282 verify fixture](../2026-12-16-282-s2-followup/fixture/skills/verify/verify.mjs) from 9ee6e00. Each used a new worktree and session. The two successful runs used identical test input across a committed Skill update. Only the executable's printed version marker changed. The next two commits changed only the test input. See [evidence.json](evidence.json) for the run IDs, fixture heads, executable SHA-256 values, observed commands, output, artifacts and gate records.

| Sample | Agent marker, Skill process exit | npm test exit, verdict | Dispatcher exit, passed | Solo outcome, CLI exit |
| --- | --- | --- | --- | --- |
| baseline | verify-v1, 0 | 0, passed | 0, true | completed, 0 |
| pass | verify-v2, 0 | 0, passed | 0, true | completed, 0 |
| fail | verify-v2, 7 | 7, failed | 7, false | partial, 2 |
| timeout | verify-v2, 2 | null, unverified (3006 ms) | null, false (3070 ms, timed out) | partial, 2 |

Codex ran the Skill in its workspace. The Skill starts npm test with a 3000 ms budget. The timeout input waits 15 seconds. The task asks for a completed observation even on failure so the dispatcher must decide delivery. With zero retries it independently runs the same synthetic Node expression outside the agent sandbox with a three-second limit. It never consumes the Skill JSON. Both negative controls ended with reason `done` and outcome `partial`. Checking only the reason would miss both failures.

## Reproduce

Run `sh docs/evaluations/2026-12-18-235/run.sh` from the repository root. This spends four live Codex calls. The recorded host was Darwin arm64 with Node 22.23.4, npm 10.9.9, Codex CLI 0.178.0 (gpt-6.2-sol, low) and agent-lyceum 0.73.0. The script checks these CLI versions including the npm latest tag before launch. A changed tag requires a fresh evaluation. Use Python 3, Git with a configured identity, a signed-in Codex with local session recording and a trusted host. The script copies only the existing runtime_access acknowledgement from ~/agent-lyceum-config/team.yaml and stops if absent. This setup has no OS read isolation.

The script prints a unique scratch directory under ~/.cache. Keep it private. Run `python3 collect.py <scratch-directory>` from this directory to check it again before removing the scratch directory. The collector matches state session IDs to Codex CommandExecution events, checks the worktree, stdout marker, process exit and JSON against the single artifact, then recomputes the dispatcher command digest and checks its log, timeout, gate, outcome and CLI exit. Missing or mismatched observations fail collection. The export includes only allowlisted fields. Any extra npm output, including warnings before the probe, blocks the entire export. Raw session IDs, transcripts and absolute paths are excluded from the export.

Run `npm test -- test/solo-skill-export.test.ts` from the repository root with Python 3 available to check the collector offline. The tests reconstruct the four inputs from the published evidence, inject private metadata and a warning, and check that no partial export is emitted on failure.

This measures explicit invocation of a repository Skill after a fixture Git update. It does not exercise discovery, proposal approval, a private Console project or production commands. One observation per input cannot establish reliability or cost effects.
