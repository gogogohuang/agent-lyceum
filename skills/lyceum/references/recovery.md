# Recovering the original run

Keep the absolute Home H, project P and full run ID ID. Run the skill commands from its directory. The CLI examples below show what continuation does. Route actual continuation through launch.mjs as described in [resume](resume.md). Never run both paths. Confirm the requested action before any continuation, answer, cancellation or extra spend.

| Situation | Command | Effect and consent |
| --- | --- | --- |
| Interrupted | `npx --yes agent-lyceum@latest --home "$H" resume "$ID" -p "$P"` | Can start agents. Confirm continuation on this ID. For a stopped pipeline continue without a new task. |
| Waiting for answers | `npx --yes agent-lyceum@latest --home "$H" resume "$ID" -p "$P" --answer --no-edit` | Ask the actual questions. With permission fill only the reported ask-reply.md answers. Confirm before sending answers and restarting agents. |
| Quota wait | `npx --yes agent-lyceum@latest --home "$H" resume "$ID" -p "$P" --wait-quota` | Report due time. Leave a live waiter alone. Only restore a lost waiter after approval for automatic agent use at reset. |
| Cancel quota wait | `npx --yes agent-lyceum@latest --home "$H" resume "$ID" -p "$P" --cancel-quota` | Changes the pending wait without calling a model. Requires explicit cancellation consent. |
| Lock conflict | `npx --yes agent-lyceum@latest --home "$H" doctor -p "$P" --json` | Read-only. Identify the holder and wait. Never clear locks or kill a process automatically. |
| Unknown launch | `node scripts/status.mjs list --home "$H" --project "$P"` | Read-only. Reconcile the receipt, name, task and time. Ask if ambiguous. Never blindly retry. |

After every change run `node scripts/status.mjs show --home "$H" --project "$P" --run "$ID"` again. This starts no agent. If the ID cannot be confirmed, stop and report the missing evidence. See [status](status.md) for Web filters and Home mismatches.
