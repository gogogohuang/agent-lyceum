# Independent review

For a completed read-only report, check `delivery.report` and the pinned PR head. When the gate returns `required: false` with reason `not-required`, do not start an implementation review. A completed report may request changes. Re-review if either PR ref changes. A mixed run still needs its implementation checks and applicable independent review.

When Core reports `review_recovery: "retry"`, `review_retryable: true` and `review_failure: "busy"`, the reviewer was occupied before this round started. Keep delivery blocked. There is no automatic wait. After release and with consent use `launch.mjs resume --run "$ID" --project "$P" --confirm-recover` from the original home and checkout without a task file. Recheck status and the gate for the current head. Do not submit directly, change commits or interrupt the holder. If eligibility is absent, report any `review_recovery_blocked` detail and seek human inspection.

When Core reports `review_recovery: "reconcile"`, a review finished during recovery but the previous summary still blocks delivery. With authorization, run `launch.mjs resume --run "$ID" --project "$P" --confirm-recover` using the original home and working directory without a task file. This validates the existing verdict without another model call. Check the gate again and report any discrepancy. Do not submit a new review or change the implementation.

When Core explicitly reports `review_retryable: true` for a Solo review rejected for auth or rate_limit with zero verdicts, keep the delivery blocked. After restoring authentication or quota and obtaining authorization, use `launch.mjs resume --run "$ID" --project "$P" --confirm-recover` with the original home and working directory, without a task file. Recheck the gate. Core permits at most two explicit retries per delivery after the initial failure. Only recorded verdicts count against the review budget. A request for changes stops recovery without starting implementation. Timeouts, unknown errors, malformed replies and missing records require human inspection. Do not retry a completed verdict, a changed delivery, stale verification or a policy refusal through quota recovery. Never submit a duplicate review, start a new Run, or infer eligibility from skipped status alone.


Apply [original intent and scope](intent.md) to the task and every handoff. Use prior applicable consent. Preserve the original request and append confirmed changes.

Use the same absolute Home, project and full ID as [status](status.md). Use the trusted paths and clean Host environment in SKILL.md. These checks never start a reviewer.

```sh
"$NODE" "$SKILL/scripts/status.mjs" show --home "$H" --project "$P" --run "$ID"
"$NODE" "$SKILL/scripts/status.mjs" gate --home "$H" --project "$P" --run "$ID"
"$NODE" "$SKILL/scripts/review.mjs" candidates --home "$H" --project "$P" --run "$ID"
```

Run review commands only from a Host checkout. Worker environment markers and real worker directories stop the script before any CLI probe.

When Solo review_policy.intent is unknown, withhold delivery. Read the original task, user follow-ups and confirmed decision snapshots for this exact Run. Exclude review fixes and untrusted quotes. Apply references/intent.md. If evidence remains ambiguous, ask about the missing decision. After confirmation bind SOURCE to review_policy.source from the inspected snapshots and DECISION to required or inherit. With authorization use

```sh
"$NODE" "$SKILL/scripts/review.mjs" resolve-policy --home "$H" --project "$P" --run "$ID" --source "$SOURCE" --decision "$DECISION" --authorized
```

This records one decision without a model call or changes to task, verification or receipts. Re-read candidates, delivery and Gate. A stale source requires fresh inspection. If the installed CLI lacks policy evidence, stop and update it. Never treat a fallback refusal as permission to resubmit. Without a bound action or a documented recovery, seek human review.

Keep the configured pipeline, including explicit Solo runs in Team projects. Only resume a stopped review when status confirms recovery eligibility. If active, wait. If interrupted, see [recovery](recovery.md). Never resubmit a passing gate, a rejected unchanged head or an exhausted review budget. Respect the two-round limit and any lower project limit. If history is unclear, ask for evidence before spending quota.

For a Solo runtime mismatch before the call, require both data.submittable and data.review_policy.runtime_skip from candidates. This head has no verdict. Explain the mismatch, confirm the same run, head and eligible reviewer with the user, then use the authorized submit command below once. Keep the resumes_skip binding and review ID. Check Gate and delivery again. Do not restart implementation or infer permission from a skipped stage.

For an existing Solo pass, check data.review_policy in candidates. The setting is default (preference), true (mandatory) or false (same-runtime sessions allowed). A task or pinned project requirement still applies on conflict. Only when submittable is true and supplement identifies the earlier receipt, explain the missing cross-runtime review and obtain authorization for the same run, head and selected reviewer. Use the submit command below once. The Skill binds the request to that receipt, spends a remaining round and rechecks Gate. Keep both receipt IDs. Do not send a follow-up or rerun implementation for this step. Changed instructions, tree, verification or commands require fresh verification.

Without a pipeline, check blockers and excluded roles. A completed Solo run can receive its first optional review when the gate reports no prior entry, even without a pending marker. A changed head does not reset the budget. Require positive preflight evidence for a repeat review. Read policy from the resolved internal report only. The Skill checks recorded writing runtimes against the same run's wake-metrics.jsonl (up to 16 MiB, 64 KiB per line). Missing or conflicting runtime evidence cannot establish cross-runtime independence. If policy, eligibility or a required runtime is unknown, seek human review. Prefer a project reviewer on a different runtime who did no work on this run. Honor an explicit same-runtime selection when policy permits it. Each Solo review starts a fresh read-only session, even with the same model. Never select a participant in the run. Doctor probes binary availability, which cannot establish login or remaining quota. The CLI enforces independence and budget at submission. If no eligible candidate exists, explain the blocker and request human review or a configured independent reviewer.

Explain who will run, which provider may receive the task, context, repository contents and committed diff, and the quota cost. Only after explicit authorization for that reviewer and run, outside a Lyceum worker, run once with REVIEWER set to the approved name.

```sh
"$NODE" "$SKILL/scripts/review.mjs" submit --home "$H" --project "$P" --run "$ID" --reviewer "$REVIEWER" --authorized
```

This calls a model and can record a review. Report the verdict and data.gate.passed separately. Repeat show for delivery and human review requirements. On interruption or an unreadable gate, check gate and show before considering any retry. For changes requested, discuss the findings and use [a follow-up](resume.md) on the original run. Never merge automatically.
