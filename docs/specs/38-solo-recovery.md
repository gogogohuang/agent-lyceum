# 38 Solo recovery (#234)

## Inventory before the change

| Phase | Existing evidence | Reader | Gap |
| --- | --- | --- | --- |
| Intake | task.md, followups/N.md, state.json, eval-snapshot.json | dispatcher, review-input, eval | mutable requirements and policy drift |
| Classification and assembly | plan.json, context manifests, wake metrics | classify, selector, eval | hashes cannot reconstruct earlier inputs |
| Execution | claims, attempts, parked mail, task memory, steps | redo, status | no attempt-scoped progress transfer |
| Verification | verify logs and state.verify | repeat detection, gate | failed checks disconnected from corrections |
| Review and fix | review-ledger.jsonl, reviews/ID.md, reopened | pipeline, gate | lost ledger may trigger duplicate review, no failed reviewer input |
| Cleanup | result.md, decision-log and promotion evidence | clear, tidy | no evidence expiry indicator for other consumers |

## Scope and readers

New Solo pipeline runs set `state.recovery` to the task event ID. Existing runs keep their original protocol. The dispatcher writes a private `recovery/` directory under the run. It never asks a reviewer to write a checkpoint. Native session state is optional.

* `readRecovery(runDir)` verifies and decodes the local event history for trusted diagnostics. `checkRecovery` additionally checks live requirements, recorded plan, attempts and results. Entries carry a version, run, round, source, stable ID, timestamp, optional attempt and Git head, payload size, masking flag and digest of authenticated metadata plus encrypted payload. The index links each entry to its predecessor. Replaying an ID with different data fails.
* Each implementation and structured review attempt records the invoker inputs and policy. The adapter records the prepared prompt digest and any changes such as ship instructions. Neither proves provider receipt. The assembly manifest marks runtime-loaded instructions as unverified. Excluded context has only metadata. The default Codex stream supplies bounded tool event metadata and digests, up to 256 per attempt. Other runtimes may expose no tool events. No raw stdout, stderr, tool arguments or tool output are archived here.
* Tree hashes identify Git trees before and after the wake when available. Review uses the committed head, ledger and digest-checked reply. A missing ledger entry, corrupt reply or change in the recorded access policy stops recovery. An accepted review is reused from its ledger line. A runtime call interrupted before the ledger commit cannot be assumed to have delivered a verdict.
* Task memory holds the agent's per-attempt notes. The dispatcher imports them on return or redo. Each line is one progress, decision, error or correction event. Only reported observations are recoverable. A missing optional note leaves ordinary redo in place. Invalid notes and stale evidence block transfer. Limits are 32 KiB per notes file, 1 MiB per referenced worktree file, 128 KiB for handover data and 16 MiB per event. The latest applicable progress is checked against the worktree. New instructions take priority and changed sources are listed.
* Verify captures the masked command logs, failure fingerprint when available, truncation markers and preceding verification and correction IDs. A passing check alone cannot determine a root cause. Findings start unresolved. Append a correction with related IDs to preserve the original observation.

## Retention and knowledge proposals

The run directory uses mode 0700 for recovery and 0600 for its key, index and encrypted objects. The key lives alongside the objects. Anyone who can read the whole run can recover the snapshots, including same-account processes under the [trusted host model](37-trusted-environment.md). Credential masking is best effort. Do not share the run directory. Original task, mail, task-memory notes, review replies and the separate call directory retain their existing access rules. In isolated Solo runs, the dispatcher exclusively creates a separate 0600 note file per attempt. Only that file is available for reading and writing data under task-memory. The dispatcher validates and imports notes after a failed or successful wake, or on retry after an interruption. The regular export omits the recovery store.

Before removing a run, clear verifies a minimal index at `recovery-evidence/<run>.json` under the project. It marks the detailed content expired and keeps event metadata, status, links and digests. This directory is outside tidy's memory and records targets. Use the live run for independent proposal review before clearing it. The existing report and decision promotion rules still apply separately.

For #284, put one `Recovery-ID: <64 lowercase hex digits>` per line in the proposal body. The ID is SHA-256 of compact UTF-8 JSON containing the array of run ID, event kind and attempt ID followed by a slash and zero-based nonblank line number. The independent reviewer receives the referenced observations only, alongside the existing Git proof and source checks. A lesson needs a confirmed correction with a known cause and after-evidence. A decision needs a confirmed decision. Unresolved, environment, superseded and false-positive entries cannot authorize acceptance. The dispatcher rolls the batch back if the reviewer accepts ineligible evidence. A record remains subject to the original duplicate and scope checks.
