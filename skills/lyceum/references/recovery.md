# Recovering the original run

Keep the absolute Home H, project P and full run ID ID. Use the trusted absolute paths and clean Host environment in SKILL.md. Confirm Team consent separately. Keep dependencies until all workers and quota waiters have stopped. The CLI examples below show what continuation does. Route ordinary interrupted-task continuation through launch.mjs as described in [resume](resume.md). Never run both paths. Confirm the requested action before any continuation, answer, cancellation or extra spend.

| Situation | Command | Effect and consent |
| --- | --- | --- |
| Interrupted | `"$NODE" "$CLI" --home "$H" resume "$ID" -p "$P"` | Can start agents. Confirm continuation on this ID. For a stopped pipeline continue without a new task. |
| Waiting for answers | `"$NODE" "$CLI" --home "$H" resume "$ID" -p "$P" --answer --no-edit` | Ask the actual questions. With permission fill only the reported ask-reply.md answers. Confirm before sending answers and restarting agents. |
| Quota wait | `"$NODE" "$CLI" --home "$H" resume "$ID" -p "$P" --wait-quota` | Report due time. Leave a live waiter alone. Only restore a lost waiter after approval for automatic agent use at reset. |
| Cancel quota wait | `"$NODE" "$CLI" --home "$H" resume "$ID" -p "$P" --cancel-quota` | Changes the pending wait without calling a model. Requires explicit cancellation consent. |
| Lock conflict | `"$NODE" "$CLI" --home "$H" doctor -p "$P" --json` | Read-only. Identify the holder and wait. Never clear locks or kill a process automatically. |
| Unknown launch | `"$NODE" "$SKILL/scripts/status.mjs" list --home "$H" --project "$P"` | Read-only. Reconcile the receipt, name, task and time. Ask if ambiguous. Never blindly retry. |

After every change run `"$NODE" "$SKILL/scripts/status.mjs" show --home "$H" --project "$P" --run "$ID"` again. This starts no agent. If the ID cannot be confirmed, stop and report the missing evidence. See [status](status.md) for Web filters and Home mismatches.

### Subsequent instance settings

When a Team run waits for project instance settings, ask for all three values before resuming the same Run. Explain that the choice applies from the second instance of each role onward. Ask for Codex or Claude Code, a matching model ID, and reasoning effort. Both support low, medium, high and xhigh. Only Codex supports minimal and only Claude Code supports max. Cursor has no reasoning effort selection. Never infer a choice from the first instance, a task, or a suggested answer. If cancelled, invalid or unavailable, leave the Run waiting. Use the waiting procedure above with the user's explicit answers.

Core remembers the selection in `projects/<project>/instance.json` under the v1 Config root (default `~/.config/agent-lyceum`, overridden by `AGENT_LYCEUM_CONFIG_HOME`). To change it on explicit request, preserve the original file and replace only the three values for that project, for example `{"runtime":"codex","model":"gpt-5","effort":"high"}`. The next run or resume reads the change. Keep Team consent, runtime permissions, explicit role settings and independent review requirements intact.
