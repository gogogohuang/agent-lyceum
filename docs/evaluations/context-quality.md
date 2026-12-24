# Evaluation: Context quality baseline (#246)

Offline, deterministic regression tests for the context that Lyceum selects for a wake. They run under the existing Vitest setup. They use synthetic fixtures only: no paid model, no network, no new CLI command, no config field, no production code change.

## 1. What it measures, and what it does not

Three layers are scored separately, so a miss can be traced to the layer that caused it:

| Layer | Question | Seam called |
|---|---|---|
| Retrieval ranking | Did the ranker put the hand-labelled relevant memories in the top K? | `rankMemorySnapshot` (`src/memory-retrieval.ts`) |
| Selector inclusion | After the optional-byte budget, which items are included or excluded? | `selectContext` (`src/context-select.ts`) |
| Provider facts | Does each resolver fact match a fixed environment, and are `unavailable` / `ambiguous` never shown as `resolved`? | `resolveConfiguredProviders` (`src/context-resolve.ts`) |

Not measured:

- **Task success.** Nothing here shows that a model does better or explores less with this context. See section 6.
- **Bytes are not tokens or quality.** `optionalBytes` is the UTF-8 size of the included optional items. A smaller number is not a better result; the target is the smallest context that still holds every required and relevant item.
- **Real-world recall.** Fixtures are small and hand-labelled; the numbers describe these cases only.

## 2. Files

| Path | Role |
|---|---|
| `test/context-quality/metrics.ts` | Pure metric functions (no I/O, no clock) |
| `test/context-quality/memory-fixtures.ts` | Memory cases and `MEMORY_FIXTURE_VERSION` |
| `test/context-quality/memory-harness.ts` | Runs a case through retrieval + selector; builds the report |
| `test/context-quality/provider-fixtures.ts` | Provider cases and `PROVIDER_FIXTURE_VERSION` |
| `test/context-quality-metrics.test.ts` | Unit tests for the metric functions |
| `test/context-quality-memory.test.ts` | Invariants and baseline snapshot for memory cases |
| `test/context-quality-provider.test.ts` | Invariants and baseline snapshot for provider cases (fake git runner) |
| `test/context-quality/__baseline__/memory.json` | Committed memory baseline |
| `test/context-quality/__baseline__/provider.json` | Committed provider baseline |

## 3. Metric definitions

All are in `test/context-quality/metrics.ts`. An undefined ratio is the string `"n/a"`, never `0`. `ranked` lists are de-duplicated (first position wins) before cutting to K. `k` must be an integer >= 1, otherwise `RangeError`.

| Metric | Definition | `n/a` when |
|---|---|---|
| `precisionAtK(ranked, relevant, k)` | relevant hits in the top K / size of the top K | the top K is empty (nothing ranked) |
| `recallAtK(ranked, relevant, k)` | relevant hits in the top K / unique relevant ids | `relevant` is empty |
| `reciprocalRank` (reported as `mrr`) | `1 / (position of the first relevant id in the top K)`; `0` if none is in the top K | `relevant` is empty |
| `setRecall(included, expected)` | expected ids found in `included` / unique expected ids | `expected` is empty |
| `violations(included, forbidden)` | forbidden ids that appear in `included` (sorted, unique) | not a ratio; a list |
| `falseRetrievals(ranked, relevant, k)` | ids in the top K that are not relevant | not a ratio; a list |
| `meanDefined(values)` | mean over the non-`n/a` values, plus `n` (values used) and `na` (values skipped) | mean is `n/a` when `n` is 0 |

Consequences worth knowing:

- Nothing ranked and relevant labels present: precision is `n/a`, recall and MRR are `0` (a miss, not a gap).
- Something ranked and no relevant labels: precision is `0`; recall and MRR are `n/a`.
- Aggregates are means over the non-`n/a` cases, and the report always carries `n` and `na`, so a mean of 0.83 over 6 cases is not confused with 7.

The harness (`test/context-quality/memory-harness.ts`) maps these to report fields:

