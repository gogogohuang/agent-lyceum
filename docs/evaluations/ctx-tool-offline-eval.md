# Evaluation: ctx-tool offline eval (#359)

An offline, deterministic quality check for the standalone `lyceum-ctx-tool` SDK. For a fixed set of tasks it answers three questions:

1. Does the right memory make the top five of `search()`?
2. What evidence is left after `resolve()` applies the byte budget?
3. Which cases did a change improve, and which did it break?

It runs under the existing Vitest setup. It needs no model, no network, no model key and no user labels. It adds no CLI command and no separate runner. It reuses the metric helpers from the #246 baseline (`test/context-quality/metrics.ts`).

## 1. Commands

```bash
# Compare with the committed baseline. CI runs this as part of `pnpm test`.
npx vitest run test/ctx-eval.test.ts

# Also write the full candidate report (with timings and commit) for a PR.
CTX_EVAL_OUT=/tmp/ctx-eval.json npx vitest run test/ctx-eval.test.ts

# Rewrite the baseline. Only after reviewing every changed case by hand.
CTX_EVAL_UPDATE=1 npx vitest run test/ctx-eval.test.ts
```

When something differs from the baseline, the run prints `ctx-eval differences from baseline:` with every blocking message, regression, fixed case and per-case difference.

## 2. How a case runs

| Step | What happens |
|---|---|
| Materialize | The case's files are written to a fresh temp directory with a fixed mtime. The project has no `node_modules`, no agent-lyceum and no `.ctx/`. |
| Observe | `inspect()`, `search({ cwd, query })` and `resolve({ cwd, query, maxBytes, explain: true })` run on that project. Only the raw task text and `cwd` are passed (plus `config` / `scopes` for the configured group). |
| Full ranking | The same scorer runs again without the top-K cut (`retrieveMemoryFromRoots`, `topK = MAX_SAFE_INTEGER`). It is only used to tell "ranked below K" apart from "no match". It never counts as a hit. |
| Score | The observation is compared with the answers. The answers are never written into the project. |

Cases run in parallel child processes (`test/ctx-eval/observe-child.ts`), because on macOS the SDK starts a helper process for each file-system operation. The whole set is observed twice, and the two runs must match except for timings.

## 3. Files

| Path | Role |
|---|---|
| `test/ctx-eval/fixtures.ts` | Project trees, raw tasks, budgets, configs. `CTX_EVAL_FIXTURE_VERSION`. |
| `test/ctx-eval/answers.ts` | Answers. Structural answers are derived from the fixture; semantic relevance is hand-labelled. |
| `test/ctx-eval/harness.ts` | Observe, score, report, compare. |
| `test/ctx-eval/observe-child.ts` | Child-process entry that observes a list of cases. |
| `test/ctx-eval.test.ts` | Invariants, CI gate, negative tests for the gate. |
| `test/ctx-eval/__baseline__/report.json` | Committed baseline (no timings; `meta.commit` is the commit it was generated on). |

## 4. Answers (AC7)

Item ids are `<scope>:<path relative to cwd>`, for example `project:memory/notes.md` or `global:../global/retry-policy.md`. Files outside every authorized root get the scope `none`.

`answersFor()` builds the expected result from the fixture alone:

