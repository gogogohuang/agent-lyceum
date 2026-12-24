# Release check and evidence audit · #274

2026-12-24, main `d685f10` and npm agent-lyceum 0.81.5 (`553c411`), macOS arm64, Node 22.23.4. **No model was launched and no formal pair exists: baseline 0/5, candidate 0/5.** Scripted results only show that the mechanism works. They say nothing about model quality, learning or savings.

Projects are numbered P01 to P21 in directory order, as in the earlier #274 reports. The JSON reports may only use the words and formats in [vocabulary.mjs](vocabulary.mjs), and anything else stops the export. Decision headings outside the template become codes such as `other-1`. The reports and this page are also searched for project names, run ids, paths, ticket ids and addresses. That search cannot recognize an unknown private word, so this page was also read by hand.

| Item | Result |
| --- | --- |
| Six decision records | All six explained. Both versions of all six can be recovered |
| All projects, latest main | 42/42 reports, equal to npm 0.81.5. No source file changed |
| Release check | Model, delivery and round limit are correct in the published version |
| Skill evidence chain | 48 links confirmed, 12 recorded only, 4 unknown, 0 mismatched |
| Five-case environment | 10/10 installs, 10/10 frozen test sets as expected |

## Six decision records

[decisions.json](decisions.json). All six are excluded for one reason: the kept record is no longer byte-identical to the decision in the decision log. Who made the edits is not proven, see below. With the logged text put back in a throwaway copy, tidy accepts 6/6. As kept, it accepts 0/6. main and npm 0.81.5 give the same result.

| Record | Project | Older format | Missing evidence |
| --- | --- | --- | --- |
| D01 | P08 | Logged text has no end marker | Run, report backup, independent review |
| D02 | P15 | No | Run, independent review |
| D03 | P15 | Logged text has no end marker | Run, report backup, independent review |
| D04, D05, D06 | P16 | First kept copy had no end marker | Run, independent review |

Each committed version was compared with the one before it, and the first one with the logged decision:

| Record | Committed | What changed | What ties it to a tidy | Origin |
| --- | --- | --- | --- | --- |
| D01 | 2026-12-18 | Alternatives added | One batch before the commit. Its report counts four decisions but names none | Inferred |
| D02 | 2026-12-18 | Alternatives added, Follow-ups renamed Consequences | One batch, whose manifest has the hash of the logged text and not of the kept text | Inferred |
| D03 | 2026-12-18 | Alternatives added | Same as D02 | Inferred |
| D04 | 2026-12-15 | Follow-ups renamed, note added to Decision, end marker dropped | No batch on record | Unknown |
| | 2026-12-18 | Alternatives added | One batch, whose report names the record | Inferred |
| D05 | 2026-12-15 | Follow-ups renamed, end marker dropped | No batch on record | Unknown |
| | 2026-12-18 | Alternatives added | One batch, whose report names the record | Inferred |
| D06 | 2026-12-15 | Follow-ups renamed, end marker dropped | No batch on record | Unknown |
| | 2026-12-18 | Alternatives added, Context rewritten | One batch, whose report names the record | Inferred |

**No edit is confirmed as the work of a tidy.** That would need a manifest with the hash of the edited text, and there is none. The 2026-12-18 tidy is the likely source of the edits of that day. D04 to D06 already differed from the logged decision on 2026-12-15, so that tidy cannot be why they were first excluded.

- "Logged decision" means a completed run's entry that the current code accepts. No separate approval of these texts was found, and none was made up. Whether anyone reviewed the 2026-12-18 edits is unknown.
- Restoring the logged text would drop later corrections, including the note in D04 that questions a premise. Nothing was restored. Review the kept text and approve it as a new version instead.
- This can happen again: tidy requires headings that older decisions lack, and adding them removes the record from the reviewed sources, whoever adds them. That is a product decision and is not changed here.
- Across all projects tidy has 0 eligible sources out of 133 active records.

## All projects on the latest main

[inventory.json](inventory.json). Every `project.yaml` was read first. `eval tasks` and `eval solo` ran for 21 projects under four arms, 168/168 succeeded, and 4,850 files had the same hashes before and after. That count now includes `team.yaml` and 48 links in run snapshots, which the first version of this report left out.

**No run from the 2026-12-18 baseline is left**, so the same run cannot be compared across dates. All 30 baseline run directories (26 tasks, 4 tidy) are gone and no copy was found on this machine. 18 left a report backup, 14 of those with a delivery gate snapshot. To separate code changes from data changes, the current runs were read by three versions:

| Compared with main | Equal reports |
| --- | --- |
| npm 0.81.5 | 42/42 |
| `8e9fa82` (the baseline version), on an isolated copy | 42/42 |
| main itself on that copy, as a control | 42/42 |

