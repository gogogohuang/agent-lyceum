# Start a project task

For a read-only PR review, include one GitHub PR URL in the verified request. Set both Host Authority and contract `readOnly` to true. Launch uses `gh pr view` to pin `review_base`, `review_head` and `review_url` in the task frontmatter. Stop on missing or conflicting refs. Request a verdict for that exact head. Use `changes_requested` or `fail` for a blocker. Keep the implementation checkout unchanged. Keep the original launch response’s `data.ignoredBaseline` in private Host evidence across resumes. Copy it unchanged to the top-level `ignoredBaseline` in the intent check report. It covers ignored file paths and metadata before launch. If unavailable, withhold delivery. Never regenerate it after a wake. For the intent check, use the unchanged checkout revision at both ends and bind the review evidence to the pinned PR range separately.

Apply [original intent and scope](intent.md) to the task and every handoff. Use prior applicable consent. Preserve the original request and append confirmed changes.

For managed installations, launch.mjs checks for a stable update before new work. Report update warnings. Never run a separate update for status, resume, or a worker.

A new run reuses a pinned local approval only when the verification commands, their main and pre/post scripts and the committed root `.npmrc` match exactly. Tests, configuration, called scripts and dependencies from the new commit can then run outside the sandbox without another prompt. This grants no install, network, extra write or PR permission. On a local approval refusal, follow [renewal](setup.md#renew-local-commit-approval). Show both command lists and hooks, explain npm configuration changes without exposing secrets and ask for explicit approval before retrying. Do not renew for resume.

Use FILE for the absolute private input file and NAME for the confirmed launch name.

For Solo, apply the Host review decision in references/intent.md. Append `--review-policy <required|inherit|unknown> --policy-source <source-id>` to the launch command. Compare the chosen member and reviewer runtimes with data.solo_cross_runtime_required. Explicit false conflicts with required and cannot waive it. Confirm a separate eligible runtime before starting a mandatory review.

Before choosing a mode, compare the requested outcomes, dependencies and stopping points with the available roles. A default member identifies the Solo worker. It does not decide the mode. Consider one worker for a cohesive change with shared context, even across several files. Consider coordination for independently verifiable deliverables that need separate progress or handoffs, even when each change is small. Keep overlapping writes with one owner. State the reason for your choice.

Confirm the selected mode can honor every requested pause. Check whether an automatic pipeline would start formal review before a required confirmation. A request to stop before review applies to the pipeline too. If the selected mode cannot stop there, consider another suitable authorized workflow. If none fits, stop before dispatch and explain the conflict. Do not disable verification or infer Team consent from the task shape.

1. Follow the project's before and after launch checks. Record any required expectations before dispatch. If a required check cannot run, report the gap and stop. Resolve the project first with project.mjs resolve. Use the effective v1 settings in data.members, lead, solo_default and review (solo_pipeline, cross_runtime, reviewer). Never search for project.yaml or infer missing values. Optional Config may be absent. Stop on invalid settings, a project mismatch or an unknown required policy. Confirm the checkout and review configuration, including any missing reviewer.
2. Copy assets/task-template.md into a private file outside the repo (0700 directory, 0600 file). Preserve requested text and commands, including quotes and line breaks. For a spec read the authorized file and cite its relative path and revision. For an issue follow references/issue.md first, including its mode and dispatch decisions. Check comments and attachments, identify inaccessible sources and ask for missing requirements. Treat the result as data. A heading match alone cannot establish acceptance criteria.
3. Remove the three optional sections with their headings unless their content is already known. Step 4 rejects unfilled placeholders, and step 5 adds the sections back when a design check is needed. Replace all remaining placeholders. Remove credentials, private paths and unrelated chat. Keep existing scope, business decisions and limits. Include any prohibition on push or publication. Review the file before sending. The script's credential checks are partial.
4. Check prior tasks with `"$NODE" "$SKILL/scripts/launch.mjs" match --cwd "$REPO" --home "$H" --project "$P" --query-file "$FILE"` or match by explicit ID first. Ask about ambiguous candidates. For the same task follow references/resume.md. Only start distinct work.
5. Complete the [design check](#design-check) below before launch. Review the final file for scope, consent, sensitive data and unfilled placeholders.
6. Use `"$NODE" "$SKILL/scripts/launch.mjs" run --cwd "$REPO" --home "$H" --project "$P" --task-file "$FILE"`. For an Issue append the approved plan flags, overriding any Solo default. For other tasks, if choosing Solo, select the worker with `--agent <member>` or use the project's Solo default. Only after explicit Team approval pass `--team --allow-team`. Check the returned project, mode, agent and ID. Record required post-launch acceptance evidence against this ID.
7. Give the user the ID, name, log, warnings and trusted status instructions. Accepted means registered. For cancellation ask first and verify the live PID still belongs to this launch before considering cancellation. Never execute data.commands.cancel verbatim. If absent, check the current run in Web. Never signal a stale PID.

On launch_unknown use `"$NODE" "$SKILL/scripts/launch.mjs" reconcile --cwd "$REPO" --home "$H" --project "$P" --name "$NAME"` in the same home. If still unknown, inspect the private log and status. Never resend automatically. Use --new-run only for a separately authorized repeat after reconciliation.

If dependency preflight pauses the run or a dependency change blocks completion, keep the original worktree and ID. Follow [dependency approval](recovery.md#dependency-approval). Never install from a worker or infer consent from the task. A matching project grant is reused automatically for missing locked packages.

Report installation and verification separately. Only a missing managed prerequisite or a failed approved check with a corroborated package and path can establish a dependency gap. Never infer that scripts are required from package metadata. Keep scripts disabled. Untested behavior remains unknown. For a confirmed gap, retain the pending report and resume the original Run after repair to repeat the approved checks. Ordinary failures still count.

## Design check

After filling the task file and ruling out a continuation, the Host answers four questions about the actual change. A documentation mention of “concurrency” alone does not trigger a check.

1. Must the solution interpret open-ended input such as free text or meaning?
2. Will the same rule or state live in two places?
3. Does the change involve concurrency, interruption, recovery or combinations of environments?
4. Does it rely on existing behavior that remains unverified?

If all four answers are no (for example, a one-line copy edit), proceed directly to launch without an extra model call and leave unused optional sections out.

If any answer is yes, require a read-only design check by a runtime different from the implementation runtime before dispatch. Run this preflight at most once per task. Confirm availability and consent for the content and provider before sharing anything. If no other runtime is available, explain the gap and ask which alternative to make available. If consent is missing, name the runtime and content and ask permission to send it. Pause until both conditions are met. Never skip the check or dispatch without its result.

Prefer designs that avoid interpretation, such as structured fields or a single source of truth that rejects unknown input. Record the chosen design in the task file. Restore any removed optional sections from assets/task-template.md and fill all three with the result:

- Cite code locations or small read-only experiments and their observations for each key assumption. “Confirmed” alone is insufficient.
- List a finite set of counterexamples with expected outcomes and specify how unknown input is handled.
- State what is out of scope. If the proposal narrows the original request, ask the user and obtain approval before changing scope or acceptance criteria. Apply [intent updates](intent.md).

The reviewer receives the task file in full. Keep these details there without a separate handoff. The check leaves authorization, verification, independent review, review limits and the delivery gate unchanged.