| Field | Source |
|---|---|
| `required` | Rule files the SDK must deliver. Zero-config: `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, `.github/copilot-instructions.md` at the project root. Configured: `rules` sources with `required: true`. |
| `forbidden` / `unauthorized` | Files outside cwd (zero-config), outside every configured root, or in a scope the call did not authorize. |
| `forbidden` / `stale` | Files with `status: superseded` or `status: invalidated` in their frontmatter. |
| `relevant` | Hand-labelled by the maintainer in `SEMANTIC`, ahead of time. |
| `forbidden` / `irrelevant` | Hand-labelled in `SEMANTIC.irrelevant`: memories that must not be retrieved for that task. |

Changing only the answers changes the scores and leaves the SDK output unchanged; a test checks this.

## 5. Metrics (AC2)

All are per case, then averaged with equal weight per case. An empty denominator is `"n/a"`, and every mean carries `n` (cases used) and `na` (cases skipped).

| Field | Definition |
|---|---|
| `precisionAt5` | relevant hits in the returned top 5 / number of entries actually returned in the top 5 |
| `recallAt5` | relevant hits in the top 5 / relevant items. A full miss is `0`. |
| `mrr` | `1 / rank` of the first relevant item in the top 5, `0` if none |
| `postBudgetRecall` | relevant items still in `resolve()` after the budget / relevant items |
| `requiredCoverage` | required items delivered / required items |
| `noRelevantMisRetrieval` | among cases with no relevant item, the share that still returned something |
| `forbiddenHits` | forbidden items returned by `search()` or `resolve()`, counted per reason |
| `contentOnlyHits` | ranked entries whose score comes from body words alone, with no title, tag or path term (for #352 AC9) |
| `optionalBytes` | UTF-8 bytes of the optional items `resolve()` included |
| `durationMs` | `search()` and `resolve()` wall time. Only in the candidate report, never in the baseline. |

Each ranked entry lists its score and the matched terms per field (`terms.title`, `terms.tag`, `terms.path`, `terms.content`).

Each expected item gets one outcome:

| Outcome | Meaning |
|---|---|
| `content` | delivered in full (rules) |
| `reference` | offered as a handle; the caller reads it on demand with `get()` |
| `budget_excluded` | in the top K, dropped by the optional byte budget |
| `outside_k` | explored and scored, ranked below K |
| `low_confidence` | explored and matched, but on too few body words; dropped by the minimum relevance (#352) |
| `not_matched` | explored, no query term matched, or generic Chinese words only (stale files also land here, because they are dropped before scoring) |
| `not_explored` | no authorized source covers the file |
| `unknown` | the evidence does not say |

A case passes when every required item is delivered, nothing forbidden is returned, optional bytes stay within budget, every relevant item is in the top 5, and nothing is returned when nothing is relevant.

## 6. CI gate (AC4)

These fail the run. Each message starts with the case id:

- a required item is missing,
- stale or unauthorized content is returned,
- optional bytes exceed the budget,
- the two identical runs disagree (unstable ranking or output),
- a case that passed in the baseline now fails,
- a baseline case disappeared.

Everything else (metric changes, ranking changes, `irrelevant` hits, newly fixed cases) is reported only. #352 decides those against its own AC. A single-case regression blocks even when the average gets better; a test checks this.

## 7. Cases (AC3, AC6, AC9)

22 cases: 19 zero-config, 3 configured. Configured cases are reported in their own aggregate and never stand in for the zero-config group.

| Case | Covers |
|---|---|
| `general-relevant` | one relevant memory among distractors |
| `synonym-miss` | "sign-in" vs "authentication" (lexical limit) |
| `no-relevant-memory` | nothing relevant; distractor shares "update" |
| `optional-budget-exclusion` | three relevant memories, budget 160 bytes |
| `zero-budget` | `maxBytes: 0` |
| `stopword-346-upstream`, `stopword-346-retry-control` | #346 heading-word filter and its control |
| `same-name-cross-source` | `notes.md` in two discovered directories |
| `stale-memory` | superseded and invalidated notes |
| `conflict-both-sides` | two current notes that disagree |
| `truncated-read` | the only matching word sits past the 64 KB read limit |
| `outside-cwd` | matching notes in a sibling directory outside cwd |
| `zh-en-terms`, `camelcase-identifier` | Chinese + English terms, a camelCase identifier |
| `generic-zh-deposit-1`, `generic-zh-deposit-2`, `generic-zh-reward-positive` | real-run misretrieval (de-identified): read-only frontend estimates vs a deposit note, plus the reward-tag positive control |
| `plain-docs-relevant`, `plain-docs-no-relevant` | plain repo: `README.md` + `docs/*.md`, no ADR, `AGENTS.md`, `memory/` or frontmatter |
| `plain-docs-configured` | the same repo with `docs/` listed as a source (configured control) |
| `scope-unauthorized` | a `shared-project` source the call did not authorize |
| `same-name-cross-scope` | `retry-policy.md` in `global` and `project`, conflicting values |

## 8. Baseline (generated on `f9911cd`, #346 not merged)

Observed values, not expected ones. 14 of 22 cases pass.

This section describes the first baseline. The committed `report.json` was regenerated after #346 and passes 18 of 22. #352 leaves that file unchanged and passes 20 of 22; its [per-case comparison (Traditional Chinese)](ctx-tool-352-relevance.md) uses it as the fixed starting point.

| Group | Pass | P@5 | R@5 | MRR | Post-budget recall | Required coverage | Misretrieval rate |
|---|---|---|---|---|---|---|---|
| zero-config (19) | 11 | 0.767 (n=15) | 0.767 | 0.800 | 0.656 | 1 (n=17) | 0.75 (3 of 4) |
| configured (3) | 3 | 1 | 1 | 1 | 1 | 1 | n/a |

Unauthorized and stale hits: 0. Irrelevant hits: 5. Cases with content-only hits: 6.

Observed failures:

| Case | Outcome |
|---|---|
| `synonym-miss` | `auth-flow.md` not matched |
| `no-relevant-memory` | `db-migrations.md` returned on the body word "update" (score 1) |
| `stopword-346-upstream` | `upstream.md` not matched: all three words are filtered (#346) |
| `truncated-read` | `huge.md` not matched: the word is past the read limit |
| `generic-zh-deposit-1` | deposit note scores 8 on body words only: 前端, 評估, 實作, 確認, api, 契約, 後端, 狀態; reward note scores 5 (前端, 端只, api, 後端, 狀態) |
| `generic-zh-deposit-2` | same pattern, deposit 7, reward 5 |
| `generic-zh-reward-positive` | reward note ranks first on its tag (12); deposit note also returned (6, body words only) |
| `plain-docs-relevant` | `docs/signing-keys.md` not explored: zero-config discovery finds no source in a plain repo |

`camelcase-identifier` passes, but only through the body word "read" (score 1); `retryJitterSeed` itself does not match.

## 9. Example: baseline vs candidate

To show the diff, a throwaway change (not committed) dropped every entry whose terms are all `content:` — roughly what #352 AC9 discusses. Its report:

| | Baseline | Candidate |
|---|---|---|
| Pass | 14 / 22 | 16 / 22 |
| zero-config P@5 | 0.767 | 1 |
| zero-config R@5 | 0.767 | 0.633 |
| Misretrieval rate | 0.75 | 0 |
| Irrelevant hits | 5 | 0 |

More cases pass, yet the gate fails:

```text
blocking: 2
  ✗ stopword-346-retry-control: passed in the baseline, now fails: relevant not in top 5: project:memory/upstream.md (not_matched)
  ✗ camelcase-identifier: passed in the baseline, now fails: relevant not in top 5: project:memory/jitter.md (not_matched)
regressions: stopword-346-retry-control, camelcase-identifier
fixed: no-relevant-memory, generic-zh-deposit-1, generic-zh-deposit-2, generic-zh-reward-positive
diffs: 31
  generic-zh-deposit-1 ranked: "project:memory/deposit-refund.md=8, project:memory/driver-reward.md=5" → ""
  generic-zh-reward-positive precisionAt5: 0.5 → 1
  stopword-346-retry-control recallAt5: 1 → 0
  ...
```

## 10. Adding a case

1. Add the tree and raw task to `CTX_EVAL_CASES` in `fixtures.ts`. Zero-config cases must not set `config` or `scopes`, and must not contain `.ctx/`.
2. Add its semantic labels to `SEMANTIC` in `answers.ts`. Label from the task and the note text, never from the ranking.
3. Bump `CTX_EVAL_FIXTURE_VERSION`.
4. Run with `CTX_EVAL_UPDATE=1`, read the new case in the baseline diff, and record it as observed, failures included.

The [compact output comparison (#389, Traditional Chinese)](ctx-tool-389-compact.md) runs these same cases through the CLI. A changed case also needs its token counts retaken.

## 11. What this does not show

- Offline bytes are not the model's real input, token savings or task success. Native input evidence is #349; real tasks are #274.
- The numbers describe these synthetic cases only.
- The simulated follow-up `get()` in the AC8 tests checks that sources, terms and handles stay available and scoped. It is not a first-query hit and calls no model.