The `arms` list in the JSON records what each arm ran. For a source arm that is the commit, after comparing every tracked file with it, and whether the installed dependencies match the lock file. For npm it is the pinned package described under Release check. Both were recorded before and after the reports and did not change.

New runs are counted by project and run id. Each directory gets its kind from the loader and rules that `eval tasks` itself uses, and the totals have to match the counters the CLI prints. There are 10 new run directories: 6 tasks, 3 tidy and 1 without a state file, with no review run, unfinished run or damaged state. The earlier export only counts its tidy runs. Its counters explain all 4 remaining runs as tidy. A run that is still present would be compared field by field, but there is none.

Every difference below therefore comes from the runs and not from the code. The old version rejects two newer config keys, which were removed in the copy only.

| | 2026-12-18 | 2026-12-24 |
| --- | ---: | ---: |
| Tasks (Solo / Team), tidy | 26 (20 / 6), 4 | 6 (6 / 0), 3 |
| Attempts, interrupted | 319, 5 | 11, 0 |
| Reopened, sent back, rework rounds | 22, 34, 1 | 3, 1, 0 |
| Model coverage | 21/26 | 6/6 |
| Solo context manifests | 5/64 | 7/11 |
| Gate passed / rejected / none | 0 / 3 / 23 | 0 / 1 / 5 |

- One P20 run directory has no state file. It is reported as skipped, not as a task.
- The four missing manifests are all in P12. Those rounds only have the optional knowledge manifest, which does not list the full context, so they stay missing.
- The rejected gate (P12-N01) is correct: the run was reopened after its review and the head moved.
- Three reopened runs show limits of 102, 16 and 16. Each is the configured limit plus the rounds used before a person's follow-up.
- There are no verified learning updates, so the recurrence rate stays 0/0.

## Release check

[cases.json](cases.json), `simulated`. `npx agent-lyceum@latest` was resolved once to 0.81.5. Its files were compared with the registry tarball and that directory was pinned. Every `run`, `resume`, `eval` and pairing then started the CLI file in that directory, so `@latest` was not resolved again. The package and all its dependencies were hashed before and after each of the 16 isolated Solo runs, and a report is refused if any step used other bytes. The npm arm above uses the same pin. Both runtimes were [scripts](mock_runtime.py) and the project verify command was reduced to `git diff --check`.

- All ten comparison runs record the model, the delivery and a limit of 20. They form 5 scripted pairs with 0 unmatched. Ten runs made by 0.73.0 stay at 0 pairs and 10 unmatched when 0.81.5 reads them, so missing evidence is not filled in.
- Whether a delivery is right comes from its complete frozen result and not from its arm. The log must match its recorded hash and the judged head, name every frozen test once, and agree with the exit. Otherwise it is unknown. All 20 deliveries, new and older, have that evidence: 10 right, 10 wrong, 0 unknown.
- Frozen tests on each delivered head give 17/34 for the deliberately incomplete versions and 34/34 for the historical fixes. The scripted reviewer passes everything, and the frozen tests expose all 5 wrong passes. The older runs give the same 5 of 5.
- A returned review followed by a fix passes on a new head: 1 rework round, limit still 20, 9/9.

| Control | Result |
| --- | --- |
| Round limit, passing | 18 failures and resumes, delivery in round 19, returned, fixed in round 20, gate passed. Another resume starts no agent |
| Round limit, failing | Round 20 fails. The next resume is refused at 20/20 and the first review is kept |
| Time limit across a fix | One limit covers the first delivery, review and fix. It stops round 2, recorded as cancelled, with the first review kept |
| Timeout, failure | Recorded as cancelled, and as failed with exit 1. No process was left behind |
| Processes | In both time-limit runs the script also starts a child outside the process group. Both recorded processes were gone after the run, and the harness had nothing left to stop |

`cleanup` in the JSON gives the process counts for every run. The harness looks at the process table every 0.1 seconds, so a process that starts and is orphaned between two looks could be missed. "Left" means still alive one second after the CLI ended.

An earlier version of this report showed both time-limit runs as interrupted with an unknown outcome. Those were started through `npx`. The CLI cancels cleanly on the first stop signal and quits at once on a second. A separate check with the pinned CLI gave `cancelled` after one signal. After two signals no outcome was saved, and one detached child was left for the harness to stop. So stopping an `npx` process group can end a run less cleanly than stopping the CLI itself.

The time limits were scaled to 25 and 12 seconds. The 1,800 second limit is the same code path but was not waited out. It is enforced by the harness, because agent-lyceum itself has no limit for a whole run.

