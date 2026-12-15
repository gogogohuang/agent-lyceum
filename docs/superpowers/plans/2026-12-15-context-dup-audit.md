# Context duplication audit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a read-only `lyceum eval context` command that audits context duplication for any project (issue #241).

**Architecture:** A pure module finds exact duplicate paragraphs among the files one wake loads together and counts how often each optional context item was injected; a thin report module gathers inputs from a resolved project and its finished runs; the CLI prints text or JSON. Bytes per source and selector savings already exist in `eval wakes` and are not rebuilt.

**Tech Stack:** TypeScript (ESM, `.js` import suffixes), vitest, commander, existing `readWakeMetricsFile`, `loadEvalRuns`.

**Spec:** docs/superpowers/specs/2026-12-15-context-dedup-audit-design.md

> **Superseded in part:** two independent reviews changed the implementation after this plan was written (see the fix commits). The spec is the authority: same-prompt parts are persona, COMMON.md, rendered records and each `MEMORY.md` index at its prompt limit; injection output is path-free labels plus `requiredInjections`; per-reason bytes, share and selector savings are deferred. Where this plan differs (256 KiB memory walker, `{id,count}` injections, the old `eval wakes` pointer line), the code and spec win.

## Global Constraints

- Read-only: never write under `runs/`, config, or memory.
- No LLM, no semantic matching, no prompt/selector change, no deletion.
- Output never contains file contents (only counts, bytes, relative labels); paths shown only as project-relative labels.
- Bounded reads: use `readFileCapped` (src/fs-util.ts) with a 256 KiB cap per file; skip symlinks and non-regular files.
- Missing values print `n/a`; legacy / missing / unreadable metrics must not throw.
- Verdict threshold is the documented constant `DUP_SIGNIFICANT_BYTES = 1024` (worst single agent, same-prompt duplicate bytes).
- Docs in English and zh-TW (`docs/commands.md`, `docs/commands.zh-TW.md`).

## Review Focus

- Empty project (no COMMON.md, records, memory): report zeros and the "no significant duplication" verdict, no throw.
- Agent `memory` dir missing or a symlink: skipped, counted under `skippedFiles`.
- Same paragraph in two files of *different* agents' personas only: reported as cross-file, never as same-prompt.
- Same paragraph repeated inside one file: not counted (needs two distinct files).
- Legacy run with no `wake-metrics.jsonl` / rows without `includedContext`: injection section prints n/a.
- Non-ASCII (CJK) paragraphs normalize and dedupe correctly; byte counts are UTF-8.

---

## File Structure

- Create `src/context-dup.ts` — pure: paragraph splitting/normalizing, duplicate detection, injection counting.
- Create `src/eval-context.ts` — gathers inputs from `ResolvedProject` + runs, builds report, formats text.
- Modify `src/cli.ts` (near the `eval wakes` command, ~line 1190) — register `eval context`.
- Modify `docs/commands.md`, `docs/commands.zh-TW.md` — command docs and A/B how-to.
- Tests: `test/context-dup.test.ts`, `test/eval-context.test.ts`.

### Task 1: Pure duplicate and injection analysis

**Files:**
- Create: `src/context-dup.ts`
- Test: `test/context-dup.test.ts`

**Interfaces:**
- Produces:
  - `export interface DupSource { label: string; kind: "persona" | "common" | "records" | "memory"; text: string }`
  - `export interface DupReport { duplicateBytes: number; groups: { bytes: number; occurrences: number; labels: string[] }[] }`
  - `export function splitParagraphs(text: string): string[]` — splits on blank lines and before each `- ` / `* ` list item.
  - `export function normalizeParagraph(p: string): string` — lowercase, collapse whitespace and punctuation (Unicode-aware) to single spaces, trim.
  - `export const MIN_PARAGRAPH_CHARS = 60` (normalized length below this is ignored).
  - `export function findDuplicates(sources: readonly DupSource[]): DupReport` — a paragraph counts when it appears in at least two *distinct labels*; `bytes` = UTF-8 bytes of the paragraph × (occurrences − 1); groups sorted by bytes desc; `labels` are source labels only (never text).
  - `export function countInjections(rows: readonly { includedContext?: { id: string }[] }[]): { id: string; count: number }[]` — per id, sorted by count desc then id; rows without `includedContext` are skipped.

- [ ] **Step 1: Write failing tests** in `test/context-dup.test.ts`:
  - `findDuplicates` with the same 80-char paragraph in labels `a` (persona) and `b` (common) → `duplicateBytes === byteLength(paragraph)`, one group, `labels` equal `["a","b"]`.
  - Same paragraph twice inside one label → `duplicateBytes === 0`.
  - Paragraph shorter than 60 normalized chars in two labels → 0.
  - Case/punctuation/whitespace-only differences still match; a CJK paragraph (≥60 normalized chars) in two labels matches and bytes use UTF-8 length.
  - `countInjections` counts `[{includedContext:[{id:"x"},{id:"y"}]},{includedContext:[{id:"x"}]},{}]` → `[{id:"x",count:2},{id:"y",count:1}]`.
- [ ] **Step 2: Run** `pnpm vitest run test/context-dup.test.ts` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the signatures above in `src/context-dup.ts`.
- [ ] **Step 4: Run** the same command — Expected: PASS.
- [ ] **Step 5: Commit** `feat(eval): pure context duplicate analysis (#241)`

### Task 2: Project report and formatting

