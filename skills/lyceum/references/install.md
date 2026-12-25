# Install, update, remove

Read this only when the user asks to install, update, remove or check the skill itself. Node 22+ is required.

Set SOURCE to the trusted absolute skills/lyceum directory of the desired version outside the target project. Use the clean Host environment from SKILL.md with AGENT_LYCEUM_HOME set to H. The installer copies the skill containing it.

```bash
"$NODE" "$SOURCE/scripts/install.mjs" install --host claude   # or: --host codex
"$NODE" "$SOURCE/scripts/install.mjs" status  --host claude
"$NODE" "$SOURCE/scripts/install.mjs" update  --host claude   # run from the newer download
"$NODE" "$SOURCE/scripts/install.mjs" remove  --host claude
```

| Option | Meaning |
|---|---|
| `--host claude` | Default directory `~/.claude/skills` ([official documentation](https://code.claude.com/docs/en/skills)). |
| `--host codex` | Default directory `~/.agents/skills`. Unverified against the [official Codex documentation](https://developers.openai.com/codex/skills). |
| `--dest <dir>` | The skills directory to use instead. The skill goes into `<dir>/lyceum`. |
| `--dry-run` | Report the result without writing anything. |
| `--force` | Replace or move aside the folder even if it has changed files or was not installed by this installer. Ask the user first. |

One JSON object is printed on stdout. Exit codes: `0` done, `1` refused or failed, `2` wrong arguments. On refusal, check the error and reported paths before retrying.

| `error.code` | What to do |
|---|---|
| `already_installed` | Another version is there: use `update`. |
| `not_installed` | Use `install`. |
| `modified_files` | `candidates` lists files changed, added or deleted since installation. Show them. Use `--force` only with permission to move the folder aside. |
| `foreign_folder` | The folder has no valid `.lyceum-skill.json`. Do not force it without asking. |
| `unsafe_target` | A symlink, a non-directory, an unknown work folder, or a directory inside the Lyceum home. `--force` does not override this. |
| `same_source` | `update` was started from the installed copy. Run it from a new download. |
| `invalid_source` | The download is incomplete. Download it again. |
| `recovery_conflict` | Show both paths in `error.candidates`. Preserve both copies, even on retry with `--force`. Ask the user to compare and save them outside the skills directory before resolving the conflict. |
| `install_busy` | Another installer is running. |
| `io_error` | See the message, usually permissions. |

After replacement or removal, show the user the absolute path in `data.backup`. The original directory moves to a unique `.lyceum-backup-<random>/original` beside the skills directory. The parent must be writable on the same filesystem. Backups consume disk space and survive retries, recovery and `--force`. Open files can still receive writes there. Leave cleanup to the user after all writers close and the user checks and saves needed edits.

If an installer was killed, `status` shows `interrupted: true`. If the target is absent and there is one backup, the next install, update or removal restores it before checking for edits. If the target and backup both exist, the operation stops with `recovery_conflict`.

The installer never touches the Lyceum home, projects, or host settings. Removing the skill does not remove runs: they stay available through the trusted CLI with the original Home, project and ID. See [status](status.md) and [recovery](recovery.md).