- `metrics.precisionAtK`, `recallAtK`, `mrr`: computed on the ranked ids with `k = settings.topK`.
- `metrics.requiredRecall`: `setRecall(included, required)`. Required items are kept apart from relevant optional ones.
- `metrics.relevantOptionalRecall`: `setRecall(included, relevant)`, i.e. recall after the selector, not before.
- `violations`: forbidden ids found in `included`. `falseRetrievals`: top-K ids that are not relevant.
- `aggregate.noRelevantMisRetrieval`: the number of cases whose `relevant` list is empty (`cases`), how many of those retrieved at least one top-K item (`casesWithFalseRetrieval`), and which ids they retrieved (`falseRetrievalIds`). The `rate` field divides `casesWithFalseRetrieval` by `cases` and reports `n/a` when no case qualifies.
- `optionalBytes`, `requiredBytes`: selector byte totals. `aggregate.violations` sums violations; `aggregate.optionalBytes` sums optional bytes.

### Per-memory outcome labels (`perId`)

Each fixture memory gets one label, which is how a retrieval miss is told apart from a budget exclusion:

| Label | Meaning |
|---|---|
| `included` | Ranked, and the selector kept it. |
| `selector_budget` | Ranked, but the selector excluded it because of the optional budget. |
| `not_ranked` | Its scope entered the snapshot, but the item was vetoed (for example `status: superseded`), had no keyword match, or fell below top K. |
| `not_admitted` | No configured fixture memory root covers the item's scope, so the harness leaves it out of the snapshot. |

The harness uses `memoryRetrievalRoots` to derive scopes from the synthetic agent's configured memory roots, the same function production uses with the resolved agent configuration (`src/memory-retrieval.ts`). The fixture checks scope admission in an in-memory snapshot.

## 4. Cases

The memory evaluation uses `MEMORY_RETRIEVAL_DEFAULTS`: `topK` 5, weights `title` 3, `tag` 3, `path` 3, `content` 1 (`src/memory-retrieval.ts:33-36`). Its report records these settings and each case's optional-byte budget. Fixtures: memory version 2, provider version 1.

### Memory (7 cases, `memory-fixtures.ts`)

| id | Covers | Baseline outcome |
|---|---|---|
| `general-relevant` | One relevant memory among distractors. The synthetic lead has no shared-memory roots, so the forbidden `shared-project` copy stays out of the snapshot. | Precision, recall, MRR all 1. |
| `no-relevant-memory` | No memory relates to the query; anything retrieved is a false retrieval. | One false retrieval: `global:mirror-bathroom.md` matches "mirror" in its path. `project:calibration-lab.md` matched one body word and is dropped since #352. Precision 0; recall, MRR `n/a`. |
| `synonym-miss` | Query says "login", memory says "authentication". | Found through the built-in alias since #352; precision, recall, MRR all 1. Synonyms outside the built-in list still miss. |
| `superseded-memory` | A `status: superseded` memory that still matches the query (forbidden). | Never ranked or included; the current memory is rank 1. |
| `cross-scope-conflict` | Global and project memories contradict each other. | Both included. The fixture lists the conflict (`conflicts`, with scopes); the system does not resolve it. |
| `optional-budget-exclusion` | Two relevant memories; budget 400 bytes fits one. | Second is `selector_budget` (retrieval found it); `relevantOptionalRecall` 0.5. |
| `required-over-budget` | A required item bigger than the budget (600 bytes). | Required item still included; budget is spent only on optional items. |

Baseline aggregate (`__baseline__/memory.json`): precision 0.857 (n 7); recall, MRR 1 (n 6, na 1); `requiredRecall` 1 (n 7); `relevantOptionalRecall` 0.917 (n 6, na 1); violations 0; optional bytes 2349. The no-relevant case misretrieval rate is 1 of 1 (100%).

### Provider (13 sub-cases, `provider-fixtures.ts`)

The provider tests use a fixed clock and take workspace settings from the fixture when supplied. A fake git runner records calls, and the tests assert that the only subcommands used are `rev-parse` and `remote`.

