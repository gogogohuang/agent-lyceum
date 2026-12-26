# Understand, constrain and verify the request

Use these rules for Solo, Team and follow-ups. The host does this work. No extra Skill, Persona, model, service, plan approval or project configuration is needed.

1. Read the original request, subsequent user clarifications, parent and relevant child acceptance criteria. Check existing code, tests, docs and decisions read-only before asking. Separate confirmed requirements from assumptions. For a reproducible defect with a clear expected result, proceed directly when authorized. Resolve technical details from the repo.
2. Ask only about a remaining outcome-changing ambiguity or a major decision. For “改善登入體驗” ask which user problem to solve before adding a provider or redesigning the screen. For an otherwise clear request involving a breaking API change ask only about compatibility, with the effect of preserving or changing the contract. Pause affected edits and dispatch, including dependent tasks. Continue independent authorized work. Preserve Team, access, external and irreversible action consent. Reuse existing applicable authorization.
3. Save the sanitized request, confirmed decisions in order, assumptions, source revisions, allowed paths, exclusions and observable criteria in the task's Intent section. Preserve all constraints in every handoff. Assign each worker its subset of criteria and paths, requiring the same boundaries across wakes and a stop on scope expansion. Include the original criteria in review. No unrelated fixes or refactors. For necessary out-of-scope work describe the impact and ask before expanding. On clarification append the decision and updated criteria to the same task via the existing answer or resume flow. Preserve the Run ID. Never modify an immutable past task, silently discard prior restrictions or start duplicate work.
4. Before claiming delivery, independently compare the user's words, confirmed clarifications, actual base-to-head diff, observed behavior and tests. Read the current Run and review evidence. Check for missing behavior, wrong outcomes and extra changes even if tests and review passed. Do not accept a worker's report alone. Include observations and concrete evidence for each ID. Extract the existing Intent JSON to a private file and prepare the independent report outside the checkout. Use full commit IDs from the current delivery. For missing v1 evidence, flag the gap and withhold delivery until verified.
5. Run `"$NODE" "$SKILL/scripts/intent.mjs" check --cwd "$REPO" --base "$BASE" --head "$HEAD" --contract "$CONTRACT" --report "$REPORT"`. The checker verifies committed file scope and coverage. The host judges semantic correctness and verifies actual evidence. Report every criterion as pass, fail or unknown, citing evidence. Require data.verdict=pass, no unresolved decision, and the current Core delivery gate before declaring deliverable. A successful invocation alone proves nothing. Missing evidence, a stale revision, unresolved scope, or a mismatch blocks delivery. Correct or supplement evidence on the original task and recheck. Read-only progress queries never trigger remediation.

Example Intent JSON stored in the task. Paths are repository-relative files or directories. Exclusions win.

```json
{"request":"Preserve the login form after timeout","clarifications":["Retain email only"],"assumptions":[],"sources":["Issue 12 AC1"],"allow":["src/login","test/login"],"exclude":["src/login/providers"],"criteria":[{"id":"AC1","expected":"After timeout the email remains, password clears"}]}
```

Example report. Replace placeholders with current independently checked evidence. Use fail for a demonstrated mismatch and unknown for unavailable evidence.

```json
{"base":"BASE","head":"HEAD","diffReview":"Only the login timeout handler and regression test changed","checks":[{"id":"AC1","observed":"Timeout retained the email and cleared the password","verdict":"pass","evidence":["test/login/timeout.test.ts, timeout case passed"]}]}
```
