# Install, update, remove

Read this only when the user asks to install, update, remove or check the skill itself. Node 22+ is required.

Run the installer from the folder of the version you want. It copies the folder it is in.

```bash
node skills/lyceum/scripts/install.mjs install --host claude   # or: --host codex
node skills/lyceum/scripts/install.mjs status  --host claude
node skills/lyceum/scripts/install.mjs update  --host claude   # run from the newer download
node skills/lyceum/scripts/install.mjs remove  --host claude
```

| Option | Meaning |
|---|---|
| `--host claude` | Default directory `~/.claude/skills` ([official documentation](https://code.claude.com/docs/en/skills)). |
| `--host codex` | Default directory `~/.agents/skills`. Unverified against the [official Codex documentation](https://developers.openai.com/codex/skills). |
| `--dest <dir>` | The skills directory to use instead. The skill goes into `<dir>/lyceum`. |
| `--dry-run` | Report the result without writing anything. |
| `--force` | Replace or delete the folder even if it has changed files or was not installed by this installer. Those files are lost; ask the user first. |

One JSON object is printed on stdout. Exit codes: `0` done, `1` refused or failed, `2` wrong arguments. A refusal leaves the installed folder as it was.

| `error.code` | What to do |
|---|---|
| `already_installed` | Another version is there: use `update`. |
| `not_installed` | Use `install`. |
| `modified_files` | `candidates` lists files changed, added or deleted since installation. Show them; use `--force` only when the user agrees to lose the changes. |
| `foreign_folder` | The folder has no valid `.lyceum-skill.json`. Do not force it without asking. |
| `unsafe_target` | A symlink, a non-directory, an unknown work folder, or a directory inside the Lyceum home. `--force` does not override this. |
| `same_source` | `update` was started from the installed copy. Run it from a new download. |
| `invalid_source` | The download is incomplete. Download it again. |
| `install_busy` | Another installer is running. |
| `io_error` | See the message, usually permissions. |

If an installer was killed, `status` shows `interrupted: true`. The next `install`, `update` or `remove` restores the previous version first when needed, then continues.

The installer never touches the Lyceum home, projects, or host settings. Removing the skill does not remove runs: they stay available through `agent-lyceum status` and `agent-lyceum resume`.