The provider snapshot records the fixed clock and each case's provider and environment settings. To trace Git-dependent drift, check the scripted responses in `test/context-quality/provider-fixtures.ts` and the injected runner that looks them up by command arguments in `test/context-quality-provider.test.ts`.

| Provider | Sub-cases |
|---|---|
| `repository` | `repository-normal`; `repository-normal-userinfo-stripped` (credentials never reach the value); `repository-missing-not-work-tree`; `repository-missing-bare-repo`; `repository-missing-no-origin`; `repository-ambiguous-no-repo-segment`; `repository-ambiguous-local-path` |
| `workspace` | `workspace-normal`; `workspace-missing-no-head`; `workspace-missing-malformed-head` |
| `verification_environment` | `verification-environment-normal`; `verification-environment-missing-no-package`; `verification-environment-missing-dir` |

Baseline: 13 of 13 expected facts match, 0 mismatched.

## 5. How to

### Run

Run from the repository root with the repository's locked dev dependencies, including Vitest, already available locally. The commands below assume that setup for offline use.

```
npx vitest run test/context-quality-*.test.ts
```

### Add a fixture

1. Append a case to `MEMORY_CASES` (`memory-fixtures.ts`) or `PROVIDER_CASES` (`provider-fixtures.ts`). Use synthetic text only; no secrets or real customer data.
2. For a memory case, set the query, fixed memory inputs, `relevant`, `required`, `forbidden` and `budget`. Use `limitation` to describe a known miss. Memory IDs use `<scope>:<relative path>`. For a provider case, set the provider list, fixture environment and expected status, reason or value for each fact. Use `<DIR>` for the temporary case directory in expected values. The harness normalizes the actual directory to that placeholder before comparing values.
3. Increment `MEMORY_FIXTURE_VERSION` or `PROVIDER_FIXTURE_VERSION`.
4. Run the focused tests and inspect the snapshot mismatch in Vitest output. Once the assertions pass and the remaining mismatch looks expected, follow the baseline update steps below.

### Change weights, top-K or a budget, and compare

1. Change the setting. The memory test builds `settings` from `MEMORY_RETRIEVAL_DEFAULTS`; to try other values locally, change the values in that `settings` object (`test/context-quality-memory.test.ts`). A budget is the `budget` field of a case.
2. Run the focused tests and inspect the mismatch in Vitest output. Compare `ranked`, `perId` and metrics per case, then check `aggregate`. Use the committed baseline as the reference for deciding whether the result improves quality.

### Update and review a baseline

Run the command for the affected baseline.

```sh
npx vitest run test/context-quality-memory.test.ts -u
npx vitest run test/context-quality-provider.test.ts -u
```

Review the tracked diff after Vitest writes the snapshot.

```sh
git diff -- test/context-quality/__baseline__/
```

Run the focused tests again with snapshot comparison enabled using the command under **Run**. Accept the baseline by committing it alongside the fixture or test changes after reviewing the diff and confirming the tests pass.

### Hard invariants versus baseline drift

- **Plain assertions:** tests check inclusion of fixture-labelled required IDs and exclusion of fixture-labelled forbidden IDs. The superseded fixture stays out of ranking and selection. The oversized required item stays included while optional bytes stay within the case's budget. Provider tests check expected fact status, reason and value. The unavailable and ambiguous cases require an absent value. Tests also cover credential stripping in the synthetic remote case, repeatability on fixed inputs, and metric calculations.
- **Baseline drift (snapshot, human-reviewed):** metric values, ranked order, byte totals and the aggregate. A diff here needs a decision, not an automatic update.
- Known misses stay in the baseline as a limitation; do not change retrieval just to make a case pass.

## 6. When a real runtime A/B is needed

The harness checks repeatability on fixed inputs, asserts fixture invariants, and records measured quality on labeled cases in the baseline. Run a real runtime A/B to evaluate reduced exploration, fewer wakes, or better task outcomes. Keep the model and version, task set, and environment (repository state, tools, sandbox) fixed. Vary only the context setting and use an independent grader that differs from the model under test. Record cost and wake counts separately from quality. See the follow-up section of issue #246.

This MVI itself uses no paid model, no network call and no new CLI command or config field.