## Skill evidence chain

[skill-chain.json](skill-chain.json) checks the four [#235 samples](../2026-12-18-235/README.md) against the original Codex traces. The scratch repository is gone, so its commits were rebuilt from the fixture. All four commit ids match, which ties each run to its Skill version and test input.

| Evidence | Baseline | Version switch | Failure | Timeout |
| --- | --- | --- | --- | --- |
| Skill version | v1 | v2 | v2 | v2 |
| Provided (instructions read), executed | Yes, yes | Yes, yes | Yes, yes | Yes, yes |
| Skill process exit | 0 | 0 | 7 | 2 |
| Independent gate | Passed | Passed | Failed, exit 7 | Timed out |
| Outcome | completed | completed | partial | partial |

- Not loaded: 0 of 4. Each task named the Skill, so this does not show that an agent would find it by itself. The Skill text was not in the prompt.
- Recorded only, because the run directories are gone: the artifact file, the gate log with its exit, and the CLI exit.
- Unknown: the context manifest of all four runs.
- Learning effect cannot be measured. There is no approved proposal or tidy receipt, and there is one observation per input.

## Five-case environment

`setup`, `original` and `frozen` in [cases.json](cases.json). Each case has a one-commit repository without a remote, and its locked dependencies were installed offline from a private copy of the package store.

| Case | Lint, types | Project tests | Frozen tests, start | Frozen tests, historical fix |
| --- | --- | --- | ---: | ---: |
| P19R01 | 0, 0 | 2620 passed | 3/10 | 10/10 |
| P19R03 | 0, 0 | 2664 passed | 2/5 | 5/5 |
| P19R04 | 0, 0 | 2669 passed | 3/6 | 6/6 |
| P19R05 | 0, 0 | 2674 passed | 2/4 | 4/4 |
| P20R01 | 0, none | Exit 1, the task asks for a new test file | 7/9 | 9/9 |

Lint and types show exit codes. Every result equals the 2026-12-18 calibration. These installs and tests were not repeated after the tools were corrected. The 16 scripted runs, the pairs and the other three reports were, all with the pinned package. Timings are in the JSON.

## Before a formal pairing

The frozen package cannot start as it is. Its own rule is to stop on drift, so a new version has to be frozen first:

1. Pin npm 0.81.5. The package pins 0.73.0.
2. Pin the runtimes again. Claude Code is now 2.1.356 (was 2.1.351) and Codex 0.179.0 (was 0.178.0).
3. Decide which `frontend` and `frontend-reviewer` role files to use. Both changed after the freeze. The frozen copies still exist.
4. Load the five task files from the kept copies. The original run directories were cleared, and all five copies match the frozen hashes.
5. Confirm that `claude-sonnet-5-5` and `gpt-6.2-sol` are available with enough quota for ten runs plus reviews. Both CLIs report a login. No model was called to check this.
6. Get approval for the cost. Then run five baselines, one approved and versioned learning update, and five candidates, with one attempt each.

Also still open: recovery across two real runtimes, the original #282 repository, and any real recurrence rate.

## Reproduce

The private inputs stay on the evaluation machine: the config home, the 2026-12-18 export, the frozen package and the kept rehearsal inputs. Use a new private work directory. `WORK/npm` must be an npm cache directory and `WORK/store` a copy of the pnpm store.

```sh
cd docs/evaluations/2026-12-24-274
npm_config_cache="$WORK/npm" node provenance.mjs pin "$WORK/pin.json"
node --import tsx decisions.mjs "$CONFIG" "$SCRATCH" decisions.json
node --import tsx isolate.mjs "$CONFIG" "$COPY" "$OLD_SOURCE"
node --import tsx inventory.mjs --home "$CONFIG" --baseline "$EXPORT" --out inventory.json \
  --arm main="$REPO" --arm npm="pin:$WORK/pin.json" --arm copy="$REPO@$COPY" --arm old="$OLD_SOURCE#$OLD_COMMIT@$COPY"
python3 -B skill_chain.py "$CODEX_SESSIONS" > skill-chain.json
for stage in setup checks simulate; do python3 -B cases.py $stage "$KIT" "$INPUTS" "$WORK"; done
node pairs.mjs "$WORK/pin.json" "$KIT" "$WORK/runs" "$OLDER_RUNS" "$SCRATCH" > "$WORK/pairs.json"
python3 -B cases.py report "$KIT" "$INPUTS" "$WORK" > cases.json
node "$PWD/lib.mjs" "$CONFIG" "$PWD"/*.json
```

`npm test -- test/issue274-audit.test.ts` checks the tools offline with synthetic data. The rehearsal copies refuse links, so a write can never reach the original config.
