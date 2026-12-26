# Continue the same task

For response-only follow-ups, state the current goal in the user's terms. Keep old examples and file names in Scope, not in the assignment title. Verify a no-file-change requirement by comparing the before and after trees and working copies. Core can add an empty closing commit. Require an unchanged HEAD only if explicitly requested, and flag any conflict before dispatch.

When Core reports `review_recovery: "reconcile"`, the first review finished after quota recovery but the previous summary still blocks delivery. With authorization, run `launch.mjs resume --run "$ID" --project "$P" --confirm-recover` using the original home and working directory without a task file. This validates the existing verdict without another model call. Check the gate again and report any discrepancy. Do not submit a new review or change the implementation.

When Core explicitly reports `review_retryable: true` for a quota-rejected Solo review with zero verdicts, keep the delivery blocked. After quota recovery and authorization, use `launch.mjs resume --run "$ID" --project "$P" --confirm-recover` with the original home and working directory, without a task file. Recheck the gate. Never submit a duplicate review, start a new Run, or infer eligibility from skipped status alone.


Apply [original intent and scope](intent.md) to the task and every handoff. Use prior applicable consent. Preserve the original request and append confirmed changes.

Set FILE to the absolute private input path. Use the original home and project. Apply the same permissions and pre/post acceptance checks as for launch. For a Team run obtain Team consent and include `--allow-team` on resume. Never change modes or agents on a follow-up.

- Look up an explicit ID or name with `"$NODE" "$SKILL/scripts/launch.mjs" match --cwd "$REPO" --home "$H" --project "$P" --run "$ID"`. Otherwise use `"$NODE" "$SKILL/scripts/launch.mjs" match --cwd "$REPO" --home "$H" --project "$P" --query-file "$FILE"` on a private file describing the original work. Compare the returned summary with the request. A likely match requires confirmation. If missing or ambiguous, show candidates and ask. Do not create another run.
- Running means report progress only. Waiting means follow references/recovery.md to answer the existing questions.
- For interrupted or unsuccessful work, explain why it stopped and obtain consent. Use `"$NODE" "$SKILL/scripts/launch.mjs" resume --cwd "$REPO" --home "$H" --project "$P" --run "$ID" --confirm-recover`. This continues pending work only. Keep any follow-up until completion.
- After end_reason done, prepare the scoped, sanitized follow-up using assets/task-template.md and run `"$NODE" "$SKILL/scripts/launch.mjs" resume --cwd "$REPO" --home "$H" --project "$P" --run "$ID" --task-file "$FILE"`. Check the original ID and data.followup_delivered. Report the log and cancellation instructions. If uncertain, inspect status and the log. Seeing the old ID alone cannot prove delivery. Never resend blindly.

Preview checks the follow-up number in this launch’s log and the corresponding saved text. Core requires a matching acceptance receipt. If either check is inconclusive, keep the original log and report `launch_unknown`. Reconciliation by name locates the run only. Another writer finishing the run cannot confirm this submission, and `--new-run` cannot override uncertainty. After a confirmed `spawn_failed`, correct the cause and retry the same file against the original ID. After `lock_conflict` the follow-up was not saved: wait until the project is free, then send the same file again to the original ID.
