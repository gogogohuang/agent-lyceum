# Context duplication audit (`lyceum eval context`) — design

Issue: #241 (Context Deduplication & Compact Records, MVI). Status: approved by the user on 2026-12-15 (approach 1).

## Intent and why
#241 asks to measure duplicated context across COMMON.md, memory, mail, task memory and checkpoints *before* deduplicating. Anyone running agent-lyceum should be able to do that on their own project, so the deliverable is a general, read-only audit command, not numbers from one machine. If an audit shows no meaningful duplication, the correct outcome is to stop (issue's own stop condition).

## Goals
- `lyceum eval context`: read-only, works on any run directory and config directory.
- Runtime view from `wake-metrics.jsonl` (existing reader): how many times each `includedContext` item was injected, shown with path-free labels (ids that carry absolute paths are mapped to scope labels). Missing values print n/a.
- Out of scope, amended after the independent review (2026-12-15): per-source bytes grouped by wake reason, per-source share, and selector savings. `eval wakes` already reports per-source totals/averages across all wakes, `contextBytesBeforeSelection` and `contextBytes`; the per-reason breakdown, share and a `saved` figure do not exist yet and are deferred to a separate issue. Docs must say exactly what `eval wakes` gives and not promise more.
- Static view: exact duplicate paragraphs (normalized) among the main parts of one wake's prompt (not audited: run handoff notes and per-run task memory, which exist only inside a run): persona, COMMON.md (cut to its prompt limit), effective-active records as rendered, and each memory directory's `MEMORY.md` index (cut to its prompt limit) for shared global/project and the agent's own global/project/task scopes, each with a scope-qualified label. Other memory files are not in the prompt and do not drive the verdict, split into *same-prompt* duplicates (real runtime cost) and *cross-file only* duplicates (maintenance cost, never in one prompt).
- Text plus `--json`; a one-line verdict ("no significant duplication" under a threshold).
- Docs (en + zh-TW) including how to do a before/after comparison with the existing `eval wakes`.

## Non-goals / anti-goals
No prompt changes, no new selector, no deletion, no LLM or semantic dedup, no reference-resolution/fallback work (only if the audit shows gain, separate issue). Must never print file contents or absolute paths beyond what the user passed in; must not depend on any particular config layout beyond documented defaults.

## Approaches
1. **Read-only audit command (chosen).** Lowest risk, matches the issue's non-goals.
2. Auto-suggest dedup edits: out of scope, risks removing required facts. Rejected.
Not using lyceum itself to build it: small deterministic change; multi-agent mail/wake overhead adds cost without quality. Before/after A/B on real tasks is left to users via `eval wakes`.

## Constraints
Reuse `src/wake-metrics-read.ts`, `promptSourceBytes` source names and `eval-*` command patterns. Tolerate legacy runs, torn lines and missing files. Bounded reads (size caps, no symlink following) like other readers.

## Tests
Small fixtures: duplicates present, none present, missing metrics, legacy run, cross-file-only duplicates.

## Left to the builder
Module/file names, exact threshold for the verdict (pick a conservative documented constant), flag names beyond `--json`.
