# PR review 留言寫成 lesson

日期：2026-11-29　狀態：待審閱

來源：[issue #177](https://github.com/gogogohuang/agent-lyceum/issues/177) 第二階段（P2-1～P2-11）。第一階段（reviewer finding）已在 `main`，本規格不改它。

## 1. 目標

使用者手動執行 `agent-lyceum proposals from-pr <PR#> -p <project>`。Dispatcher 用 `gh api` 讀該 PR 的行留言與之後的 commit，挑出「留言之後，某個 commit 的 hunk 改到該行」的根留言，喚醒 lead 一次。Lead 判斷有沒有跨任務價值，直接寫 `records/lessons/` 或 `records/decisions/`。稽核是 `proposals/.reviews/<時間戳>.md`。

```mermaid
sequenceDiagram
  participant U as user
  participant C as CLI
  participant G as gh api
  participant L as lead
  U->>C: proposals from-pr N -p project
  C->>C: exclusive lock
  C->>G: pulls/N, comments, commits, commits/sha
  G-->>C: JSON
  C->>C: selectCandidates，濾掉已處理
  alt 沒有新候選
    C-->>U: 只列出
  else 有候選
    C->>L: 一次喚醒
    L->>L: 寫 records 與 .reviews 報告
    C->>C: 檢查失敗則還原；通過後寫 pr-comments 狀態
  end
```

上圖是沒有 `--dry-run` 的路徑。`--dry-run` 不拿鎖。

## 2. 非目標

- 自動觸發（webhook、輪詢、run 結束時順手做）
- 判斷留言內容對不對
- 改 solo proposal、第一階段的 finding、guard、`src/proposals.ts` 的 evidence 種類
- 寫 PR 回覆或任何 GitHub 寫入
- 用 resolved、outdated、GraphQL
- 把行號跟著後續 commit 重映射；把改名、大幅重排補成候選
- 發版

## 3. 已確認的決定

- 回覆串：根留言是一筆候選。同串回覆的原文附在這筆裡給 lead 看，不另開 record。
- PR 範圍：使用者指定的任何編號。Repo 是專案 git `origin`。
- 第一版不看 resolved／outdated。
- 候選是純函式。Hunk 來自每個 commit 的 patch，不看 `pulls/<N>/files` 的累積 diff，也不用本機 `git diff`。
- 只有 hunk 裡新增或刪除的那一行算改到。`RIGHT` 對新檔的 `+` 行，`LEFT` 對舊檔的 `-` 行。沒有 `side` 時兩邊的 `+`／`-` 都算。上下文行不算。

## 4. 指令、抓取、鎖、失敗

指令：`proposals from-pr <PR#> -p <project> [--dry-run]`。`<PR#>` 必須符合 `^[1-9][0-9]*$`。

Repo：在專案的 git 目錄執行 `git remote get-url origin`。`parseGitHubOrigin` 接受下面三種，可有 `.git` 與結尾斜線，不可再多一層路徑：

- `https://github.com/owner/repo.git`
- `git@github.com:owner/repo.git`
- `ssh://git@github.com/owner/repo.git`

其他 host、解析失敗、沒有 `origin`：不改任何檔，exit 1，說明 `origin` 不是 GitHub repo。

抓取由 dispatcher 做。`gh` 是可注入的 runner，測試不打網路。每次呼叫是 `gh api --paginate --slurp <path>`。stdout 是一個 JSON 陣列。清單端點的每一頁是內層陣列，攤平一層成物件清單。單一物件端點（`pulls/<N>` 與 `commits/<sha>`）的每一頁是物件，取第一個。單頁與多頁走同一條路。不把未加 `--slurp` 的多段 stdout 當成一個 JSON。

1. `GET /repos/{owner}/{repo}/pulls/{n}`：PR 作者 `user.login`，以及 `base.repo.full_name`。
2. `GET /repos/{owner}/{repo}/pulls/{n}/comments`：行留言。
3. `GET /repos/{owner}/{repo}/pulls/{n}/commits`：sha 與 committer 時間。
4. `earliestCommitCutoff(comments, prAuthor)` 回傳還可能成為候選的根留言裡最早的 `created_at`。沒有這種根留言就不打 commit 明細。有的話，只對時間嚴格晚於這個截止點的 commit 再打 `GET /repos/{owner}/{repo}/commits/{sha}`，取 `files[].filename` 與 `files[].patch`。這個時間與下面的 `committedAt` 同一套：committer 時間，沒有才用 author 時間。

Orchestrator 把 API 物件轉成第 8 節的函式輸入：留言保持 API 欄位；commit 明細編成 `{ sha, committedAt, files }`。`committedAt` 用 committer 時間，沒有才用 author 時間。

`base.repo.full_name` 與 origin 的 owner/repo 忽略大小寫後必須相同。狀態檔、`pr_comment` 與連結使用 API 回傳的拼法。

不使用 `pulls/<N>/files`、GraphQL、`gh pr view`。

沒有 `--dry-run`：先做與 `proposals review` 相同的 `validateProject`、`preflight`，再拿專案 exclusive lock。有 run 或 `call -p` 時沿用該鎖的拒絕，此時還沒打 GitHub、也沒改檔。Lead 不在專案裡：不抓取、不改檔，exit 1。

`--dry-run`：不拿鎖、不因進行中的 run 拒絕、不檢查 lead、不喚醒、不建立目錄、不寫檔。抓取失敗仍 exit 1。

`gh` 非 0、slurp 後不是 JSON 陣列、攤平後的形狀不對、未登入、404、網路錯誤：不改任何檔，exit 1。有 stderr 就印第一行非空內容，否則印 `gh api failed`。

## 5. 候選

純函式 `selectCandidates({ prAuthor, comments, commits })` 在 `src/pr-comments.ts`。它不讀檔、不呼叫 `gh`。

Orchestrator 讀到的留言 id 必須是 `Number.MAX_SAFE_INTEGER` 以內的整數。不是的不傳進 `selectCandidates`，並在 stderr 印一行。這筆不進候選。

`selectCandidates` 讀的欄位只有：`id`、`in_reply_to_id`、`path`、`line`、`original_line`、`side`、`body`、`html_url`、`created_at`、`user.login`、`user.type`。其他欄位忽略。

根留言是 `in_reply_to_id` 為 `null` 或沒有這個欄位的留言。GitHub 對根留言仍會回 `"in_reply_to_id": null`。其他留言沿著 `in_reply_to_id` 走到根；遇到迴圈或找不到父留言的，這則回覆不附上。走得到根的，依 `created_at`、再依 id 排在該根的 `replies`。根被排除時，整串一起排除。回覆的作者是誰都不另開候選。

根留言排除：

- `user.login` 與 PR 作者相同（忽略大小寫）
- `user.type === "Bot"`，或 login 以 `[bot]` 結尾
- 沒有非空 `path`
- 沒有行號。行號先用 `original_line`，沒有才用 `line`。必須是正整數。`line` 為 null 的 outdated 留言仍可用 `original_line`。
- `created_at` 不是可解析的時間

改到該行：`committedAt` 嚴格晚於留言 `created_at`，且 `files[].filename` 與 `path` 完全相同。沒有 `committedAt` 的 commit 不比較。`previous_filename` 不算。`patch` 為 null 或缺少的，這個檔在這個 commit 不算改到。

`hunkCovers(patch, line, side?)`：依 `@@ -oldStart[,oldCount] +newStart[,newCount] @@` 走路。`\` 開頭的行略過。空白開頭的上下文行讓舊檔與新檔行號各加一，不算改到。`-` 行是舊檔的刪除，`+` 行是新檔的新增。`side` 為 `RIGHT` 時，只有 `+` 行的新檔行號等於 `line` 才算。`LEFT` 時只有 `-` 行的舊檔行號等於 `line` 才算。沒有 `side` 時兩邊的 `+`／`-` 都算。留言物件上的 `diff_hunk` 不讀。

一個改到該行的 commit 就夠。全部改到的 commit 依時間、再依 sha 放進候選，每個附上包含該 `+` 或 `-` 行的 hunk 文字。候選依留言 `created_at`、再依 id 排序。`side` 是 `LEFT` 或 `RIGHT` 時寫進候選，並用來決定比對哪一側；也給 lead 看。回覆的連結與根留言同一規則。

下列情況留在測試裡，當成不是候選：改名後 hunk 只出現在新檔名、重排後 hunk 不包含原行號、patch 因為太大被 API 省略、改動在別的檔或別的 hunk、留言之後沒有 commit、該行只出現在上下文。

## 6. 已處理與狀態檔

一筆留言已經處理過，當下面任一成立：

- 狀態檔的 `comments` 有這個 id
- `records/lessons/pr-<PR>-<id>.md` 或 `records/decisions/pr-<PR>-<id>.md` 存在
- `records/.archive/<stamp>/lessons/pr-<PR>-<id>.md` 或 `records/.archive/<stamp>/decisions/pr-<PR>-<id>.md` 存在。`<stamp>` 是 tidy 的時間戳目錄，與現有歸檔檔的路徑相同

已處理的不交給 lead，也不覆蓋。`--dry-run` 只印尚未處理、且這次會交給 lead 的候選，並印已處理筆數。

狀態檔路徑：`<project.paths.root>/pr-comments/<owner>/<repo>/<PR>.json`。這是 lyceum 的專案目錄，不是 git repo。`owner` 與 `repo` 各是一段，拒絕 `.`、`..` 與路徑分隔字元。Agent 的 allowDirs 不含這個目錄，tidy 也不掃它。

形狀：

```json
{ "comments": { "456": { "at": "2026-11-29T00:00:00.000Z", "outcome": "recorded" } } }
```

`outcome` 是 `recorded` 或 `skipped`。鍵是留言 id 的十進位。

喚醒前就讀狀態檔，`--dry-run` 也一樣。沒有這個檔，記憶體裡當成 `{ "comments": {} }`。檔存在但不是上面的形狀（`comments` 不是物件，或任一筆缺少 `at` 與 `recorded`／`skipped`）：不抓取、不喚醒、不寫任何檔，exit 1。不把壞檔當成空物件再寫回去。

`wakeWithRollback` 回傳成功之後，把這批 id 併進已讀到的 `comments`，再用既有的 `atomicWrite` 寫回整份。不刪掉檔裡已有的其他 id。失敗的喚醒不寫。沒有新候選時也不寫。成功寫完 record、行程在寫狀態前中斷時：已有的 record 檔會擋住覆寫；已跳過但狀態還沒寫入的留言，下次還會再問一次。

沒有新候選：exit 0，印沒有候選，不喚醒、不寫狀態、不建立目錄。

## 7. 喚醒、報告、證據

有新候選才喚醒，沿用 `wakeWithRollback`。Lead 的 `allowDirs` 是整個 `records/` 與整個 `proposals/`。`others` 與 `proposals review` 相同：lead 已存在的 memory 目錄必須原樣留下。快照是整個 `records/` 與 `proposals/`。喚醒前建立 `records/` 與 `proposals/.reviews/`（runtime 只對已存在的目錄有確定的寫入行為）。

這次喚醒的 `readDirs` 不得包含 `records/` 或 `proposals/` 的祖先。`wakeWithRollback` 今天會把 lead 的 `allowFiles`（含 `COMMON.md`）的父目錄 `shared/common` 放進 `readDirs`，也會把不在這次 `allowDirs` 裡的既有 allow（含整個 `shared/`）放進 `readDirs`。Cursor 再加 `Write(<那個目錄>/**)` deny，蓋過 `records/` 的 allow。新增選項 `fileParentsNotReadable`，預設 `false`。`false` 時 `readDirs` 與現在相同，`proposals review` 與 tidy 不改。`from-pr` 傳 `true`：不把 `allowFiles` 的父目錄放進 `readDirs`，再去掉任何仍是某個 `allowDir` 祖先的 `readDir`，那些原本可寫的檔改放進 `deny`。`COMMON.md` 是檔案，deny 只覆蓋該檔，不拒絕 `shared/common/**`。

報告路徑與 `proposals review` 相同：`proposals/.reviews/<tidyStamp>.md`。報告可以有其他文字。每一個交給 lead 的候選恰好有一行：

```text
- pr-<PR>-<id>: skipped: <原因>
- pr-<PR>-<id>: recorded: records/lessons/pr-<PR>-<id>.md
- pr-<PR>-<id>: recorded: records/decisions/pr-<PR>-<id>.md
```

`skipped` 的原因是同一行、非空的其餘文字。多出來的、符合這個格式的行，id 必須屬於這批候選。

Prompt 由 `buildFromPrPrompts` 產生，不寫死任何 agent 名字。每一筆候選包含：id、path、行號、API 有給的 side、連結、作者、`created_at`、根留言原文、每則回覆的作者／時間／原文、每個改到該行的 commit 的 sha 與 hunk。Lead 可以全部跳過。要留下的，檔名必須是 `pr-<PR>-<id>.md`，放在 `records/lessons/` 或 `records/decisions/` 其中一處。不要寫 `proposals/lessons` 或 `proposals/decisions`。必須寫上面那份 `.reviews` 報告。不改既有 record，不刪檔。

Record 的 frontmatter：`status` 必須是 `active`，`date` 為 `YYYY-MM-DD`，`title` 為一行。不要求 `run`。`superseded` 整批還原。現有 parser 接受 `superseded`，這次檢查不沿用那一種。

`## Evidence` 是一行恰好等於 `## Evidence`。該行之後必須同時有：

- 根留言原文、連結、作者 login、API 的 `created_at` 字串。回覆不必抄。
- 至少一行 `path: <候選 path>[:行] @ <sha>`。可有 `- ` 前綴。`<sha>` 等於某個改到該行的 commit，或是長度至少 7、且只對上其中一個這種 commit 的前綴。這裡的檔名必須是候選的 `path`。
- 恰好一行 `pr_comment: <full_name>#<PR> <id>`。可有 `- ` 前綴。`full_name`、PR、id 都必須對上這筆。這行只查格式，不算 verified。

`## Evidence` 之後，trim 過、可有 `- ` 前綴、再以 `pr_comment:` 開頭的行計入「恰好一行」。根留言原文裡的這種行也算進恰好一行。那種留言 lead 可以改記成跳過。同樣 trim 過、可有 `- ` 前綴、再以 `path:` 開頭的行，只有檔名是候選 `path`、而且 sha 對上一個改到該行的 commit 時，才計入「至少一行」。其他 `path:` 行忽略，不因此失敗，也不算有證據。`- path: <檔> @ <sha>` 與 `path: <檔> @ <sha>` 用同一套規則。

連結給 lead 的值：API 的 `html_url` 非空就用它，否則用 `https://github.com/<full_name>/pull/<PR>#discussion_r<id>`。Record 要抄的是這個值。

比對 commit 用這次抓到的 patch 與 sha，不查本機 git。單獨的 `commit:` 行不能代替 `path @ sha`。

下面任一項讓整批還原，records 與 proposals 回到喚醒前：

- 喚醒失敗、逾時、或 lead 改了 allowDirs 以外的目錄
- 報告缺少、是空的，或候選沒有恰好一行
- `records/` 整棵樹裡，唯一允許的差異是這批每個 id 在 `lessons/` 或 `decisions/` 恰一個新檔 `pr-<PR>-<id>.md`。其餘新增、修改、刪除都整批還原，包含 `records/` 根目錄的檔、`tidy-report.md`、`.archive/<stamp>/` 裡的歸檔檔，以及同一 id 在兩種 kind 都有檔。跳過的 id 不得有新檔
- `proposals/` 裡喚醒前已存在的檔被改或被刪，包含 `.reviews/` 裡原本就有的報告。這次的報告必須是喚醒前不存在的新檔，而且是唯一允許新增的 proposals 檔
- `recorded` 的檔不存在、`status` 不是 `active`、其餘 frontmatter 不合現有 record 規則、或 `## Evidence` 不符合上一節
- `skipped` 卻留下該 id 的 record
- 這次有新增 record，且 `recordsOverBudget` 說某一類超過 12 KB。喚醒前已超標、這次沒有新增 record 時，不因此還原

全部跳過：成功。報告列出每一筆與原因，狀態檔把這些 id 記成 `skipped`。

## 8. 檔案與介面

| 檔案 | 責任 |
|---|---|
| `src/pr-comments.ts` | `parseGitHubOrigin`、`earliestCommitCutoff`、`selectCandidates`、`hunkCovers`、`checkFromPrOutcome`、狀態檔路徑。不呼叫 `gh`、不喚醒、不印 stderr |
| `src/proposals-from-pr.ts` | 抓取、過濾已處理、喚醒、成功後寫狀態 |
| `src/memory-tidy.ts` | `wakeWithRollback` 新增 `fileParentsNotReadable`，預設 `false`。只有 `from-pr` 傳 `true`：不把 `allowFiles` 的父目錄放進 `readDirs`，再去掉任何仍是某個 `allowDir` 祖先的 `readDir`，那些檔改放進單檔 `deny` |
| `src/prompt.ts` | `buildFromPrPrompts` |
| `src/cli.ts` | 子指令 `from-pr` |
| `docs/commands.md`、`docs/commands.zh-TW.md` | `## proposals` 各加一段，中英標題對齊 |
| `test/pr-comments.test.ts` | 候選、hunk 邊界、record 檢查 |
| `test/proposals-from-pr.test.ts` | 喚醒、還原、冪等、dry-run、抓取失敗 |

`src/proposals.ts`、guard、mailbox、tidy 的判準不改。

```ts
export function parseGitHubOrigin(url: string): { owner: string; repo: string } | undefined;

export interface PrCandidate {
  id: number;
  path: string;
  line: number;
  body: string;
  url: string;
  author: string;
  createdAt: string;
  side?: "LEFT" | "RIGHT";
  replies: { id: number; author: string; createdAt: string; body: string; url: string }[];
  commits: { sha: string; committedAt: string; hunk: string }[];
}

export function earliestCommitCutoff(comments: readonly unknown[], prAuthor: string): string | undefined;

export function selectCandidates(input: {
  prAuthor: string;
  comments: readonly unknown[];
  commits: readonly { sha: string; committedAt: string; files: readonly { filename: string; patch?: string | null }[] }[];
}): PrCandidate[];

export function hunkCovers(patch: string, line: number, side?: "LEFT" | "RIGHT"): boolean;

export function checkFromPrOutcome(input: {
  fullName: string;
  pull: number;
  candidates: readonly PrCandidate[];
  report: string;
  recordsRoot: string;
  proposalsRoot: string;
  beforeRecords: ReadonlyMap<string, string>;
  afterRecords: ReadonlyMap<string, string>;
  beforeProposals: ReadonlyMap<string, string>;
  afterProposals: ReadonlyMap<string, string>;
  reportRel: string;
}): string[];
```

`fromPr` 的結果：`listed`（只要是 `--dry-run`，包含零筆候選）、`nothing`（正式執行且沒有新候選）、`done`（喚醒成功，含全部跳過）、`failed`（問題清單）。只有 `failed` 讓 CLI exit 1。`checkFromPrOutcome` 用呼叫端傳來的 fingerprint 比對檔案有沒有被改；證據內容則讀 `recordsRoot` 裡這次新增的 record。

## 9. 驗收

與 issue 的驗收對應。測試先失敗再實作。

| # | 行為 | 測試 |
|---|---|---|
| 1 | 留言後有 commit 的 `+` 或 `-` 行改到該行：成為候選 | `pr-comments` |
| 2 | 沒有後續改動、改動在別的檔、或在別的 hunk：不是候選 | `pr-comments` |
| 3 | PR 作者與 bot 的根留言：排除 | `pr-comments` |
| 4 | record 沒有改到該行的 `path @ sha`：整批還原 | `proposals-from-pr` |
| 5 | 缺 `## Evidence` 或缺根留言原文：整批還原 | `proposals-from-pr` |
| 6 | 同一個 PR 重跑：不重複寫入，不覆蓋既有 record | `proposals-from-pr` |
| 7 | 專案有 run 或 `call -p`：拒絕，且不改檔 | CLI 鎖，與 review 相同 |
| 8 | lead 全部跳過：成功，報告有每一筆與原因 | `proposals-from-pr` |
| 9 | `--dry-run`：只列候選，不喚醒、不改檔 | `proposals-from-pr` |
| 10 | 抓取失敗：不改檔，exit 1，並說明原因 | `proposals-from-pr` |
| 11 | 第一階段與 solo proposal 既有測試不變 | 既有測試檔不改斷言 |

另外要有的邊界：改名、重排、`patch: null`、回覆附在根上、`in_reply_to_id: null` 仍是根留言、outdated 用 `original_line`、上下文行不算、沒有 `side` 時 `+` 與 `-` 都算、`pr_comment` 格式不符或編號不符、狀態檔併入後仍留下先前的 id、狀態檔形狀不對時不覆蓋、歸檔路徑 `.archive/<stamp>/{lessons|decisions}/` 不再交給 lead、刪掉既有 proposal 會還原、`records/` 除了這批 id 的新檔以外有任何差異會還原、`recorded` 的 `status: superseded` 會還原、`- path:` 前綴與沒有前綴用同一套計數。

驗證：`npm run typecheck && npm test && npm run lint && npm run check:docs`。

## 10. 限制

- Node >= 20，macOS 與 Linux。不新增依賴。
- 程式、prompt、文件與測試不寫死某個 agent 的名字。
- 不判斷 lesson 的因果是否成立。
- 破壞使用者看得到的說明時，中英 `docs/commands.md` 一起改，並通過 `npm run check:docs`。
