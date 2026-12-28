# Solo verification evidence

Use the Lyceum Skill for everyday tasks. For internal examples, set `LYCEUM_CLI` to the absolute path of `dist/src/cli.js` in the matching built package. Run from the target project and replace angle-bracket placeholders first.

## Verify a Solo investigation

Enable the Solo pipeline and configure its reviewer. In a clean repository where the first line of src/a is abc, save the following as task.md outside the checkout. This example assumes no configured verification commands.

```markdown
---
workflow: investigate
verify_done: {version: 1, kind: investigation, scope: [src], checks: [], fixtures: [], risks: []}
---
## Acceptance criteria
- AC-01 Confirm | {"path":"src/a","start":1,"end":1,"expected":"abc"}
```

Run `node "$LYCEUM_CLI" run --agent <role> --task-file <path>`. To add another requirement, put the acceptance heading and a new row with a distinct ID such as AC-02 in a separate file and run `node "$LYCEUM_CLI" resume <id> --task-file <path>`. The new attempt needs fresh evidence. Omit verify_done on new tasks to keep the legacy workflow.

For the final cause report, copy the current nonce into every JSON row. Use lowercase `Status: pass` for the workflow and uppercase `PASS`, `FAIL`, `BLOCKED` or `NOT RUN` for JSON. Replace `NONCE` below and write the sections without code fences.

```markdown
## Workflow evidence
Stage: cause-report
Status: pass
FINDINGS {"facts":["obs.AC-01"],"hypotheses":[]}
## Verify done
[{"nonce":"NONCE","id":"AC-01","method":"observation","expected":"abc","actual":"abc","status":"PASS","ref":"obs.AC-01"}]
```

Include every observation ref exactly once in facts, including earlier criteria on resume. Command rows use `check.1`, `check.2` and so on in configured order and stay out of facts. Legacy local reports can still cite the observed path, lines, revision, repository, scope and values. “Observed facts” alone is insufficient. An unavailable optional shared handoff can be noted in the narrative. Missing required evidence still blocks acceptance.

In run detail, select a stage and expand a criterion to compare expected and actual results. Reverify refreshes the evidence against current inputs. Resume starts work. Check blockers before retrying. A completed stage alone does not prove mandatory checks, review approval or delivery to the requested ref.

Use `node "$LYCEUM_CLI" eval replay <run-directory> --json` offline. Exit 0 means historical PASS. Exit 1 means the evidence did not pass. Keep the original directory and review files intact. Missing required records block validation. Even a passing archive cannot establish where the branch points today.

### Choosing the evidence

Use a nonempty scope and unique entries in checks, fixtures and risks. Keep command names aligned with project verification. For a read-only investigation, each literal observation identifies a tracked path, an inclusive line range and the expected text. Separate facts from hypotheses. If the answer requires an inaccessible PR or dataset, leave the task blocked. A local string match cannot confirm that external source.

For a machine-output investigation, configure a verification command such as `unit` and set `checks: [unit]` and `fixtures: ["probes:PIN"]` as described under Task examples. Put a line such as `INVESTIGATION {"externalSources":[],"machineCases":["json","csv"]}` before the acceptance heading. Use the matching ordered cases in the pinned probe plan. See test/solo-evidence-machine.test.ts for the complete fixture and the probes digest. Preserve the probe sidecar with the archive.

Choose report with estimate effort or size for estimates. Use history for a commit rewrite and verify the requested ref in its intended repository even if you have a bundle. For code-review, retain the original findings and identify the new head used to retest them. A completed review may still request changes. For implementation, declare applicable api, race and ui risks. A clean Git tree alone does not establish the state of ignored dependencies or external services.

### Task examples

Use exactly one `## Acceptance criteria` heading per task or follow-up. Each row maps to an observation as above or a configured command, for example `- AC-02 Run regression | {"check":"unit"}`. Reserve command names and never reuse an AC ID. Reverify reads existing evidence and does not rerun tests.

To adapt the first example, replace the two frontmatter fields with one pair below. These are templates. Configure unit first. Replace PIN with the lowercase SHA-256 of the exact bytes of solo-probes.json committed at the base, including its final newline. Replace ORIGINAL with the full original commit ID and choose the actual target branch.

```yaml
workflow: feature
verify_done: {version: 1, kind: report, estimate: effort, scope: [src], checks: [unit], fixtures: [], risks: []}
```

```yaml
workflow: refactor
verify_done: {version: 1, kind: history, originalTip: ORIGINAL, targetRef: refs/heads/clean, scope: [src], checks: [unit], fixtures: ["probes:PIN"], risks: []}
```

```yaml
workflow: fix
verify_done: {version: 1, kind: code-review, scope: [src], checks: [unit], fixtures: ["probes:PIN"], risks: [api]}
```

```yaml
workflow: feature
verify_done: {version: 1, kind: implementation, scope: [src], checks: [unit], fixtures: ["probes:PIN"], risks: [api, race, ui]}
```

Implementation and code review require at least one applicable risk. Probe fixtures define version 1, overlay, oracle, cases and findings. Use distinct passing and failing observations. Keep implementation test overlays under test/. Probe execution requires OS isolation. Missing isolation blocks proof. History expects linear commits with subjects and checks each commit and the final tip. Implementation compares failing base and passing final code. A disputed finding needs a distinct mutant and a passing rerun after restoration. See test/solo-evidence-{implementation,history,code,report}.test.ts for working test inputs and scripted responses.

When a check is stale, inspect the source SHA, worktree changes, verification settings and runtime before retrying. Retain task, follow-ups, state, result, journal, snapshots, proofs and review receipts together at the original location. Historical replay checks internal consistency. It cannot authenticate an archive or independently inspect current external data.
