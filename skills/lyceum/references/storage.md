# Data adoption

Use the private matching Core only from a trusted outer Host. Queries never initiate adoption. Keep an explicit Home, or use AGENT_LYCEUM_DATA_HOME, then AGENT_LYCEUM_HOME. An existing legacy ~/agent-lyceum-config stays in place until adoption. Fresh defaults use ~/.local/share/agent-lyceum. Keep optional configuration outside the data Home. Do not remove the managed Home when changing preferences.

1. Use an isolated copy for acceptance. Include all ignored files, active worktrees and local state in the preservation inventory. Never interrupt an active operation. Do not modify a real Home or switch a live client for a test.
2. Preview with `"$NODE" "$CLI" adopt-data --from "$OLD" --to "$NEW"` on an offline snapshot. The destination must be new and independent. A lock, unfinished run, linked worktree, external link or missing registration requires inspection. Do not omit those files or claim success. Keep the original Home intact.
3. With specific permission, repeat with --apply-digest and the preview digest. A changed source requires another preview. Check project IDs, logs, Eval, memory layers, proposals, authorization, verification, review and worktree contents. Repeating the same operation never merges, refreshes or deletes either tree.
4. Verify the new Home explicitly with --home before a separate authorized switch. A rollback selects the prior Home explicitly. Never run concurrent writers on both snapshots. Reconcile any intervening work before switching. Never delete the original.
