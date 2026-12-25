# Independent review

Use the same absolute Home, project and full ID as [status](status.md). Run from the skill directory. These checks never start a reviewer.

```sh
node scripts/status.mjs show --home "$H" --project "$P" --run "$ID"
node scripts/status.mjs gate --home "$H" --project "$P" --run "$ID"
node scripts/review.mjs candidates --home "$H" --project "$P" --run "$ID"
```

Keep the configured pipeline. If active, wait. If interrupted, see [recovery](recovery.md). Never resubmit its verdict, a passing gate, a rejected unchanged head or an exhausted review budget. Respect the two-round limit and any lower project limit. If history is unclear, ask for evidence before spending quota.

Without a pipeline, check blockers and excluded roles. Prefer a project reviewer on a different runtime who did no work on this run. Doctor probes binary availability, which cannot establish login or remaining quota. The CLI enforces independence and budget at submission. If no eligible candidate exists, explain the blocker and request human review or a configured independent reviewer.

Explain who will run, which provider may receive the task, context, repository contents and committed diff, and the quota cost. Only after explicit authorization for that reviewer and run, outside a Lyceum worker, run once with REVIEWER set to the approved name.

```sh
node scripts/review.mjs submit --home "$H" --project "$P" --run "$ID" --reviewer "$REVIEWER" --authorized
```

This calls a model and can record a review. Report the verdict and data.gate.passed separately. Repeat show for delivery and human review requirements. On interruption or an unreadable gate, check gate and show before considering any retry. For changes requested, discuss the findings and use [a follow-up](resume.md) on the original run. Never merge automatically.