**Files:**
- Create: `src/eval-context.ts`
- Test: `test/eval-context.test.ts`

**Interfaces:**
- Consumes: Task 1 exports; `commonFile`, `recordsDir` (src/policy.ts); `listRecords`, `effectiveActive`, `RECORD_KINDS` (src/records.ts); `ResolvedAgent.agentMd`, `memoryDirs(agent)` (src/policy.ts); `readFileCapped`, `readRegularFileNoFollow` (src/fs-util.ts); `readWakeMetricsFile`, `WAKE_METRICS_FILE`; `EvalRun.runDir`.
- Produces:
  - `export const DUP_SIGNIFICANT_BYTES = 1024`
  - `export interface ContextAuditReport { agents: { name: string; promptFileBytes: number; samePromptDuplicateBytes: number; groups: DupReport["groups"] }[]; crossFile: { persona: DupReport }; injections: { id: string; count: number }[] | null; wakesWithItems: number | null; skippedFiles: number; significant: boolean }`
  - `export function buildContextAudit(project: ResolvedProject, runs: EvalRun[]): ContextAuditReport` — per agent, sources = persona (`agentMd`), COMMON.md, effective-active records of each kind, every `*.md` directly or recursively under that agent's memory dirs (depth ≤ 4, ≤ 200 files); `crossFile.persona` = `findDuplicates` over all agents' personas; `significant` = max agent `samePromptDuplicateBytes` ≥ `DUP_SIGNIFICANT_BYTES`; `injections` is `null` when no run has a readable row with `includedContext`.
  - `export function formatContextAudit(r: ContextAuditReport): string` — sections: per-agent same-prompt duplicates (top 3 groups by bytes, labels only), cross-file persona duplicates (stated as maintenance cost, not in one prompt), injection frequency (top 10, `n/a` when null), pointer line `bytes per source and selector savings: run lyceum eval wakes`, final verdict line `no significant duplication` or `significant duplication (>= 1024 B in at least one agent)`.

- [ ] **Step 1: Write failing tests** in `test/eval-context.test.ts` using a temp project built with the same helpers other tests use to make a `ResolvedProject` (copy the minimal setup from `test/eval-wakes.test.ts`/`test/eval-cli.test.ts`):
  - Persona and COMMON.md share a 100-char paragraph → that agent's `samePromptDuplicateBytes > 0`; verdict text `no significant duplication` while < 1024 B, and the other wording once ≥ 1024 B.
  - Same paragraph in two *different* agents' personas only → every agent's `samePromptDuplicateBytes === 0`, `crossFile.persona.duplicateBytes > 0`.
  - Superseded record's duplicate text is ignored (only effective-active counted).
  - Empty project → zeros, `significant === false`, no throw.
  - Symlinked memory dir → skipped, `skippedFiles >= 1`.
  - Two runs whose `wake-metrics.jsonl` rows (built with `buildWakeMetricRow`) include the same id → `injections` shows count 2; run without metrics file → `injections === null` and text contains `n/a`.
  - `formatContextAudit` output never contains the duplicated paragraph text.
- [ ] **Step 2: Run** `pnpm vitest run test/eval-context.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `src/eval-context.ts` per the interface; file walker local to the module, regular files only via `readRegularFileNoFollow`/`readFileCapped(file, 256 * 1024)`.
- [ ] **Step 4: Run** the test — Expected: PASS.
- [ ] **Step 5: Commit** `feat(eval): context duplication audit report (#241)`

### Task 3: CLI command and docs

**Files:**
- Modify: `src/cli.ts` (after the `eval wakes` command; add `context` to the `eval` description's subcommand list)
- Modify: `docs/commands.md`, `docs/commands.zh-TW.md`
- Test: `test/eval-cli.test.ts` (extend)

**Interfaces:**
- Consumes: `buildContextAudit`, `formatContextAudit`; `loadProject`, `loadEvalRuns`, `takeRecentRuns`, `pickEvalRunById` as used by `eval wakes`.
- Produces: `lyceum eval context [-p <name>] [--playbook <type>] [--window <n>] [--run <id>] [--json]`, same option validation and error handling as `eval wakes`; `--json` prints `ContextAuditReport`.

- [ ] **Step 1: Write failing CLI test** in `test/eval-cli.test.ts` following its existing pattern: `eval context --json` on a fixture project exits 0 and JSON has `agents`, `significant`; `--window 0` fails with the same message as `eval wakes`.
- [ ] **Step 2: Run** `pnpm vitest run test/eval-cli.test.ts` — Expected: new tests FAIL.
- [ ] **Step 3: Register the command** mirroring `eval wakes` (no `--playbook` logic beyond filtering runs).
- [ ] **Step 4: Docs** (en + zh-TW): command section `eval context` describing the two views, the verdict constant, what counts as same-prompt vs cross-file, read-only guarantee; plus a short "Before/after comparison" recipe: run `eval context`, change config, run the same fixed task, compare `eval wakes --window n --json` (contextBytes, tokens, wakes) and `eval context --json`. Note that missing values are n/a.
- [ ] **Step 5: Verify** `pnpm vitest run` (all pass), `pnpm exec tsc --noEmit`, `pnpm exec biome check src test` — Expected: clean. Also run `node dist/cli.js eval context --help` after build if the repo's CLI tests do.
- [ ] **Step 6: Commit** `feat(eval): add eval context command and docs (#241)`
