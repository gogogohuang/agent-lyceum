# Web console

Run every agent-lyceum command from the `status --web` page. Local use only; see [Security](#security).

## Where each command is

| CLI | In the page |
| --- | --- |
| `run` | **Team** → **新增 Team 任務**. Single-member projects use Solo. |
| `run --agent <name>` | **Solo** → **新增 Solo 任務**. Choose a project member. The page shows the owner, wake history and independent review result. |
| `resume` (follow-up, continue) | A project page, **續跑／追問** on a run that is not running |
| `resume --answer` | A project page, **回答問題** on a run that is waiting |
| `clear` | A project page, **刪除這次任務** |
| `tidy` | A project page, **整理記憶** |
| `doctor` | A project page, **檢查設定** |
| `project`, `project add`, `project remove` | **工具** (`#!tools`) |
| `call`, `demo`, `init` | **工具** (`#!tools`) |
| `clear --lock --force` | **工具** (`#!tools`) |
| `status` | The page itself; reports of a run: **查看報告** (see [Viewing reports](#viewing-reports)) |

Confirming **整理記憶** on a task marks that task 「已 tidy」. The same tag is on a new task started with the tidy checkbox, and on a run whose name contains `tidy`. While a task badged 「已 tidy」 is selected, the action buttons on this page and **總結進度** stay disabled, except **刪除這次任務**. Under **任務輸出**, a real `tidy` (not a preview and not an undo) shows 「已 tidy」 too.

Commands that can run for a long time (`run`, `resume`, `call`, `tidy`, `demo`) start as background jobs and keep running if you close the page or stop `status --web`. Each job has a directory `<home>/web-jobs/<id>/` with `out.log` and, once it ends, `exit.json`. Their output is under **任務輸出** (`#!jobs`). `tidy --dry-run` and `tidy --undo`, and `demo --setup-only`, are short and return their output directly.

## Viewing reports

**查看報告** on a project page opens the reports of the selected run. The list comes first; pick one to read it as formatted text, and use **← 回到列表** to go back. The list holds `result.md`, each `done-N.md`, and every `reply`, `done` or `failure` mail an agent sent during the run (agents have no report files of their own). `task` mails are not reports.

- `GET /api/reports?project=&run=` returns the list; `GET /api/report?project=&run=&id=` returns one report as markdown. Both are read-only.
- `id` is `result`, `done-<n>` or `mail-<8 hex characters>`. Any other value (a file name, `../state`) is answered with HTTP 404, so no other file of the run can be read.
- Report text is written by agents. The page turns markdown into HTML with `marked` and cleans it with `DOMPurify`; HTML tags in a report are shown as text or dropped, never run.

## Decisions

**決策** (`#!decisions`) lists the decisions of every registered project, one tab per project, and shows each as an ADR (status, date, source run, supersedes / superseded by, then the body). They are read from `shared/common/records/decisions/`, not from the run folders, so `clear` does not remove them. Superseded entries are hidden until you tick the box.

- `GET /api/decisions` returns every project's list; `GET /api/decision?project=&id=` returns one entry as markdown. Both are read-only; `id` must be a record id (`[a-z0-9-]`), so no other file can be read.
- Two sources: the lead's records, and `shared/common/decision-log/`, where `clear` (CLI or the **刪除這次任務** button) keeps each decision from a run's `## Decisions` as its own file (`run-<id>.md`, `run-<id>-2.md`, …) before deleting the run. A structured decision writes `## Context`, `## Decision`, `## Alternatives` and `## Consequences` only when the block has that text; `## Follow-ups` carries a non-empty `## Not done` on the first file only. Free text with no `###` heading stays one file. Each written file ends with `<!-- adr-end run=<full run id> n=<k>/<total> -->`. It counts as already saved only when that marker is the last non-empty line for this run and this `n` and frontmatter `run:` is this run. A footer that is not the last non-empty line is incomplete. Before deleting a run that has decisions, clear also copies `result.md` byte for byte to `decision-log/reports/<full run id>.result.md`. That copy is never promoted, never removed by `tidy --undo`, not shown in prompts, and not listed on this page. A problem with an existing ADR path is a warning that names the path; clear still deletes the run. clear always writes its own files under `decision-log/` and does not skip them because `records/decisions/` already has that id. If the report copy's bytes differ, clear throws and deletes nothing. There is no hash suffix. The page reads the entry stored under `run-<id>` or `run-<id>-2`, not the file under `reports/`. A symlink anywhere from the config home down through the project, `tidy-promoted/`, `decision-log/`, `decision-log/reports/`, `records/decisions/` or `records/.archive` writes nothing. A killed tidy is recovered from its pending manifest, which lists the exact final paths and temp paths with the sha256 of their raw bytes: a final path is removed only when the sha256 of its raw bytes still matches, and a temp path only by that exact name. The log is not a record kind, so it is never shown in prompts and does not count against the 12 KB records budget.

## Eval

`GET /api/eval?project=<name>[&window=<n>][&playbook=<type>]` returns the same numbers as `agent-lyceum eval trend` and `eval changes`, read in-process from the project's `runs/` (no command id, no `POST`, no token). `window` is a positive integer up to 200 (default 10); `playbook` matches `[A-Za-z0-9_-]` up to 64 characters. A bad value is answered with HTTP 400, an unregistered project with 404; the answer carries `Cache-Control: no-store`.

- The report holds `caveat` (the 相關，非因果 text, one constant shared with the CLI), `minSample` (5), `runCount`, `skipped`, `snapshotMissing`, `inFlight`, `playbooks`, `windows`, `changes` and `snapshotState` (`none`, `insufficient` or `ok`; anything but `ok` means no config change can be judged).
- Every window is `{kind:"empty"}` (no runs), `{kind:"insufficient", from, to, n}` (fewer than 5 runs, no rate) or `{kind:"ok", from, to, n, cleanRate, medianRounds, medianTokens}`. Numbers exist only on `ok`, so a page cannot show a percent for a thin window. The server decides this; a client only renders it.
- A run with no `ended_at` that is still alive (judged the way `status` does: run lock, else recorded pid) is in flight: it is left out of every window, change point and count, and reported as `inFlight`. One with no `ended_at` and no live process was killed or crashed: it stays in the windows as not clean. If liveness cannot be told it counts as not alive (the CLI prints `N 個進行中，未計入`). The `eval --json` output keeps its old keys and adds `runCount`, `inFlight`, `minSample` and `caveat`.
- Like `/api/decisions`, the report is served to anyone who can reach the server; with a non-loopback `--host` that includes run ids and playbook names.

## Confirmation

The server enforces the tier; the page only asks first. The tier can depend on the request, and `web/src/commands.ts` is the source of truth.

- Normal: runs at once. This includes `run`, `resume`, `call`, `doctor`, `init`, `project add`, `demo`, and the dry-run forms of `clear` and `tidy`.
- Confirm: `clear`, `tidy` and `project remove`, except `clear --dry-run` and `tidy --dry-run`. The page first shows a dry run where there is one, then asks. The server answers HTTP 428 until the request carries `confirm: true`.
- Type to confirm: `project remove --purge` and `clear --lock --force`. You type the project name or run id; the server answers HTTP 428 until `confirmText` equals it exactly.

## Security

- **Restriction:** the whole `/api/*` surface, reads and writes, is local-only. When `--host` is not a loopback address, every method on `/api/*` answers HTTP 403 and no command can run. There is no flag to turn it on; exposing the console to a network is not supported. Before this change, a non-loopback `--host` switched the write-route checks off.
- `POST /api/*` needs a valid `Host`, a same-origin `Origin` (it must be present) and the per-start token in `X-Lyceum-Token`. The token is random on every server start and is injected into `index.html` as `<meta name="lyceum-token">`. An `Origin` or token header that is repeated is rejected. `POST /quota` keeps its old rule (`Origin` optional).
- Every command is started as `process.execPath` plus an argument array, never through a shell. Free text such as the task is passed after `--`, so it cannot be read as an option.
- A 500 response is generic; the detail goes to the server's console.

## Limits

- A request body is at most 256 KB; a short command is stopped after 120 seconds and its output so far is returned.
- If the server was restarted while the page was open, the next action is refused and the page asks you to refresh (the token changed).
- A job's exit code is kept in `exit.json`. If the job's process is gone and it never wrote one, the page shows "已結束（結束碼不明）".
