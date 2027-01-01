# 指令

內部範例的 `LYCEUM_CLI` 指向同版套件中 `dist/src/cli.js` 的絕對路徑。請在目標專案中執行，先將角括號參數替換成實際值。

這是 Skill 與 Web 的內部介面參考。使用者請透過 [Skill](lyceum-skill.zh-TW.md) 操作。npm 公開入口會拒絕任務命令。

## init

**用法:** `init [-y]` / `init --preset simple [--dir repo] [--name project] [--developer codex|claude-code] [--reviewer codex|claude-code|none] [--accept-runtime-access] [--dry-run] [--json]`

建立 home 與全域 agent 庫（`lead`、`fe-member`、`qa-member`）。建立預設路徑前會先詢問。

`--preset simple` 做的是另一件事：把一個 Git repo 註冊成 Solo 專案，不必自己寫 persona 或 YAML。以下選項在 [project add](#project-add) 的用法相同，沒有 `--preset simple` 時會拒絕。v0.84.0 版沒有這些選項，請先看 `init --help`。

- `--dir repo`：repo 位置（預設是目前目錄）。至少要有一個 commit，且 Node 需為 22 以上。
- `--name project`：專案名稱（預設是 repo 的資料夾名稱）。`project add` 的名稱由參數指定。
- `--developer codex|claude-code`：負責實作的 runtime。省略時，採用第一個已安裝、已登入，且支援 JSON 輸出與 resume 的 runtime，Codex 優先於 Claude Code。
- `--reviewer codex|claude-code|none`：獨立審查者。可明確選擇與實作者相同的 runtime，且必須可用。省略時，另一個 runtime 可用就採用；`none` 表示不做審查。
- `--accept-runtime-access`：你的同意。agent、審查者，以及選擇或評估 Skill 的[語意呼叫](#語意呼叫)，都沿用你目前的 runtime 登入，且沒有作業系統層級的讀取隔離。這些程序可能讀取你帳號能讀的其他專案、記憶與憑證，並把資料送給各自的供應商。在新的或空的 Data 目錄，同意後會保存到其中的 `access.json`。既有的 Data 目錄必須已有這個檔案，而且仍要加上這個旗標。它不能覆蓋 `runtime_access: require-read-isolation`。見 [Runtime 存取同意](#runtime-存取同意)。
- `--dry-run`：只印出計畫，不寫入任何東西。即使計畫會被拒絕，結束碼仍是 `0`，請看其中的 `error`。
- `--json`：以單行 JSON 輸出。不加時輸出同一份 JSON，但有縮排。

**拒絕時。** 結果會有 `error`（`code` 與 `message`），結束碼為 `1`，不會寫入 home、專案或信任設定。代碼有 `consent_required`（未同意、既有 Data 目錄沒有已保存的同意、要求讀取隔離，或 `package.json` 與已提交的版本不同）、`runtime_missing`、`review_unavailable`（你指定的審查者無法使用，不會自動換成別的）、`ambiguous_project`（repo 已註冊）、`usage` 與 `setup_failed`（套用時檢查失敗，暫存檔案會移除）。

**保留既有設定。** 既有的 `team.yaml`、專案與 persona 都不會被更動。專案已存在時會拒絕；home 的全域 agent 庫已有 `developer` 角色，或要設定審查者而已有 `reviewer` 角色時，也會拒絕。明確共用 runtime 時，允許沿用僅指定模型、相符 runtime 與 effort 的偏好，仍拒絕額外權限或備援鏈。不加 preset 的 `init` 與 `project add` 行為不變。

**何時不啟用驗證。** preset 會用已提交的 `package.json` 裡的 `typecheck`（或 `type-check`）、`lint`、`test` script 啟用[驗證](configuration.zh-TW.md#驗證verify)。兩種寫法並存時只跑 `typecheck`。這些 script 與它們的 `pre`／`post` hook 在沙箱外執行，請先在 dry run 裡看過內容。以下情況不啟用驗證：沒有這些 script、`npm` 無法執行，或 repo 有 `origin` remote 或快取的 `origin` ref（此時 run 可能從不同於檢查時的 commit 開始）。[Solo pipeline](#solo-pipeline)（自動獨立審查）同時需要驗證指令與可用的審查 runtime，所以只要驗證未啟用，或使用 `--reviewer none`，它就不啟用。原因列在計畫的 `limits`。

**已核准的指令改變時。** 使用 `--approve-local-commit <完整 SHA>` 時，註冊會固定一個 commit 和它的指令。啟動新 run 時，只有驗證指令、主腳本與前後置腳本、根目錄已提交的 `.npmrc` 完全相同，才會沿用本機核准。新 commit 的測試、設定、被呼叫的腳本與依賴可能在沒有逐次確認下於沙箱外執行。沿用不會授予安裝、網路、額外寫入或開 PR 的權限。任一項不同、無法證明相同，或新版 CLI 在同一個 commit 偵測到其他 script（例如 `type-check`），都要先比較新舊清單和 npm 設定，再重新核准。先用 `init --preset managed --dry-run --json` 預覽：`previousApproval` 和 `previousCommands` 是原本核准的內容，`committedCommands`（或 `commands`）是目前 commit 會執行的指令。原本的核准仍能用它自己的 commit 驗證、且設定相符時，才會有前兩個欄位。沒有固定 commit 且 repo 沒有 `origin` 的專案，如果只是 CLI 的偵測結果改變，會保留原本的指令：重跑設定只會列出 `previousCommands`，不做任何變更；核准完整 SHA 後才加入新指令，並把專案固定在該 commit。看過兩份清單後，再帶完整 SHA 取代核准與指令。SHA 代表核准該 commit 偵測到的所有指令，所以更新 CLI 後，即使 SHA 沒變也要重新預覽。

專案可省略 `model`，或在 `agents.developer`、`agents.coordinator`、`agents.inspector`、`reviewers.reviewer` 使用與該角色核准時完全相同的模型字串。移除模型後自動沿用仍保留原紀錄。若新增或更換自訂模型，或舊核准沒有該模型紀錄，需明確重新核准一次。預覽回傳 `consent_required` 時，先比對 `previousModels` 與 `models`，再核准完整 SHA。`effort`、`agent_md`（包括省略預設路徑）、runtime、權限、fallback、審查設定或 `model_tiers` 與預設不同，仍會阻擋重新核准。

**接續已核准的 run。** 主工作區移動或另行核准其他 commit 都不會讓既有 run 失效。驗證、狀態查詢與獨立審查會從 `base_sha` 重建原指令和 hook，並核對 `local_approval`。只改版號、描述或依賴仍可驗證。每條指令執行前都會檢查註冊、Runtime 權限、worktree 身分、已核准的 script 及其前後置 hook 和 `.npmrc`。若檢查失敗，或無法核對原 commit 或摘要，請停止並檢查原儲存庫與權限。重新核准無法補回缺失的證據。若交付內容或需求改變後狀態顯示 `verification_stale`，請接續原 run 重新驗證。

## project add

**用法:** `project add <name> --dir <repo>` / `project add <name> --dir <repo> --preset simple [--developer codex|claude-code] [--reviewer codex|claude-code|none] [--accept-runtime-access] [--dry-run] [--json]`

註冊專案：建立 `projects/<name>/project.yaml`、共用資料夾與 `COMMON.md`。

加上 `--preset simple` 時，改為註冊一個可直接執行的 Solo 專案。選項、同意的意義、拒絕條件，以及何時不啟用驗證或 pipeline，都與 [init](#init) 相同。

## project and project remove

**用法:** `project` / `project remove <name> [--purge]`

- `project`（不帶子指令）：列出已註冊的專案。
- `project remove <name>`：取消註冊專案。除非加 `--purge`，否則保留它的 context。

## run

**用法:** `run ["task"] [--task-file f] [--name n] [--tidy] [--agent a | --team] [--max-rounds n [--reason "原因"]] [--assume-defaults] [--detach --json] [-p name]`

依專案設定啟動 Solo 或 Team。agent 向你提問時 run 會暫停，見 [回答問題](#回答問題)。

**Solo 依賴檢查**　設有 `verify.commands` 的可寫 Solo run 會在第一次喚醒前檢查實際驗證用的 worktree。即使鎖檔相符，仍會檢查例如 `web` 宣告的 `react` 是否存在。若授權補齊後仍缺少依賴、執行檔或確認 pnpm 鎖檔不符，結果為 `outcome: blocked`、`end_reason: paused`，喚醒次數為 0。用 `status` 查看缺件與建議安裝目錄，路徑相對於該 worktree，例如 `.` 或 `web`。僅有上層鎖檔不會改變建議安裝目錄。工具可能來自 `PATH`（包含查無本地提供套件證據的 `tsc` 或 `eslint`）、偵測到 Yarn Plug'n'Play，或驗證與 Node 無關（如 `cargo test`）時會警告。若驗證先準備依賴，例如 `node -v && CI=1 npm ci && npm test` 或 `yarn --frozen-lockfile && yarn test`，掃描器會提醒無法預知安裝結果。測試後才安裝仍會因先前的缺件而受阻。只有警告時會繼續。整個 run 唯讀或未設定驗證指令時略過檢查。

若驗證可能在使用前安裝依賴，即使是條件式安裝（例如 `test -d node_modules || npm ci; npm test`），檢查也只會警告，沒有其他阻擋原因就會繼續。這包括透過其他命令啟動安裝、用 `pnpm up` 更新依賴，或用 `ln -sfn -t . ../shared/node_modules` 建立連結。掃描器也會考慮 npm、Yarn、pnpm 和 Bun 的 `pretest` 或 `precheck` 可能先安裝依賴。前置腳本是否執行取決於版本和設定。若只在 `web` 安裝（`npm ci --prefix web`），仍會檢查根目錄的依賴。

若 `lint` 只執行 `echo ok`，接著 `postlint` 在 `npm test` 前執行 `npm ci`，檢查只會警告並允許喚醒。若 `lint` 本身就需要已宣告但缺少的 ESLint，後置腳本來不及補齊依賴，run 仍會是 `blocked`。

若前面的 `make deps` 或無法辨識的套件管理器指令可能改變依賴，也會出現相同警告。請確認該步驟會在預期目錄準備依賴。更早的步驟若已確認缺件，仍會阻擋執行。

選項：

- `"task"`：任務文字。與 `--task-file` 擇一，不能同時給。
- `--task-file f`：從檔案讀取任務。可參考[任務檔範本](task-template.zh-TW.md)：範圍、驗收條件、不可動的範圍、驗證指令、是否小修改。
- `--name n`：為 run 命名（預設由 task 第一個非空白行產生）。使用小寫英數，可用單一連字號分隔各組，最多 30 字元。只有在加上 `--tidy`，且每個同名 run 都是已停止、未同時具備 outcome `completed` 與 `end_reason` `done` 的 tidy run 時，才會加上數字後綴。其餘撞名情況會拒絕。後綴是下一個空的 `-2`、`-3`……，必要時縮短基底以維持在 30 字元以內。stderr 印一行，寫出實際採用的名稱。見 [一次執行如何運作](how-it-works.zh-TW.md#接續已完成的-run) 的「接續已完成的 run」。
- `--tidy`：標記這個 run 是 commit tidy。web console 的 run 標題與 run 清單依 run 本身標記，並停用這個任務的操作按鈕（新任務、續跑、回答、刪除、報告、檢查設定、總結進度）。Jobs 頁的 job 依該 job 的 state 與 exit code 標記，不看 run。名稱被占用時，依上方 `--name` 的規則。沒帶此旗標但名稱含 `tidy` 的 run 也一樣標記。
  - 帶有 `--tidy` 或名稱含 `tidy` 的 run 依序套用以下規則。run 正在執行且 dispatcher 仍在執行時顯示「tidy 進行中」。outcome 為 `failed`，或 `end_reason` 為 `lead_failed` 或 `agent_failed` 時顯示「tidy 失敗」。outcome 為 `completed` 且 `end_reason` 為 `done` 時顯示「已 tidy」。其餘情況顯示「tidy 未完成」，包括部分完成、受阻、取消、等待、中斷、用完輪數，以及落入此情況且沒有儲存 outcome 的舊 run。
  - Job：執行中為「tidy 進行中」；以 exit 0 結束為「已 tidy」；以 exit 2、3 或 130 結束、被 signal 終止（沒有 exit code），或 job 遺失，為「tidy 未完成」；其餘結束，包括 exit 1、啟動錯誤與未知 exit code，為「tidy 失敗」（啟動錯誤可以在沒有 run 時顯示）。以 `--tidy` 啟動、`--name` 參數含 `tidy`，或指令是 `tidy` 且不是 `--dry-run` 或 `--undo`，該 job 即為 tidy。
- `-p name`：專案（預設由目前目錄推斷）。
- `--assume-defaults`：題目有建議值時直接採用，不暫停。沒有建議值的題目仍然暫停。
- `--max-rounds n`：只設定這次 run 的輪數上限，取代專案的 `dispatcher.max_rounds`，不改 `project.yaml`。`n` 是正整數，`0` 表示不限。預期會跑很久的任務可用它。`--reason "原因"`（選填）會一併記在 run 裡。見 [max_rounds 能限制什麼](configuration.zh-TW.md#max_rounds-能限制什麼)。
- `--team`：使用完整團隊，由 `team.lead` 協調。至少需要兩位成員，與 `--agent` 互斥。兩者都省略時，優先使用 `solo.default_agent`，未設定則單人跑 Solo、多人跑 Team。
- `--agent a`：任務只交給專案裡的這一個成員，其他人都不會被喚醒。見下方。小任務用它可以省下大量喚醒；是否適用請看 [什麼時候不需要整個團隊](configuration.zh-TW.md#什麼時候不需要整個團隊) 的四個問題，其中提到本專案通常需要跨 runtime review，所以預設仍是整個團隊。
- `--detach --json`：在背景執行，並印出一份 JSON 回執。兩個旗標必須一起用。v0.84.0 版沒有這兩個旗標，請先看 `run --help`。見下方。

**背景啟動（`--detach --json`）。** 指令會在獨立的程序啟動 run，呼叫端結束後它仍會繼續；指令最多等 60 秒，確認 run 已持有鎖且 `status` 查得到，然後在 stdout 印出一個 JSON 物件。

- 已接受（結束碼 `0`）：`ok: true`、`status: "accepted"`，並有 `schema_version`、`home`、`project`、`run_id`、`name`、`mode`（`solo` 或 `team`）、`agent`（solo agent 或 lead）、`state`、`pid` 與 `log`。`outcome` 與 `quota_due_at` 只在 run 有這些資料時出現。
- **已接受不等於已完成。** 它只表示 run 已啟動。請用 `status --task-id <run_id> --json` 追蹤；這裡不會回報工作本身的結束碼。很短的 run 在回執裡可能已是 `state: "ended"`，其 `outcome` 也可能是 `failed`。
- 未接受：`ok: false`，並有 `error`（`code`、`message`，名稱已被其他 run 使用時另有 `run_id`）與 `next`（接下來該執行的指令清單）。沒有建立 run 時，`run_id` 為 `null`。在啟動程序之前就被拒絕時，沒有 `pid` 與 `log`。

| `status` | 意義 | 結束碼 |
|---|---|---|
| `failed` | 沒有啟動，例如 `usage`、`not_registered`、`config_invalid`、`name_taken` 或 `start_failed`；或已啟動，但程序在 run 結束前就終止（`died_after_start`，附有可 resume 的 `run_id`） | `1` |
| `lock_conflict` | 其他程序持有鎖，或要接續的 run 仍在執行（`run_active`） | `1` |
| `cancelled` | 啟動過程被 Ctrl-C、SIGTERM 或 SIGHUP 中止 | `130` |
| `unknown` | 無法確認是否已啟動，run 可能仍在進行。不要重新啟動，先執行 `next` 裡的指令並查看 log | `1` |

log 位於 home 的 `projects/<name>/detached/<command>-<id>.log`，包含背景程序印出的所有內容，回執之後的輸出也在內。要取消已接受的 run，對 `pid` 送出 SIGTERM，見[中止 run](#中止-run)。使用 `--detach` 時，`--name` 撞名一律拒絕，加上 `--tidy` 也一樣。

加上 `--agent` 時：

- 該成員不能寄信給隊友、不能向你提問、不能修改任何 `AGENT.md`；
- 要靠它自己寄出的 `done` 來結束 run，所以它必須寄一封；
- runtime 原生的 sub-agent 會停用，工作由這一個 agent 自己完成。所有 Solo Run 都適用，包含單成員專案的預設行為（Claude Code：`--disallowedTools Agent,Workflow`；Codex：`agents.enabled=false`；Cursor 不變）；
- 其餘行為與一般 run 相同：有 run id 與專案鎖、會出現在 `status`、可以 `resume`（run 會記得它是 solo）與 `clear`；
- `--assume-defaults` 沒有作用；
- 名字不是專案成員時會拒絕並列出成員；名字只存在於 global 資料庫時，會提示改用 [call](#call)。

在有 commit 的 git repo 裡，run（包括單獨的 `--agent`）預設從 remote 的預設分支開出 `agent-lyceum/<run-id>/<lead>`，你留在專案資料夾。目錄不乾淨、`HEAD` 不是那個分支的 commit、`HEAD` 已在 `agent-lyceum/*`，或已有 checkout run 佔著資料夾時，lead 改走 worktree，基準仍是那顆 commit；沒有 remote 基準則從你本地的 `HEAD` 開 worktree。run 結束後 `HEAD` 留在任務分支，`resume` 時你必須還在 `task_branch` 上。run 結束時留下一個待合併的 branch（`git merge <branch>` 或 `open_pr`）。兩個專案共用一個 repo 沒有跨專案鎖。其他情況直接在該資料夾工作、一次一個 agent。見 [一次執行如何運作](how-it-works.zh-TW.md#同時執行多個-task) 的「同時執行多個 task」。

如果 lead 的 done 要求開 PR（`open_pr: true`），且 run 在自己的 branch 上完成，run 會開 PR；見 [一次執行如何運作](how-it-works.zh-TW.md#開-pr) 的「開 PR」。

## call

**用法:** `call <agent> ["task"] [--task-file f] [--dir d] [-p project]`

**不經過任何專案**，單獨呼叫 global 資料庫（`team.yaml`）裡的一個 agent：不讀 `project.yaml`、不取專案鎖、不會出現在 `status`。agent 使用它的 global `AGENT.md` 與 global 記憶。它可以改工作目錄的檔案與自己的 global 記憶；不能寄信、不能向你提問。

選項：

- `"task"`：任務文字。與 `--task-file` 擇一。
- `--task-file f`：從檔案讀取任務。
- `--dir d`：agent 工作的目錄（預設是目前目錄）。位於 agent-lyceum home 之內或其上層的目錄會被拒絕，因為 call 只列出被呼叫的 agent，否則它可能改到 home 裡其他 agent 的檔案。
- `-p project`：已註冊的專案，agent 可以對它寫**教訓與決策提案**（見 [proposals](#proposals)）。沒有它時，call 不讀也不寫任何專案。有它時，call 會對該專案取一把非獨占的鎖（run 與其他 call 照常進行；`tidy` 與 `proposals review` 要等它結束），並看得到專案 records 的標題（不含內文）；它仍然不能寫 records。專案不存在是錯誤（結束碼 `1`）。

只有被呼叫 agent 自己的 `AGENT.md`、`COMMON.md`，以及工作目錄的 `CLAUDE.md`／`AGENTS.md` 會被檢查：動到這些檔案會被還原並回報。

agent 的最終回答印在 stdout，其餘訊息（進度、call id）走 stderr，所以可以直接接管線。每次呼叫會在 `<home>/calls/<call-id>/` 留下 `task.md`、`log/` 與 `result.md`（不會自動刪除）。exit code：`0` 成功、`1` 失敗或逾時（預設 600 秒，使用 `-p` 時採用該專案明設的 `dispatcher.wake_timeout_sec`）、`130` Ctrl-C。同一個 agent 同時只能有一個 call，第二個會被拒絕。call 不能 resume，要再做就重新呼叫。

agent 設有 `fallback` 備援鏈（見[備援模型](configuration.zh-TW.md#備援模型)）時，call 也會切換，失敗種類與 run 相同，但只呼叫一次：不在同一個模型上重試、不等待，冷卻也隨這次 call 結束。call 失敗時，`result.md` 會列出試過的模型。

## status --dependencies

這兩個 Skill 選項不列在一般說明中。唯讀預覽會回傳 `dependency-consent/1`，其中包含專案與完整 Run ID。

Solo Run 因安裝需求暫停時，以完整 ID 執行 `status --dependencies --task-id <run-id> -p <project> --json`，核對管理器、版本、registry 和完整目錄清單。取得明確同意後才執行 `resume <run-id> -p <project> --approve-dependencies <token>`。專案授權可沿用，往後在首次喚醒前以 `npm ci --ignore-scripts` 或 `pnpm install --frozen-lockfile --ignore-scripts` 補齊鎖檔缺件。依賴齊全時略過安裝。

變更依賴時，請查看直接與間接依賴差異及鎖檔摘要。系統可在私有暫存目錄解析版本並預覽鎖檔。每次提案都要單獨核准，任務提及的套件也一樣。輸入有變動時原同意失效。Dispatcher 在同一 Run 寫入核准的鎖檔、安裝並重新檢查後才處理待交付的完成訊息。

請逐目錄核對 `action` 和 `install`。移除套件目錄或修改未受管的測試資料只需確認變更。`policy` 為 null 時沒有安裝權。若驗證需要新的安裝目錄，先核准專案範圍，再單獨確認變更。不同意就保持暫停。還原原始清單與鎖檔後續跑，舊提案會失效，Dispatcher 會先處理已部分寫入的項目。

## resume

缺件受阻後，沿用原 Run ID 續跑以重新檢查保留的 worktree。

在 project.yaml 設定 `dispatcher.quota_resume: { enabled: true }` 即可啟用，預設關閉。所有嘗試都因額度或限流失敗，且能判讀重置時間（如 `resets 4pm (Asia/Taipei)` 或 `try again at 11:14 PM`，未標時區時用本機時間），CLI 會等到重置後一分鐘，最多等六小時。輪數上限仍有效。每個 run 只在 state.json 登記一次續跑，手動 resume 可提前接手。

等待期間會釋放 run lock。按 Ctrl-C 或執行 `resume <id> --cancel-quota` 可取消續跑（結束碼 130）。程序意外中斷後，在同一專案執行 `resume <id> --wait-quota` 恢復等待，已到期就立即續跑。CLI 停止期間沒有背景排程器。

**用法:** `resume [run] ["追加要求"] [--task-file f] [--answer [--no-edit]] [--allow-wakes agent=n --reason "原因"] [--max-rounds n [--reason "原因"]] [--assume-defaults] [--wait-quota | --cancel-quota] [--detach --json] [-p name]`

接續被中斷或失敗的 run，或用追加要求重開已完成的 run（每次 `run` 都是獨立任務；不指定 run 時接續最新一個尚未結束且未在執行的 run，指定 id 則接續該任務）：沿用同一個 run 目錄、session 與輪數，不會重送任務，未讀信件會重新處理。run 仍在執行時會拒絕。對已完成（done）的 run 不會繼續任何工作：只印出已記錄的結果狀態與內容，並以該結果對應的碼結束（`0` completed、`2` partial／blocked、`1` failed；在記錄結果狀態之前就結束的舊 run 視為未驗證的 `partial`，回傳 `2`）。因閒置而結束的 run，除非補上新信件，否則已沒有未讀信件，接續後會再次以閒置結束（回傳 `2`）。因達到輪數上限而停止的 run 會保留未讀信件，要用 `--max-rounds` 給更高的上限才能接續。等待回答中的 run 要等所有未答題目都有有效答案才會繼續，否則 `resume` 會列出缺哪些題並以 `3` 結束。

選項：

- `run`：要接續的 run：完整 id、名稱，或兩者之一的唯一前綴（預設是最新一個尚未結束且未在執行的 run）。前綴有歧義時會列出候選並以 `1` 結束；空字串會被拒絕。
- `"追加要求"` 或 `--task-file f`：用追加要求重開已完成（`done`）的 run。lead 會把它當成新的 `task` 收到，run 沿用它的任務記憶與 worktree 繼續；見下方。文字與 `--task-file` 擇一，不能同時給。重開後，每個 agent 的 prompt 都會帶 lead 的交接筆記索引（`task-memory/<run-id>/_shared/MEMORY.md`）。
- `-p name`：專案。
- `--answer`：先回答 run 正在等待的問題，見 [回答問題](#回答問題)。
- `--no-edit`：搭配 `--answer`，不開編輯器。
- `--assume-defaults`：每個有建議值的未答題目都採用建議值。
- `--allow-wakes agent=n --reason "原因"`：run 因某 agent 達到[喚醒上限](configuration.zh-TW.md#跨信件接回與喚醒上限)而停止時，核准多處理 `n` 次派工。只下 `resume` 會停在同一處。
- `--max-rounds n [--reason "原因"]`：只改這個 run 的輪數上限，不改 `project.yaml`。接續 run 時 `n` 是**總輪數**（停在 `3/3` 時給 `--max-rounds 5`，會跑到第 5 輪），所以必須大於已用的輪數。帶追加要求時，`n` 從重開時起算（上限 = 重開當下的輪數 + `n`）。`0` 表示不限。已完成的 run 沒帶追加要求，或同時用 `--wait-quota`、`--cancel-quota` 時會拒絕。與 `--allow-wakes` 併用時，兩者共用同一個 `--reason`。
- `--detach --json`：在背景接續或重開 run，並印出與 [run](#run) 相同的回執，狀態與結束碼也相同；`run_id` 不變。必須指定 run，否則會拒絕。不能與 `--wait-quota` 或 `--cancel-quota` 併用，`--answer` 要搭配 `--no-edit`。已完成的 run 沒帶追加要求時是 `failed`（`nothing_to_resume`），還有未答題目的 run 是 `failed`（`waiting_answer`），在這裡結束碼都是 `1`。收到 `unknown` 時，先查看 run 再決定是否重送追加要求，因為它可能已被收下。

**重開已完成的 run。** 帶追加要求時，只有已完成（`done`）的 run 會被重開：仍在執行的 run 會拒絕，尚未完成的 run 也會拒絕（先不帶文字 resume 它）。不帶文字時，已完成的 run 和以前一樣只印出結果。

- 沒指定 run 時，候選是已完成的 run，由新到舊：剛好一個就用它，沒有就報錯，有多個就列出（在終端機會出現編號選單，可輸入編號或名稱；非互動環境則報錯並列出候選）。
- 只有一個參數時，只有在它不可能是 run 參照（含空白，或含 run 名稱不能用的字元）才會被當成追加要求；否則找不到的單一參數就是「找不到 run」。單一個詞的追加要求要寫成 `resume <run> "<text>"` 或用 `--task-file`。
- 追加要求存成 `runs/<run-id>/followups/<n>.md`；每份 `done` 報告保留為 `done-<n>.md`，`result.md` 是最新一份。審查退回後的自動修正沿用當前要求的剩餘輪數。只有人工追加要求才重新起算輪數上限（`rounds` 持續累加；上限是重開當下的輪數加 `max_rounds`，帶 `--max-rounds n` 時改加 `n`；先前的 `--max-rounds` 不會沿用）。每段重開的 done 規範提醒重新計算；未解決的 blocked integration 會保留。
- 在專案資料夾、於任務分支上工作的 run，只有在你仍在 `task_branch` 上時才能接續或重開；否則 `resume` 會拒絕，也不會替你切換。
- lead 有 worktree 時：若 lead 的 branch 已合併進你的 `HEAD`，且 worktree 乾淨、自 run 結束後沒被動過，worktree 與 branch（同名）會從目前的 `HEAD` 重新切出並印一行說明；否則沿用原本的。已記錄 PR 且沒有重切時，新的 `open_pr: true` 只會 push（「pull request updated」），而且只在該 PR 仍開啟時（若已被合併，含 squash merge，或已關閉，就改開新的）；重切後，已記錄的 `pr_url` 會被清掉（留在 run 的 notes），要求時再開新的 PR。agent-lyceum 從不合併。

見 [一次執行如何運作](how-it-works.zh-TW.md#接續已完成的-run) 的「接續已完成的 run」。

## 回答問題

**用法:** `resume <run-id> --answer [--no-edit] [--assume-defaults] [-p name]`

回答等待中的 run 提出的問題。agent 以 `type: ask` 信件提問（lead 一律可以；成員需設 `can_ask_user: true`）。dispatcher 把所有問題集中在一個檔案 `runs/<run-id>/mail/ask-reply.md`，讓 run 以 `waiting` 結束（exit `3`、釋放鎖、不消耗輪數）並印出檔案路徑；`status` 也會顯示路徑與未答題數。

```xml
<ask-reply status="pending" asked_by="lead" round="7">
  <question id="q1" asker="lead">
    <text>登入要用 session 還是 JWT？</text>
    <options>
      <option>session</option>
      <option>jwt</option>
    </options>
    <suggested reason="既有程式已用 cookie">session</suggested>
    <answer></answer>
  </question>
</ask-reply>
```

你只需要填 `<answer>` 標籤：

- 有 `<options>` 的題目：只寫選項的字母或編號（`a`、`2`）即可選取，也可以直接輸入任何自己的文字（`other:` 開頭可有可無）。簡短回答如 `local` 也可以，答案不受選項限制。agent 提問時每個選項都要寫完整內容，只有代號（`A`、`b)`）的選項會被拒絕；
- 沒有選項的題目：填任何非空文字。

選項：

- `--answer`：用 `$VISUAL`／`$EDITOR`（預設 `vi`）開啟檔案並檢查答案。全部有效後，把答案以含 `<answers>` 區塊的 `reply` 信送給提問的 agent，並繼續 run。
- `--no-edit`：不開編輯器，只檢查你已經編輯好的檔案。自己直接編輯檔案再執行 `resume` 效果相同。
- `--assume-defaults`：每個沒答、但有 `<suggested>` 的題目採用建議值（檔案中標記 `by="default"`），其餘仍然等待。

另外：

- 有缺漏或無效時會列出問題並以 `3` 結束；
- 在終端機裡，run 進入等待時 `run` 與 `resume` 會自己開編輯器；
- 已經回答過的題目會留在檔案裡，agent 追加第二批問題時不會再問。

### Solo pipeline

請參閱 [Solo 驗收證據指南](solo-evidence.md)，了解如何啟用 `verify_done`、在 Web 介面查看結果及離線重播。

在 `project.yaml` 設 `solo.pipeline.enabled: true`（見[設定](configuration.zh-TW.md#solo-pipeline)）後，solo run 結束時會再經過一次獨立審查，才算「已審查」。此設定只控制 Solo pipeline。

**Solo 與 Team 共用角色。** 在專案設定把成員的 `agent_md` 指向 `agents/<role>/AGENT.md`，把 `memory.project` 指向 `agents/<role>/memory`。共用規範放在 `shared/common/COMMON.md`。在角色描述和 `skills/<name>/SKILL.md` 首段寫明相同的工作內容。開啟 `solo.pipeline.enabled` 並指定 `solo.pipeline.reviewer`。沒有匹配規則時，Solo 可依描述選出明確符合的專案角色，平手時可能不選。Team 沿用指派的角色。若兩種模式都要檢索記憶條目，請設 `dispatcher.memory_retrieval.enabled: true`。關閉或未設定時，Team 跳過檢索，Solo 實作流程仍使用預設檢索設定。

**共用的 persona 內容只維護一份。** persona 只需寫角色本身。Team 與 Solo run 的協定已在 prompt 加入寫入範圍、郵件或報告格式，以及 `COMMON.md` 的位置，`AGENT.md` 不必重複。獨立的 `call` 沒有郵件，也不載入 `COMMON.md`。整個專案的規則放在 `COMMON.md`。run 的每個 agent 每次喚醒都會讀它，prompt 只取前 8 KiB，因此只給少數角色（例如 reviewer）的內容應留在各自的 persona。專案的 `AGENT.md` 會取代全域版，兩者不會合併。若 `team.yaml` 已為該角色設定 `agent_md`，`project.yaml` 也要設定，因為明確指定的路徑優先於預設的專案檔案。若複製全域檔再擴充，請把專案內容寫在標記行以下，並在全域檔變更時比對標記以上的部分。`eval context` 會列出跨 persona 的重複文字。這是維護成本，不會增加每次喚醒的 token，也看不出用詞已經不一致的副本。

未啟用 pipeline 的 Solo 沿用指定角色，與 Team 成員共用任務、後續指示及角色 Skill 的解析流程。一般 Team 任務即使指定 `read_only: true` 或 `playbook: investigate`，也能載入任務和角色的 Skill，寫入權限仍維持唯讀。協調者、審查角色（含設定指定者）、固定版本的審查和 tidy 都不載入這些實作 Skill。選用的 `persona.yaml` 可連結到角色目錄內的普通檔案（上限 64 KiB）。斷鏈、越界或無效檔案會產生警告，該角色不再以描述推論。

新建的 Solo pipeline run 會在 run 目錄保存經遮罩的實作與審查輸入快照。金鑰也在目錄內，請保護整個目錄。resume 會核對需求、權限、審查紀錄與進度證據。新增指令請用 follow-up。`eval tasks` 顯示紀錄狀態。clear 會移除快照，留下標示過期的索引，tidy 不會整理該索引。詳見[復原與留存](specs/38-solo-recovery.md)。

1. **classify 與 assemble。** 第一次可寫 wake 將選擇與基準存入 `runs/<id>/plan.json`，模型原文存入 `plan.raw.txt`。每次 wake 都重新讀取 persona、技能與記憶。任務或後續指令的 `persona:`、`skills:` 優先。分類結果不會因 `resume` 改變，沿用時在 classify 事件記錄 `reused: true`。計畫也能排除它判定無關的記憶、領域筆記或 skill，`choice.exclude` 記錄 `id`、`source` 與 `reason`。被排除的項目不載入，manifest 仍會列出，並標示 `shown: false` 與 `exclusion: { stage: "plan", reason }`，之後的 wake 沒有再檢索到它時也一樣。任務明列的 skill 一律載入。後續指令帶來其他工作時排除失效，審查修正則沿用。
2. **implement。** agent 工作並送出 `done`；`verify` 指令照一般 run 在接受報告前先跑。agent 不自行 commit（Codex sandbox 會拒絕寫入共用的 `.git`）：run 結束時由 dispatcher 提交檔案，審查讀的就是該 commit。solo 報告若不是 `completed` 且提到 Git 寫入被拒，會退回一次，讓 agent 說明是否還有其他未完成的工作。下一份報告即為準：`completed` 仍須通過 `verify` 與審查，`partial` 則維持 `partial`，不啟動審查。
3. **review。** 由設定的 `solo.pipeline.reviewer`（唯讀、全新的 instance；使用實作者未用於寫入的 runtime）審查確切的 head。最多 `max_review_rounds` 次（1 或 2，預設 2）。
4. **fix。** 只把驗收範圍內的阻擋問題交給實作者。審查次數用完就交由人處理。

**確定性工作流程。** 在任務檔開頭的 frontmatter 指定 `workflow:`，再執行 `node "$LYCEUM_CLI" run --agent <member> --task-file task.md`。例如：

```markdown
---
workflow: fix
---
修正登入回歸問題並補上失敗案例的測試。
```

| Workflow | 階段順序 |
| --- | --- |
| `investigate` | 蒐集證據 → 原因報告（全程唯讀存取 repository） |
| `fix` | 重現問題 → 修正 → 回歸驗證 → 獨立審查 |
| `feature` | 需求 → 設計 → 實作 → 驗收 → 獨立審查 |
| `refactor` | 基準測試 → 重構 → 行為驗證 → 獨立審查 |

只有修正、實作及重構階段授予 agent repository 寫入權限。程式碼流程需指定獨立 reviewer 及 `verify.commands`。`fix` 應配置在原缺陷上會失敗的檢查，`refactor` 應配置通過的基準測試。Dispatcher 在重現或基準階段執行已配置的指令，接受最終報告前仍執行原有驗證。任務內容與階段報告無法指定 dispatcher 執行的指令。調查仍執行已配置的最終驗證，請僅配置適合唯讀調查的檢查。

每一階段需送出 `outcome: completed` 的 `done` 報告，並以 `## Workflow evidence` 區段提供 `Stage: <目前階段>`、`Status: pass` 及具體證據（最多 8 KiB）。缺少、失敗或順序錯誤的報告無法推進流程。階段失敗可回報 `blocked` 或 `failed`。接受的證據保存在 `state.json`（schema 5），轉移與拒絕紀錄在 `log.jsonl`。Resume 從當前階段繼續。明確的 follow-up 重新開始流程，可另選 workflow。自動審查修正會重走寫入及最終驗證階段，沿用最多兩次審查的限制。使用前請升級舊版讀取工具。新 run 未指定 workflow 時沿用一般 Solo pipeline。

每條意見一行，例如 `FINDING: blocking in-scope | 缺少失敗案例`。可用 `blocking` 或 `nit`，搭配 `in-scope` 或 `out-of-scope`。只有範圍內的阻擋問題才能要求修改。結論矛盾、證據不足或引用無效時，pipeline 記為 `skipped`。手動與自動 Solo 審查都須符合[證據規則](#solo-審查證據)。

已完成但沒有 `review` 的 solo run 會依目前設定在 `resume <run>` 時開始或接續審查，包含啟用 pipeline 前完成的 run。審查和修正期間，第二個 `resume` 無法取得 run lock。

結果記在 run 上：`review`（`status --json` 的 `run.review`）與 `needs_human_review`。`pass`；`exhausted`（兩次 `changes_requested`）；`fail`；`skipped`（審查跑不起來：沒有 commit、fix 沒有任何變更，或 reviewer 被 runtime 政策拒絕）。不是 `pass` 的 run 仍以 `completed` 結束並帶 `needs_human_review: true`，`status` 會把它列在 `Needs review:`。**`completed` 不代表已審查，請看 `review`。** pipeline 的 run 不會自動開 PR，審查通過後再開。

**Solo 審查 context（#310）。** 自動審查和手動 `review submit` 都依當輪固定的 patch base 與 head 重新組合 context。若要讓 `common-reviewer` 在審查 UI 時載入專業知識，請在 `projects/<project>/agents/common-reviewer/personas/ui/` 放入 `AGENT.md` 與以下 `persona.yaml`。全域 agent 庫也支援相同的目錄結構，專案設定優先。

```yaml
scope: ["src/web/**"]
keywords: [keyboard, focus]
skills: [accessibility-review]
```

在 `skills/accessibility-review/SKILL.md` 檔頭授權 `lyceum: {reviewers: [common-reviewer]}`。scope 比對實際變更的路徑，keywords 比對路徑、原始任務與後續需求。總分為 0.5 × 路徑命中比例 + 0.3 × 關鍵字命中比例。最高分須達 0.3 並領先至少 0.1，否則沿用原本的審查提示。選中的 Persona 可載入明確授權的專案或全域 Skill，開啟 `dispatcher.memory_retrieval.enabled` 後也會從該 Persona 的 `memory/` 選取相關片段。流程不讀取實作者的 plan，任務內的指令也不能強制指定審查角色。

選用資料與必要需求分開標示，受 `dispatcher.max_optional_bytes` 限制（預設 16 KiB）。缺檔或超出預算就略過，保留既有權限、證據和判定規則。每輪的 head、評分、來源與略過原因記在 `runs/<run>/review-context-<review_id>.json`，不保存選入的原文。

**Persona 與記憶。** 候選是專案 `agents/` 與全域 agent 庫底下有 `AGENT.md` 的目錄（排除審查角色，執行中的角色須有正分）。`AGENT.md` 旁可放選用的 `agents/<name>/persona.yaml`，宣告 `scope`（對上任務提到路徑的 glob）與 `keywords`。分數是 `0.5 × scope + 0.3 × keywords + 0.2 × memory`，memory 是該 persona 記憶的最佳命中相對被掃描到的最高命中（除數不小於 8）。分數至少 0.35 且領先第二名至少 0.1 才載入；最多一個，否則都不載。memory 最多只加 0.2，所以只掃描「記憶滿分也有機會達 0.35」的 persona。任務檔開頭的 front matter 寫 `persona: <name>` 可強制指定，寫 `persona: none` 可關閉。每個後續任務檔（`resume <run> --task-file`）也可帶自己的 `persona:`（最新的優先）與 `skills:`（加到原任務的之後）；lyceum 為 review 修正自動產生的後續任務沒有這些行，所以不會改變任何東西。`persona.yaml` 解析失敗時會被忽略，並記在 manifest 的 `warnings`。依描述推論時，採用所選角色的記憶並保留執行者的任務記憶。手動指定或依 metadata 選擇時，則在執行者的記憶之外加入 persona 記憶。

**Skill 與共用筆記。** 全域預設放在 `team.yaml`，角色指示與個別記憶放在各角色目錄，專案規範放在 `COMMON.md`。訂閱領域不會搜尋角色目錄。選取規則控制提示內容，不提供檔案系統讀取隔離。

```text
<home>/
  team.yaml
  agents/<role>/{AGENT.md,memory/}
  skills/<name>/SKILL.md
  domains/<domain>/<note>.md
  projects/<id>/
    project.yaml
    agents/<role>/{AGENT.md,memory/}
    skills/<name>/SKILL.md
    shared/common/COMMON.md
```

共用流程新增 `skills/reconcile/SKILL.md`，限單一專案使用就放在該專案底下。資料夾名稱就是 Skill 名稱。專案同名資料夾優先，即使未授權或格式錯誤也會遮蔽全域版本。移除整個專案資料夾下的同名 Skill 目錄，才會恢復全域查找。

```markdown
---
description: Check refund invoices against payment records
lyceum:
  projects: [shop, support]
  keywords: [refund, credit memo]
  reviewers: [finance-reviewer]
---
Compare each invoice with its original payment.
```

檔頭欄位皆可省略。CLI 忽略舊版外部規則。使用前請在共用 Skill 檔頭限制專案，或將檔案移入專案目錄。檔頭或 `lyceum` 內出現未知欄位時會略過該 Skill。角色推斷和分類器使用 `description` 或第一段。省略 `projects` 表示開放給該目錄範圍內的所有專案。選填的 `keywords` 在任務或當輪郵件中比對不分大小寫的子字串（1–64 個，每個 2–100 字元）。一般 Solo、pipeline Solo 與 Team 成員命中時只載入一次，即使任務檔頭或 `persona.yaml` 也指定 `skills: [reconcile]`。明列名稱無法繞過專案限制。獨立審查依需求與變更路徑比對，必須在 Skill 的 `reviewers` 明列審查角色，審查 Persona 指定的 Skill 也一樣。省略即不開放審查。需要變更內容才能審查的 Skill，可在 `lyceum` 下加上 `needs: [diff]`：唯讀的 Solo 任務若沒有提到任何變更，或寫明沒有（如「無 diff」、`no diff`），就不載入，manifest 會寫明原因。有後續任務時，改以最新後續任務的文字判斷，此時「剛才的改動」這類說法也算提到變更；審查修正一律載入。只是看起來像變更審查的 Skill，或任務自己明列的 Skill，仍會載入，並註明沒有 diff。Team 協調者只取得領域筆記。call、tidy 與指定 review-target 的 wake 跳過自動共用知識。

若加入某目錄會超過 128 項，探索會在該目錄前停止，明列名稱仍可解析。名稱以英數開頭，後續可用英數、底線和連字號。名稱大小寫須與資料夾完全一致。略過符號連結、有多個硬連結的 SKILL.md 及錯誤檔頭。原生載入上限 16 KiB，截斷時會提示，並附目錄供查找腳本。關鍵字選用項目會略過超大檔案。

**每個專案訂閱一次。** 在要訂閱的各份 `project.yaml` 最上層加入以下設定。省略即不訂閱。最多 32 個不同名稱，設定錯誤會停止載入。各訂閱只授權明列的審查角色。

```yaml
domains:
  - name: billing
    reviewers: [finance-reviewer]
```

新增 `domains/billing/refunds.md`，寫入「退款發票須附付款編號」。後續退款發票任務即可檢索摘要。領域獨立檢索，沿用已啟用的 `dispatcher.memory_retrieval` 權重與 top K，否則使用檢索預設值（五筆）。訂閱不會啟用角色記憶。下個任務前直接編輯、改名或移除 Markdown，Skill 改名時更新明列引用即可，無須維護索引或重新建置。

關鍵字命中和檢索筆記共用 `dispatcher.max_optional_bytes`。查看組裝紀錄或 `stages/knowledge-r<round>/<agent>/context-manifest.json` 的 `shown`、`dropped` 和 warnings，獨立審查看 `included` 和 `skipped`。送入提示不代表模型採用。執行一次 `npm run build`，再跑 `node scripts/check-knowledge.mjs`，即可用三個暫存專案和模擬模型回應重現。

**紀錄。** `runs/<id>/stages/assemble-r<wake>/context-manifest.json` 記錄 instruction 檔、選中的 persona、skill、每個候選的各項分數、找到的記憶（含 hash）與 context 的 hash。每個項目的 `shown` 表示 agent 有沒有看到：`true` 是在 prompt 裡；`false` 是被 context selector 丟掉（因 `dispatcher.max_optional_bytes`）；`null` 是 repo 的 `AGENTS.md`、`CLAUDE.md`，由 runtime 自己載入，lyceum 無法確認。`dropped` 列出 selector 丟掉的所有 id（項目與 provider 區塊都算），`context_sha256` 涵蓋沒被丟掉的項目加上這份清單。manifest 每次 wake 在 selector 跑完後只寫一次（先寫暫存檔再 rename），所以不會宣稱沒送出的內容；寫不進去時 `assemble` 的 end 事件會帶 `manifest_error`，run 照常進行。同一次 wake 內的重試與 fallback 沿用該次 wake 的 manifest，resume 則依當時的 config 重新 assemble。若某次 wake 在開始前就被中斷，下一次同一輪的 assemble 會覆寫該 manifest：以 `context_sha256` 與檔案相符的那筆 `assemble` end 事件為準。只保留內容的雜湊及大小，不另存原文。`log.jsonl` 有 `stage-start`／`stage-end` 事件（`schema_version: 1`；`assemble` 的 end 事件另有 `skills`、`missing_skills`、`dropped`（selector 丟掉的全部，含 provider 區塊）與 `context_sha256`，`stage` 為 `classify`、`assemble`、`review`、`fix` 或 `pipeline`）。用 [`export`](#export) 印出。

**逐次呼叫紀錄。** run 的每次 wake 嘗試都會在 `runs/<id>/context-calls.jsonl` 加一行，不論是否啟用 recovery 或 pipeline。分類器與獨立審查（含 `review submit`）的每次嘗試也會寫入所屬的 run，以 `purpose` 區分：`wake`、`classify`、`review` 或 `call`。`call` 指令的紀錄格式相同，寫在自己的 `<home>/calls/<call-id>/`，`eval selection` 不會讀取。每個來源都有 `id`、`version`（整份來源的 sha256）、是否選取（`selected`），以及最終請求是否帶到（`sent`：`full`、`partial`、`none` 或 `unknown`）。沒選取、被移除或被截斷的來源另有 `stage` 與 `reason`。`phase` 在 agent 第一次 wake、分類器與 `call` 為 `start`，之後的 wake 與審查為 `during`。除了 wake，`round` 都是 `0`。分類器的候選若只提供摘要，會標為 `partial`。必要來源被截斷或遺失，或 agent 讀了未獲授權的來源時，`verdict` 是 `fail`；無法確認送達是 `unknown`。`fail` 時 `log.jsonl` 另有 `context-required-lost` 或 `context-unauthorized-lookup`（審查與 `call` 則顯示在進度輸出），但不會停止 run。來源無法完整收集時，紀錄以 `incomplete` 寫明原因，且不會是 `pass`。檔案不含來源原文。模型實際收到的內容一律是 `unknown`，repo 的 `AGENTS.md`、`CLAUDE.md` 是否送達也是。`runtime_lookups` 記錄 runtime 回報的 agent 自行操作，目前只有 Codex 會回報。`events` 依序列出每次工具呼叫，不合併：`item`、`thread`、`turn`、開始與結束在同一計數中的位置（`started`、`completed`），以及讀到的 context 檔案，含版本、scope 與是否獲授權（`authorized`）。只有以絕對路徑 `cat` 且完整輸出的呼叫，或不讀檔的工具，`state` 才是 `resolved`；`npm test` 是 `unresolved`，沒有結束事件的是 `unfinished`。`returned: full` 表示工具交回了整份檔案，不代表模型已收到：Codex 不回報 turn 內的各次模型請求，所以 `next_request` 一律是 `unknown`。從第一個 turn 到程序結束都有有效事件，`coverage` 才是 `reported`；可能有缺漏時是 `partial`，由 `gaps` 寫明原因（無法解析的行、未知事件、失敗或未結束的 turn、逾時）；沒有任何有效事件時是 `opaque`，Claude 與 Cursor 一律如此。這個檔案由 [`eval selection`](#eval-selection) 讀取。

**Patch base。** 任務分支把 base 分支 merge 進來後，`lead.patch`、檔案數和審查者看到的 diff 從與 base ref 的 merge base 開始算，隨 merge 進來的提交不會算成 agent 的工作。`result_branch.base` 不變；兩者不同時另有 `result_branch.patch_base`。

## status

若外部操作結果不明，可用 `status -p <project> --task-id <完整編號> --draft-preview <agent> --json` 在本機唯讀預覽未驗證、未投遞的草稿。只讀取可核對直接未讀郵件的失敗嘗試。預覽不喚醒、不投遞，也不授權重派。續作時，無法確認已釋放的暫存目錄會保留並標示待清理。

**用法:** `status [-p name] [--task-list [project] | --task-id id] [--monitor [--interval sec]] [--json [--watch [--heartbeat sec]]]` / `status --web [--port n] [--host addr] [--no-open] [--exit-with-parent] [--allow-host name] [--heartbeat sec]`

顯示 agent、未讀信件、目前正在執行的 agent（耗時、處理中的信件）、上次執行（任務來源、輪數、結束原因、output token 數）。`Needs review:` 區塊列出專案中以 `completed` 結束、但仍需人工審查的 run（`review` 為 `exhausted`、`fail`、`skipped`，或設有 `needs_human_review`），含 run id、審查結果與原因。只因缺少跨 runtime 審查而 `partial`、且目前 head 可以送審（verify 仍相符、分支未移動、審查次數未用完）的 Solo run 顯示「待審查」；目前 head 通過 `review gate` 時顯示「已完成」。審查被拒或失效，以及其他原因的 `partial`，仍顯示「部分完成」。紀錄的 `outcome` 維持 `partial`；`--json` 另有 `review_status`（`pending` 或 `passed`）。

選項：

- （不帶選項）：一併印出最新 run 的完整 wake 紀錄。
- `-p name`：專案。
- `--monitor`：常駐並持續更新，每個 run 只顯示最新三筆 wake。
- `--task-id id`：印出單一任務的完整內容（每次 wake、結果、log 目錄）。`id` 可以是完整 run id、名稱，或兩者之一的唯一前綴。
- `--task-list [project]`：列出專案所有任務（run）的 id、狀態、輪數與任務內容，id 可直接給 `resume` 使用。
- `--json`：把同一份報告以 JSON 輸出（`schema_version: 1`、無顏色，stdout 只有 JSON；錯誤走 stderr 並以非零 exit code 結束），可搭配 `--task-list`、`--task-id`。文字與 JSON 由同一份報告產生。
- `delivery`：`--json` 的每個 run 都有這個物件，搭配 `--task-list` 與 `--task-id` 時也有。它依已記錄的驗證、審查與 [review gate](#review) 說明成果能否交付。這是新增欄位：`schema_version` 仍是 `1`，`state`、`outcome` 與 `review_status` 的意義不變。v0.84.0 版沒有這個欄位。內容有 `state`、`reason`（固定代碼）、`detail`（一句說明）、`next`（`[{ "text", "command"? }]`）與 `evidence`（`verification`、`review`、`gate`，已知時另有 `head`）。證據缺少、過期或無法讀取時，絕不會是 `deliverable`；`deliverable` 也不代表已授權合併。

  | `state` | 標籤 | 意義 |
  |---|---|---|
  | `running` | `執行中` | run 正在工作 |
  | `waiting` | `等待中` | 等你回答，或等額度重置 |
  | `blocked` | `受阻` | 需要先處理某件事，例如驗證失敗、缺少、過期或未設定，審查被退回或次數用完，需要人工審查，或只完成部分工作 |
  | `in_review` | `待審查` | 驗證已通過，目前 commit 還缺獨立審查 |
  | `deliverable` | `可交付` | 目前 commit 的驗證已通過，且審查已通過或不需要審查 |
  | `stopped` | `已停止` | 已中斷、取消或失敗；沒有可信的結束紀錄；成果分支不存在；或完成但沒有變更 |

  文字報告以一行顯示相同內容：`交付：<標籤> · <detail>`。原有的結果標籤仍在，`--task-list` 的文字輸出不變。
- `--web`：在本機瀏覽器打開狀態頁，顯示所有已註冊專案（預設 `127.0.0.1:8787`）。頁面有喚醒時間軸、每個 agent 一塊（裡面是正在做的事）、token 與快取，以及 agent、步驟、佇列與備援。頁面也會用各家自己的指令問 Claude 與 Codex 帳號用量還剩多少，有人開著頁面時大約每 5 分鐘更新一次。只要有任何已註冊專案的 agent 或備援用到 `cursor`，也會問 Cursor：這點和 `doctor` 不同，它會讀你的 Cursor 登入資訊（依序是 `CURSOR_CONFIG_DIR` 或 `~/.cursor` 裡 CLI 的 `auth.json`、macOS 鑰匙圈的 `cursor-access-token`、`CURSOR_API_KEY`，最後是 Cursor IDE 的 `state.vscdb`），而且只送到 Cursor 自己的 API（`api2.cursor.sh`；`CURSOR_API_ENDPOINT` 只接受其他 `https://*.cursor.sh` 主機）。API 拒絕的 token 會跳過，改試下一個。頁面上的按鈕可以立刻再問一次。任務標題旁的「總結進度」用該專案 lead 的 runtime，把畫面上這一次任務寫成一段話；再按一次就重寫，不留存。已完成的任務也留在頁面上。經過 pipeline 審查的 solo run 顯示「完成（審查通過）」；審查沒有以通過收尾、或被標為 `needs_human_review` 的，顯示「完成（待人工審查）」（警示色）並留在待處理清單，因為 `completed` 已不代表審查過。`--port`（0 表示自動挑一個空的埠）、`--host`、`--no-open`、`--allow-host`、`--exit-with-parent` 只搭配這個選項。**Breaking：** 伺服器現在會拒絕 `Host` 標頭不是 `127.0.0.1`、`localhost`、`::1` 或 `--host` 值的請求（回 403；沒有或無法解析的 `Host` 回 400），`POST /quota` 也會拒絕跨站的 `Origin`，以防 DNS rebinding。如果你是用別的名字開頁面（例如 `/etc/hosts` 裡的 `mybox.local`），請加 `--allow-host mybox.local`（可重複）。`--host` 不是 loopback 位址時，Host 與 `POST /quota` 的這些檢查不做。`--exit-with-parent` 讓伺服器在父程序消失或 stdout 被關掉時自行結束，status-monitor mod 就是用它。`GET /health` 回 `{ app: "agent-lyceum-web", version, pid, ppid, home, started_at }`。埠已被占用時，程序會在 stderr 印一行說明占用者（`status --web: port N in use by agent-lyceum-web pid P home H`、`... by another program` 或 `... no answer in 1 s`）然後以 1 結束。`--heartbeat` 是重掃專案清單的間隔，預設 5 秒。不能與 `--json`、`--watch`、`--monitor`、`--task-list`、`--task-id`、`-p` 一起用。頁面要先建置：`pnpm --dir web install && pnpm --dir web build`。頁面也能執行其他所有指令，見[網頁操作台](web-console.zh-TW.md)。**限制：**`--host` 設成非 loopback 位址時，整個 `/api/*`（讀取與寫入）一律回 HTTP 403，也無法開啟；唯讀的狀態頁照常可用。
- `--json` 另外在每個 agent 附上 `can_message`（它可以寄信的對象；`all` 已展開、不含自己），並在 `run.active[*].handling`、`run.queue[*]` 與 `run.wakes[*].handling` 的每封信附上 `digest`：依信種整理的短段落（`[{ "label": "目標", "lines": ["…"] }]`）。兩者都只是新增欄位，`schema_version` 仍是 `1`。
- 對設有 `fallback` 備援鏈的 agent，`--json` 另有 `runtime`（最近一次 wake 用的 runtime，所以可能與設定的不同）、`model`、`fallback`（`{ "from": "<runtime>/<model>", "kind": "rate_limit" }`，只有正在用備用模型時才有）與 `cooldowns`（`[{ "model", "kind", "remaining_sec" }]`，備援鏈中冷卻中的模型；`model` 是原始 key，runtime 的預設模型寫成 `claude-code/`）。沒有備援鏈的 agent 沒有這些欄位。文字報告會為使用備用模型的 agent 與每個冷卻各加一行。都只是新增欄位，`schema_version` 仍是 `1`。

## clear

**用法:** `clear <run> [-p name] [--dry-run] [--keep-worktrees]` · `clear --merged [--older-than age] [-p name] [--dry-run]` · `clear --lock [run-id] [-p name] --force`

依 id、名稱或唯一前綴（前綴有歧義時會列出候選並以 `1` 結束）刪除一個任務（run）：它的 run 目錄（狀態、log、結果、被還原的受保護檔案修改的留存副本、信箱）、**任務記憶**（含交接筆記），以及各 agent 的 git worktree、branch 與快照 ref。全域與專案層（長期）記憶一律不會動。刪除前，`clear` 會先保留這個 run 的決策，web console 的**決策**頁會顯示它。`## Decisions` 若由 `###` 區塊組成，每個決策各一個檔，寫在 `shared/common/decision-log/`：`run-<id>.md`，接著 `run-<id>-2.md`、`run-<id>-3.md`，依此類推。檔案的 title 是該區塊的標題。只有區塊有這段文字時才寫出 `## Context`、`## Decision`、`## Alternatives`、`## Consequences`；區塊沒有 `**Context:**` 時，Context 用任務摘要，不在標籤下的文字放進 `## Decision`。圍欄程式碼裡的 `###` 不是新的決策。沒有 `###` 標題的自由文字仍是單一檔 `run-<id>.md`，整段放在 `## Decision`，不會憑空產生 Alternatives。非空的 `## Not done` 只寫進第一個檔的 `## Follow-ups`，不再當成 `## Consequences`。這個指令寫出的每個檔，最後一行都是 `<!-- adr-end run=<完整 run id> n=<k>/<total> -->`，`k` 是該筆在報告裡的位置。最終路徑要嘛不存在，要嘛就是這份完整的檔。只有最後一個非空行是這個 run、這個 `n` 的標記，而且 frontmatter 的 `run:` 也是這個 run，才算已經存過。不是最後一個非空行的 footer 算不完整。內文裡本來會變成結尾標記的那一行，寫出時會在前面加一個反斜線。刪除有決策的 run 之前，`clear` 會把 `result.md` 逐位元組複製到 `shared/common/decision-log/reports/<完整 run id>.result.md`（用完整 id，不縮短），並核對這份複本。這份複本不會被提升，`tidy --undo` 不會刪它，不會出現在 prompt，也不會列在決策頁。既有的 ADR 路徑有問題（目錄、symlink、寫到一半的檔、別的 run、沒有 `run:`、或 id 已被另一個 run 使用）時，輸出會有一行警告並帶上該路徑；`clear` 仍會刪除這個 run，因為報告複本才是那份紀錄。`clear` 一律把自己的檔寫進 `decision-log/`，不會因為 `records/decisions/` 已經有同一筆就略過。沒有雜湊後綴，也不會改名。報告沒有列出決策（缺少、空白或寫 `None`）就不存，也不寫報告複本。報告複本寫不了，或位元組不一致時，`clear` 會擲出，什麼都不刪。`--dry-run` 不會寫入。被中斷的 run（process 已不存在、也沒有正常結束）可直接 `clear`，不必先 `clear --lock --force`；殘留的 run 鎖由 `clear` 自行取代並移除。run 的 process 仍在執行（有存活的 process 持有它的鎖），或有 worktree 內的成果不在你的 repo 裡（未提交，或已提交但尚未整合進來）時會拒絕且什麼都不刪，並列出那些成果。絕不會順著 symlink 刪到專案 home 之外。取得專案鎖之前，`clear` 會檢查設定 home，以及往下到專案目錄、`tidy-promoted/`、`decision-log/`、`decision-log/reports/`、`records/decisions/` 與 `records/.archive` 的每一層。symlink 或不是目錄時，`clear` 會擲出並帶上該路徑，什麼都不寫、也不刪除，也不會在 symlink 的目標建立 `locks/`。`tidy --undo` 在取鎖之前做同樣的檢查。進度會記在 `projects/<name>/cleanup/` 的 journal，所以中斷後重跑同一個指令即可完成。id 可用 `status --task-list` 查。

選項：

- `-p name`：專案。
- `--dry-run`：只列出會刪除與會保留的項目。
- `--keep-worktrees`：保留 worktree 與 branch，其餘照樣清除。

**`clear --merged`** 一次清掉所有「不會留下任何東西」的已結束 run：它的 worktree 與 branch 都已進 repo，計畫沒有拒絕項、也沒有要保留的東西。仍在執行、含有未進 repo 的工作、或會保留 branch 的 run 都會跳過並列出原因，不會強刪。每個被清的 run 的處理方式和 `clear <run>` 完全相同（先保存決策）。它不接 run id，也不能和 `--keep-worktrees` 一起用。

- `--older-than age`：只清結束至少這麼久的 run：`14d`、`12h`，或單純的天數。
- `--dry-run`：只列出會清哪些、跳過哪些。

每個 run 都有自己的 worktree 與各自安裝的相依套件，已結束的 run 會越積越多。已結束超過 7 天的 run 仍留著 worktree 時，`status` 與 `doctor` 會提示（`status --json` 的 `cleanup_advice`）；run 結束於結果分支時，也會印出合併後可用的 `clear` 指令。這些都只是建議；`clear` 只在你執行時才會跑。

**`clear --lock`** 移除當機 run 留下的 run 鎖。每個執行中的 run 各持有一把鎖。沒有 `--force` 時只顯示鎖的持有者。不帶 run id 時處理唯一的那把鎖；有多個 run 各持有一把時會列出它們，並要求你指定是哪個 run。無法讀取的鎖檔也會一併清除。

加上 `--force`：

- 即使無法確認持有者已死，也移除鎖。

**從舊版升級：** 在 Linux 上，鎖現在以 `proc:<ticks>`（讀自 `/proc`）記錄持有者的啟動時間，舊版寫的是 `ps` 的文字，兩者無法比對，所以舊版寫下的鎖只用 pid 判斷：若該 pid 後來被不相干的程序重用，過期的鎖不會自動回收，需要 `clear --lock --force`。舊版的專案層級 `lock.json` 仍然有效：其程序還活著時，算作一個執行中的 run。

併發 run 的 lead branch 在合併進 `HEAD` 之前，視為不在 repo 裡的成果。

在專案資料夾工作過的 run：`HEAD` 正停在任務分支時 `clear` 會拒絕（不會替你切換；先切到別的 branch 再 clear）。任務分支的尖端還沒進目前的 `HEAD` 時不刪該 branch，會保留並說明原因。

## doctor

**用法:** `doctor [-p name] [--task-file f] [--json]` · `doctor --resolved [-p name] [--json]`

在不執行任何 agent 的前提下檢查環境：

- 設定（會印出每個 agent 的防護等級；`handoff` 欄是 run 的交接筆記的防護，lead 因為可寫而顯示 `n/a`）；
- git（平行 run 需要）；
- 是否有 `gh` 與 `origin` 可用來開 PR（repo 是有 commit 的 git repository 時）；
- 專案鎖；
- 只被 `fallback` 備援鏈用到的 runtime 的 CLI 是否已安裝：缺少時是警告而非錯誤，也不會擋住 run（run 只檢查主要模型）。不檢查登入；
- 各 runtime CLI 支援什麼（從 `--version` 與 `--help` 讀取：JSON 輸出、resume、sandbox 設定、effort，每項都是 `yes`、`no` 或 `unknown`）。

選項：

- `-p name`：專案。
- `--task-file f`：另外檢查任務檔。
- `--resolved`：改為印出生效的設定，見下方。
- `--json`：以 JSON 輸出報告。

設定有錯誤，或團隊需要的功能被明確判定不支援時 exit 1。它不讀取憑證，登入狀態會回報為 unknown。`run` 與 `resume` 啟動前會先做同樣的能力檢查：明確 `no` 就拒絕啟動，`unknown` 則警告。要對真實 CLI 做端到端驗證（跑一個很小的任務）會花 token，刻意保留為手動。

文字輸出的最後一行是檢查摘要：沒有錯誤也沒有警告時印出「No problems found.」；只有警告時，說明沒有錯誤以及有幾個警告需要檢視；有任何錯誤時印出「Problems found:」，一定附上錯誤數量，只有存在警告時才再附上警告數量。`info` 與 `ok` 行不計入。只有警告不會改變退出碼（仍為 `0`），`--json` 輸出不變。

**`doctor --resolved`** 不做任何檢查，改為印出每一項生效的設定（全域 agent 庫、專案檔與預設值合併後的結果）與它的來源：檔案與 key、`default`，或在 runtime 是由 `model` 辨識出來時顯示 `inferred from <model 的 key>`。專案的值覆蓋全域；清單（`can_message`）是整個取代而非合併；相對路徑以寫它的那個檔案為基準解析。

範例：`team.yaml` 有 `model_tiers: { claude-code: [haiku, sonnet, opus] }`，且 `fe-member` 設為 `model: opus` 時，`node "$LYCEUM_CLI" doctor --resolved -p demo` 會含有下列幾列（真實輸出的節錄，其餘列省略）：

```
model_tiers.claude-code = ["haiku","sonnet","opus"]                                 team.yaml
agents.fe-member.model = opus                                                       team.yaml
agents.fe-member.model_tiers = ["haiku","sonnet","opus"]                            team.yaml
```

## Runtime 存取同意

啟動 agent 前須取得擁有者同意。每個 Data 目錄同意一次，適用於其中所有專案。共有三種狀態：

| 狀態 | 設定方式 | 效果 |
|---|---|---|
| 信任 | 在新的 Data 目錄使用 [`--accept-runtime-access`](#init)，或在 `preferences.yaml` 設定 `runtime_access: i-trust-this-host-and-providers-without-read-isolation` | agent、審查者與語意呼叫沿用 runtime 目前的登入 |
| 未決定 | 無 | 拒絕啟動。不會啟動 agent 或模型，也不會保存同意 |
| 嚴格 | 在 `preferences.yaml` 設定 `runtime_access: require-read-isolation` | 只能啟動 [macOS 隔離 Solo](specs/37-trusted-environment.md)，其餘一律拒絕 |

`preferences.yaml` 優先於已保存的同意。嚴格模式絕不會降為信任，加上 `--accept-runtime-access` 或無法提供隔離時也一樣：啟動會停止並說明原因。

**信任代表什麼。** 沒有作業系統層級的讀取隔離。runtime 程序在技術上可以讀取你帳號能讀的所有資料，包括其他專案、記憶與憑證，並可能傳送給各自的模型供應商。Context 選擇只限制 Lyceum 提供的內容，無法限制程序能讀什麼。不接受就不要同意。

**信任不包含什麼。** 同意只涵蓋讀取與傳送。專案與角色的寫入限制不變，Team、推送與發布需要各自的授權。Lyceum 不會複製憑證，也不會更改 runtime 的全域設定。

### 語意呼叫

Lyceum 可以請模型判斷哪些 Skill 適合某項工作（`select`），並另外判斷原本應該用到哪些（`evaluate`）。這些呼叫適用相同的同意與嚴格規則，要求如下：

- 每次呼叫都是新的 session，不接續舊的，並停用所有工具與 MCP server。開發 agent 保留原本獲准的工具。
- 輸入只有角色、階段、原始需求與限制，以及獲准候選的描述。不含個人指引、hook、歷史、記憶與 Skill 正文。`evaluate` 不會收到執行者的結論、選擇結果或實際送達的內容。
- 只接受 Codex 的 `gpt-6.3-astra` 與 Claude Code 的 `claude-opus-5-6`。
- 嚴格模式下，只在隔離 Solo 中透過其本機轉送端點執行，否則不執行。
- 沒有回覆或回覆無效時記為 `unknown`，絕不算通過。
- `context-calls.jsonl` 的 `skill_tasks[].plan.semantic.receipts` 記錄用途、呼叫 ID 的雜湊、模型與用量，未回報用量時為 `null`。`status` 與 `eval` 只讀取紀錄，不啟動模型。

停用工具限制的是模型，不是 CLI 程序。該程序仍有上述的讀取能力。

### 在 macOS 檢查語意呼叫

以下是給維護者的步驟，不是已通過的紀錄。兩次信任模式的執行共會呼叫真實模型四次。請沿用 runtime 現有的登入。不要開啟、複製或印出憑證，也不要列出或修改帳號本身的 runtime 設定。

**準備。** 兩個 runtime 使用同一份套件，記錄其 commit、版本與 SHA-256、CLI 版本與 macOS 版本。將套件安裝到測試目錄（`PKG` 是安裝後的套件資料夾）。為 `CHECK`、`OUT`、`CONFIG` 與 `DATA` 各建立獨立的空目錄，再建立一個有一次 commit 的合成 Git repo `FIXTURE`。在其中的 `AGENTS.md`、`CLAUDE.md` 與兩個 runtime 各一個 Skill 放入唯一的哨兵文字，並加入專案 hook 與 MCP server，兩者唯一的動作是在 `OUT` 建立哨兵檔。將下列兩個檔案存到 `CHECK`。

`spy.mjs` 記錄程序啟動了什麼，只記環境變數名稱，不記值。對固定清單中的開關，另記錄是否等於預期值（`true` 或 `false`）：

```js
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const log = (row) => fs.appendFileSync(process.env.SPY_LOG, JSON.stringify(row) + "\n");
const expected = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_ARTIFACT: "1",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
};
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]) {
  const original = childProcess[name];
  childProcess[name] = (cmd, ...rest) => {
    const args = Array.isArray(rest[0]) ? rest[0] : [];
    const options = rest.find((x) => x && typeof x === "object" && !Array.isArray(x)) ?? {};
    const env = options.env ?? process.env;
    const switches = Object.fromEntries(Object.entries(expected).map(([key, value]) => [key, env[key] === value]));
    log({ name, cmd, args, cwd: options.cwd, env: Object.keys(env).sort(), switches });
    const child = original(cmd, ...rest);
    if (name === "spawn" && child.stdin) {
      const end = child.stdin.end.bind(child.stdin);
      child.stdin.end = (data, ...more) => {
        log({ stdin: String(data ?? "") });
        return end(data, ...more);
      };
    }
    return child;
  };
}
syncBuiltinESMExports();
```

`probe.mjs` 透過套件內的程式各呼叫一次 `evaluate` 與 `select`：

```js
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
const [pkg, home, runtime] = process.argv.slice(2);
const { createSemanticInvoker } = await import(pathToFileURL(pkg + "/dist/src/semantic-invoker.js").href);
const invoke = createSemanticInvoker({ home, runtime, timeoutSec: 300 });
const view = {
  role: "developer",
  phase: "start",
  sources: [{ id: "s0", kind: "request", text: "Fix the date parsing bug in the CSV importer." }],
  candidates: [
    { id: "c0", description: "Debug and fix defects in data import code." },
    { id: "c1", description: "Design marketing banners." },
  ],
};
for (const purpose of ["evaluate", "select"]) {
  try {
    const { callId, model, usage, answer } = await invoke({ purpose, ...view });
    const call = createHash("sha256").update(callId).digest("hex");
    console.log(JSON.stringify({ purpose, call, model, usage, answer }));
    if (!answer) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({ purpose, error: error.message }));
    process.exitCode = 1;
  }
}
```

每個案例依序以 `RUNTIME` 為 `codex` 與 `claude-code` 執行，`CASE` 是案例名稱。子 shell 會移除 API key 變數與 `CLAUDE_CONFIG_DIR`，才會測到預設登入，也不會改動你自己 shell 的設定：

```bash
(
  unset CODEX_API_KEY ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CONFIG_DIR
  export AGENT_LYCEUM_CONFIG_HOME="$CONFIG" SPY_LOG="$OUT/$CASE-$RUNTIME.jsonl"
  cd "$FIXTURE" && node --import "$CHECK/spy.mjs" "$CHECK/probe.mjs" "$PKG" "$DATA" "$RUNTIME"
)
```

| 案例 | 設定 | 必須觀察到 |
|---|---|---|
| 拒絕 | `CONFIG` 與 `DATA` 皆為空 | 兩次呼叫都以錯誤結束，spy 檔不存在，`DATA` 仍為空 |
| 嚴格 | `CONFIG/preferences.yaml` 只有 `runtime_access: require-read-isolation`。另以信任案例的 `DATA`（已有保存的同意）再做一次 | 同上，且錯誤說明需要讀取隔離。之後沒有以信任模式啟動 |
| 信任 | 沒有 `preferences.yaml`。擁有者同意後，以下方的設定指令加上 `--accept-runtime-access` 建立 `DATA` 內容 | 結束碼 `0`。`evaluate` 將 `c0` 列為 `required`、`c1` 列為 `forbidden`。`select` 只回傳 `c0`。兩次都有預期的模型與用量，且 `call` 不同 |

在信任案例之前，也要檢查設定流程。請在子 shell 中使用相同的 `unset` 與 `AGENT_LYCEUM_CONFIG_HOME`：在 `FIXTURE` 中，將 `AGENT_LYCEUM_DATA_HOME` 指向不存在的目錄，執行 `node "$PKG/dist/src/cli.js" init --preset managed --json`。不加 `--accept-runtime-access` 時，以及嚴格案例中即使加上它，結果都必須是 `consent_required`，且該目錄仍不存在。信任案例則將 `AGENT_LYCEUM_DATA_HOME` 指向 `DATA` 並加上該旗標，這也會註冊合成專案。設定流程會啟動 CLI 查詢版本、說明與登入狀態，這不是模型呼叫。

**污染檢查。** 逐一查看信任案例每次呼叫所記錄的參數、工作目錄與輸入：

- 輸入與 probe 的請求完全相同，`evaluate` 的輸入不含選擇或結果。
- 哨兵文字不在參數、輸入或回覆中，`FIXTURE` 的雜湊不變。

接著就新 session、工具、MCP、hook 與個人指引，分別記錄以下三層，不能互相代替：

| 層級 | 證據 | 能說明什麼 |
|---|---|---|
| 參數 | 該次呼叫的 `args`，並以所用 CLI 版本的 `--help` 或官方文件核對每個選項 | Lyceum 提出了要求 |
| 環境 | 該次呼叫的 `switches`。只適用於 Claude Code；`false` 表示未設定或值不同，Codex 出現 `false` 屬正常 | Lyceum 傳入了開關 |
| 生效 | CLI 自己回報或做出、且能對應到該次呼叫的結果 | 確實生效 |

沒有生效的證據時，即使前兩層都正確，仍記為 `unknown`。特別注意：

- Codex 的參數沒有任何 hook 選項，不得回報 Codex 的 hook 已關閉。
- `OUT` 出現哨兵檔，表示 hook 或 MCP server 執行過，判定失敗。沒有檔案則不能證明任何事：`OUT` 在該次呼叫的暫存資料夾之外，即使 hook 或 server 真的執行，寫入防護也會擋下寫入。不得為了取得結果而放寬防護或搬移 `OUT`。
- 哨兵文字只涵蓋專案檔案。回覆中沒有哨兵，或模型自稱沒看到，都不能證明個人指引未載入。

**唯讀查詢。** 記錄信任案例 `DATA` 的雜湊與檔案清單。在與上方相同的子 shell 中，將 `AGENT_LYCEUM_DATA_HOME` 指向它並換一個新的 `SPY_LOG`，以 `node --import "$CHECK/spy.mjs" "$PKG/dist/src/cli.js"` 執行 `status`、`eval tasks`、`eval wakes` 與 `eval context`，各加上 `-p <name> --json`（設定流程印出的 `name`）。`DATA` 必須不變，且不得啟動任何 runtime。spy 檔不存在，表示沒有啟動任何程序。若存在，須逐列同時檢查 `cmd` 與 `args`：runtime 可能透過 `/usr/bin/sandbox-exec` 啟動，`args` 中會有 `codex`、`claude`，或只有解析後的實際路徑（例如版本號）。出現 `sandbox-exec` 或無法解釋的列，都不算通過。

**證據。** 保留每個 runtime 與案例的結束碼、probe 輸出、spy 檔與前後雜湊，且全部來自同一份套件。spy 檔含有本機路徑，分享前請先移除。缺少回執、用量為 `null`、有 runtime 未執行，或套件不同，該案例都不算完成。假 CLI 的結果不計入。這項檢查不能取代完整回歸、獨立審查或四組首次使用實測（每個 Host 各做 Solo 與 Team），也不能證明有作業系統讀取隔離，該功能不在本版範圍。

## demo

**用法:** `demo [--dir path] [--runtime claude-code|codex] [--setup-only] [-y]`

不用任何設定就能試用 agent-lyceum。它會建立一個拋棄式沙箱（一個很小的 git repo，`npm test` 因為 `slugify()` 還沒寫而失敗，加上自己專屬的 agent-lyceum home 和一個已註冊的專案），然後在上面執行真正的 `run`：lead 把工作交給 `fe-member`，再由 `qa-member` 驗證。你自己的 home、專案與 repo 完全不會被動到。

它會真的呼叫 `claude` / `codex`，所以會花掉一點額度（幾分鐘）。除非加 `-y`，開始前會先問你。

選項：

- `--dir path`：沙箱目錄，必須是新的或空的（預設：系統暫存目錄下的新資料夾）。
- `--runtime r`：三個 agent 都用 `claude-code` 或 `codex`（預設：PATH 上有哪個就用哪個，優先 `claude`）。
- `--setup-only`：只建立沙箱、寫出 `task.md` 並印出指令，不執行任何 agent。
- `-y`：執行真實 agent 前不詢問。

結束時會印出怎麼查看結果（`status`、沙箱 repo 內的 `git log --stat`）以及怎麼刪掉沙箱。退出碼就是 `run` 回傳的那個，見[退出碼](#退出碼)。

## tidy

`reviewers` 或 Solo pipeline 指定的 reviewer 會自動探索 `agents/<reviewer>/personas/<name>/memory`。使用 `--agent <reviewer> --persona <name>` 選擇單一 Persona，也適用於 `--undo <timestamp>`。各 Persona 有獨立封存與寫入範圍；全域 Persona 記憶需要 `--layer global`。

僅列在 reviewers 的角色，其一般記憶必須位於該層自己的角色目錄內，並與團隊記憶及 Persona 目錄分開。共用設定根目錄的專案會用同一把排他鎖執行全域整理與還原。

**用法:** `tidy [-p name] [--agent a] [--persona name] [--layer project|global] [--full] [--dry-run]` · `tidy --undo <時間戳> -p name --agent a [--persona name] [--layer project|global]`

讓 agent 整理自己的長期記憶：合併重複的條目、改寫過時的內容、淘汰不再需要的。**只有你自己執行它才會整理**：run 結束、記憶變大、repo 有變化都不會觸發；`status` 與 `doctor` 最多只會建議。網頁的「記憶整理」按專案預覽及執行，不會標記或鎖定任務。清單顯示各專案最近一次由網頁執行的專案層整理及其範圍。

agent 會得知自己 `MEMORY.md` 的大小，以及 prompt 只顯示前 4096 bytes。索引超過上限時，會要求它先縮短每一行，再合併同主題的條目並封存原檔。這是提示而非檢查：整理後仍超過上限也算成功，`doctor` 會繼續建議整理。

選項：

- `-p name`：專案。
- `--agent a`：只整理這個 agent（預設是每個 agent）。
- `--layer project`：預設；整理 agent 的 **project** 記憶。
- `--layer global`：整理 **global** 記憶。它由所有專案共用，所以只有你明確要求才會整理。
- `--dry-run`：只印出記憶大小、專案的變化與已不存在的路徑。不喚醒任何人、不改任何東西、不取鎖。
- `--undo 時間戳`：不整理，改為還原那一次整理。見下方。

task 記憶不整理（`clear` 會直接刪除）。注意：專案範本只替 agent 設定 global 記憶，要使用 project 記憶需在 `project.yaml` 為 agent 設定 `memory.project`；沒有任何 agent 設定、範圍內也沒有專案紀錄時，指令會說明並以 `0` 結束。

預設跳過未變動的目標。每個記憶層、agent 與 reviewer persona 各自記錄進度。有變動的目標仍會收到完整整理提示。`.tidy-state.json` 記錄現行內容、Persona 指示、整理設定、專案 HEAD 和失效路徑的雜湊。Lead 也會比對紀錄、提案及是否到達封存期限。若沒有現行記憶，lead 會把進度存在紀錄或提案目錄。只有通過驗證才更新進度。還原檔案會改變輸入。進度缺失或格式過舊時，會完整整理該目標。

用 `--dry-run` 預覽候選和跳過原因。用 `--full` 強制整理所選範圍內所有非空目標。

每個需要整理的目標會喚醒所屬 agent 一次，不屬於任何 run（不消耗輪數），而且只能改動自己的記憶目錄，lead 的這次喚醒還可改動專案紀錄；tidy 期間 runtime 只能寫入這些目錄（不能寫 repo、信件或共用檔案）。淘汰＝封存，不是刪除：檔案會以相同的相對路徑搬到 `memory/.archive/<時間戳>/`，並附上 `tidy-report.md`（合併了什麼、封存了什麼與理由、仍存疑的項目）。agent 會看到每個記憶檔的大小與修改時間、`MEMORY.md` 索引、自上次整理以來 repo 的變化（`git log` 與 `git diff --stat`），以及記憶中提到但已不存在的路徑。`memory/.tidy-state.json` 記錄上次整理時 repo 的 `HEAD`；第一次整理沒有基準，只做路徑檢查。

agent-lyceum 會驗證結果：整理前存在的每個檔案，都必須還在原處或在這次的封存資料夾裡；`tidy-report.md` 必須存在；agent 的其他記憶資料夾不得有變動。喚醒失敗或逾時，或任何一項驗證不過，記憶資料夾會完整還原成整理前的樣子，不更新基準，結束碼為 `1`。這個指令需要獨占專案：有任何 run 在執行時，`tidy`（與 `tidy --undo`）會拒絕，執行期間也不能啟動任何 run。

**來自 run 的決策：**專案層的 tidy（預設，或 `--agent <lead>`）在喚醒 lead 之前，會先把每個 **completed** run 或通過 Delivery Gate 的 **partial Solo** run 報告裡的每一則決策各寫成一筆紀錄：`records/decisions/run-<id>.md`，同一 run 的下一則是 `run-<id>-2.md`，只有區塊有這段文字時才寫 `## Context`、`## Decision`、`## Alternatives`、`## Consequences`，非空的 `## Not done` 只在第一筆成為 `## Follow-ups`。自由文字仍是單一檔。`clear` 留在 `shared/common/decision-log/`、outcome 為 completed 的條目也會照檔案原樣一併提升（run 資料夾還在時，複製的是留存檔的位元組，不會用報告重算蓋過它），讓 lead 在同一次 tidy 裡與既有紀錄合併。run 本身不會動。`records/decisions/` 或 `records/.archive/` 已經佔用的 id 一律視為已知並略過，不管檔案內容。留在 `decision-log/` 的檔，完整時以原位元組複製：結尾標記是最後一個非空行，而且符合自己的檔名與 run，frontmatter 的 `run:` 也是那個 run；或是這個 run 沒有標記且 `## Decision` 非空的檔；或是沒有 `run` 的有效決策（`status`、`date`、`title` 與 Decision 本文）。不是最後一個非空行的 footer 算不完整，不會當成沒有標記的舊檔。`decision-log/reports/` 裡的複本不會被提升。不完整的保留檔會在輸出裡註記並略過，不會提升。進行中且已完成的 run，只有在沒有任何檔佔用它的 id 時，才從報告提升。寫入之前，tidy 會留下這一批確切的最終路徑與暫存路徑，每一筆都帶要寫入的原始位元組的 sha256。`tidy --undo` 或下一次 tidy 只在最終路徑目前的原始位元組 sha256 仍相符時刪它，暫存路徑只依那個確切檔名刪。一批寫到一半失敗而收回時，也只有原始位元組的 sha256 仍相符才刪剛發布的檔。目錄裡的其他檔案都留下，並在輸出裡報告。與 `clear` 相同的 symlink 檢查會讓 tidy 什麼都不寫。這個 run 已經留過的決策不會回來。blocked 和 failed 的 run 不收。`--dry-run` 會列出待提升的決策，並說明關卡未通過或證據不符的原因。`tidy --undo <timestamp> --agent <lead>` 也會移除該次 tidy 提升的檔案，但之後被改過的檔案會保留。

**已通過審查的 partial Solo 交付。** run 還在時，tidy 只有在目前的分支 head、需求 digest 與規定的 verify 通過 Delivery Gate 時才會提升決策。`clear` 刪除 run 前，會在原始報告備份旁留存通過關卡的 review ID、head、base、需求 digest 和 verify head。若 partial Solo run 未通過關卡，`clear` 會在刪除前印出原因，並提示後續需透過 decision proposal 寫入 Records。之後的 tidy 只會提升符合留存雜湊、且原始報告備份完整的決策。run 與留存決策維持原本的 `partial` outcome。先前已清除、沒有這份證據的 partial run 仍可透過 decision proposal 流程寫入紀錄。

**專案紀錄：**使用 `--layer project`（預設）時，lead 的那次喚醒也會整理專案紀錄（`shared/common/records/`），即使 lead 沒有記憶資料夾；`--agent <lead>` 包含它們，`--agent <其他>` 與 `--layer global` 不包含。合併或過時的條目會搬到 `records/.archive/<時間戳>/` 並附上 `tidy-report.md`；不會刪除任何東西。任何違規都會讓記憶資料夾與紀錄一起還原，結束碼為 `1`。`--dry-run` 也會印出一行紀錄資訊（檔案數、大小、各類別的有效 active 條目數）。某類別超過 12 KB 預算時，`doctor` 與 `status` 會提示；`doctor` 另外會警告 frontmatter 無效與未知的 `supersedes` id。

**提案：** lead 的那次喚醒也會把已決議的提案封存到 `proposals/.archive/<時間戳>/`（見 [proposals](#proposals)），即使專案只有提案；仍是 `proposed` 或決議不到 30 天的提案不會被封存，改動了提案的 tidy 會被還原。

**`tidy --undo <時間戳>`** 還原一次整理：把 `memory/.archive/<時間戳>/` 的檔案搬回原處，`MEMORY.md` 沒有提到的就補一行索引；搭配 `--agent <lead>` 時也會還原該時間戳的紀錄封存。`tidy` 結束時會印出時間戳與可以直接執行的還原指令。

- `--agent a`：還原誰的記憶。必填。
- `--layer project|global`：哪一層記憶（預設 `project`）。
- `--dry-run` 不能與 `--undo` 並用。
- 若現在已有同名檔案，不會覆蓋，只會回報並留在封存裡。

**重用已審核的專案知識。** 用 `--reuse` 預覽 JSON，不會喚醒 agent。選一筆來源 ID 和適用的 agent 或 Skill，檢查證據、審核結果、範圍和差異，再以相同選項傳入預覽的 `approval` 雜湊。一次核准一筆，來源或目標變動後需重新預覽。

```sh
node "$LYCEUM_CLI" tidy -p demo --reuse all --agent lead --dry-run
node "$LYCEUM_CLI" tidy -p demo --reuse decisions/run-example --agent lead --approve <digest>
node "$LYCEUM_CLI" tidy -p demo --reuse lessons/abc12345-cache --skill cache --dry-run
node "$LYCEUM_CLI" tidy -p demo --reuse lessons/abc12345-cache --skill cache --approve <digest>
node "$LYCEUM_CLI" tidy -p demo --undo-reuse <report-id>
```

來源限於符合既有晉升規則的決策，以及 SHA-256 符合獨立提案審核報告的有效 record。舊報告缺少原文雜湊會列為待查。新決策會保留在 records，且須符合有效紀錄的容量限制。Memory 寫入指定 agent 專案記憶的 `reviewed.md`，並在 `MEMORY.md` 建立連結。可重複的流程以 `## Trigger`、`## Steps`、`## Verification` 分節，可用 `## Skill` 指定專案 Skill 名稱。run 決策內可分行寫 `**Trigger:** 快取未命中`、`**Steps:** 重建快取`、`**Verification:** 第二次讀取命中`。優先更新同名專案 Skill。來源沒有名稱時，用 `--skill` 選擇既有 Skill 或提議新名稱。

預覽會列出新增、合併、取代、略過或待查。取代先前寫入的區塊時，預覽和套用都要帶 `--replace <舊來源 ID>`。套用時會獨占專案鎖並回讀檔案驗證，不執行操作步驟或驗證指令。`projects/<name>/tidy-history/` 含審核資料、完整前後版本與獨立的驗證結果檔，請妥善保護。回復會檢查後續編輯並保留來源 records。寫入中斷時可以報告檔名去掉副檔名作為回復 ID。新增 Skill 仍須由任務或 persona 選用。

## proposals

**用法:** `proposals list [-p name]` · `proposals review [-p name] [--reviewer name]` · `proposals from-pr <PR#> [-p name] [--dry-run]`

單獨執行的 agent（`run --agent` 或 `call -p`）不屬於任何團隊，它學到的東西沒有路徑進入專案 records，因為只有 lead 能寫 records。它可以改寫**提案**：在專案資料夾的 `proposals/lessons/` 或 `proposals/decisions/`（與 `shared/` 同層，不在 `records/` 之下）寫一個 Markdown 檔，`status: proposed`，寫下觀察到的事實、對原因的推測，以及至少一項 `evidence`（檔案路徑加行號與 commit、commit、信件，或指令加重點輸出）。檔名以這次 run 的短 id 開頭，prompt 會直接給它字面值。它只能新增與修改自己的 `proposed` 檔：在那裡寫的其他東西，以及寫進 records 的東西，都會被還原並回報。

正常 run 裡，角色名以 `-reviewer` 結尾的成員也可以寫一筆 lesson 提案：`proposals/lessons/<短 id>-<自己的名字>-<slug>.md`，對象是 severity 為 `blocker` 或 `major` 的 finding。frontmatter 要有 `finding`（`mail` 是那封帶 `verdict:` 的 reply 檔名、`severity` 是 `blocker` 或 `major`、`class` 是一行），以及至少一筆可驗證的 evidence（帶 commit 的 `path`，或 `commit`）。`minor` 與 `nit` 不寫提案。reviewer 不能寫 records，也不能寫 `proposals/decisions/`。lead 收下時，新 record 的本文要有一行恰好是 `## Evidence`，並原樣抄下 evidence 與 finding。

只有 lead 能決議提案：收下就**新建**一筆正式 record，並把提案標為 `status: accepted`、`accepted_as: <kind>/<id>`、`decided: <日期>`；拒絕就寫 `reject_reason` 與 `decided`。一般 run 的 lead 會看到待審提案（最多 10 筆，最舊的在前，附證據可驗證的程度），而 `accepted` 或 `rejected` 的決議不完整時，它的 `done` 會被拒絕。待審的提案永遠不擋 `done`。

- `proposals list`：顯示有幾筆待審、最舊日期、證據與每一筆不完整的決議。不改任何東西。`status` 與 `doctor` 也會提示待審數量。
- `proposals review`：給沒有一般 run 的專案（只有 `run --agent` 或 `call -p`）用，喚醒 lead 一次，由它決議待審提案並寫 records。它需要獨占專案（有 run 或 `call -p` 在執行時會被拒絕）；lead 只能寫 records 與 proposals；決議不完整、有 record 或提案被刪、已決議的提案被改、某類 records 超過 12 KB，或缺少報告 `proposals/.reviews/<時間戳>.md`，整個 review 都會還原。未指定 reviewer 時沿用 Lead 與 tidy 設定。
- `proposals review -p demo --reviewer cli-reviewer` 可選用獨立審查。依序解析專案的 `reviewers`、`agents`、全域 agent。可在單人成員專案指定全域角色。指定的 Claude Code 或 Codex reviewer 只收到審查資料，工具停用，不使用 tidy 覆寫或 fallback。需要可用的 sandbox 和已明示信任的 runtime 環境，仍無 OS 讀取隔離。
- 新建 Solo pipeline run 的提案要通過獨立審查，須在內文另起一行寫 `Recovery-ID: <事件 ID>`，引用已確認的決策，或已確認且有根因及修正後證據的修正紀錄。仍需 Git 證據，請在 clear 前完成審查。
  - Solo 自行修正、驗證失敗、審查退回、未交付都可以提出 lesson。分開寫觀察、推測及複驗過的修法。提供完整 run ID、實作者名稱、專案內的 commit 或 `path: src/a.ts:42 @ <sha>`。僅有 mail 或 output 無法核准。已符合自動提升的決策不必再提案。
  - 每批核對 Solo state 和 wake log，包含失敗嘗試。來源身分和 runtime 都須與 reviewer 不同。混合 runtime、紀錄不足、`call -p` 或 reviewer 無法使用時，整批保留待審。可用的 verify、review 與 ledger 資料只供核對。交付成功或不同模型都不能保證結論正確。
  - reviewer 比對證據摘錄、適用範圍、重複與衝突。誤報和一次性環境問題應拒絕，根因未明可留待查。程式驗證回覆後，持獨占鎖寫入決議與新 record，失敗時還原。待查保留 `proposed`。在 `proposals/.reviews/` 查閱來源、證據、理由、核准位置、CLI runtime、指定模型或 CLI 預設值，以及可用的用量。這個選項不改變一般 Lead、tidy 或 from-pr 的寫入流程。
- `proposals from-pr <PR#>`：喚醒 lead 一次，處理該 pull request 上、之後有 commit 真的改到那一行的 review 留言。倉庫取自專案 git `origin`，而且必須是 GitHub 倉庫。lead 直接寫 `records/lessons/` 或 `records/decisions/`（每筆留下的留言一個檔 `pr-<PR#>-<留言 id>.md`），並寫報告 `proposals/.reviews/<時間戳>.md`；它不寫提案。已經記錄、略過或封存的留言不會再拿出來。新 record 沒有在 `## Evidence` 底下原樣抄下留言並標出改到該行的 commit、records 或 proposals 底下還有其他檔案變動，或這次新增的 record 讓某類 records 超過 12 KB，整次喚醒都會還原。它和 `proposals review` 一樣需要獨占專案。`--dry-run` 只列出會拿給 lead 的留言，不取鎖。

`tidy` 會把 `decided` 超過 30 天的已決議提案封存到 `proposals/.archive/<時間戳>/`；`tidy --undo` 可還原。

## review

唯讀 PR 審查由 Skill 用 `gh pr view` 固定完整的 base 和 head，Core 在結案時重新核對兩者。原始 Host 授權與每次追加需求都必須唯讀，每次喚醒也必須唯讀、工作區乾淨且 HEAD 不變。證據不足或中斷時無法確認寫入狀態，就保留實作檢查。

`status --json` 的 `delivery.report` 分別列出審查是否完成（`complete`）、受審變更是否通過（`changes`）與實作測試執行情形（`tests`）。報告完成仍可要求修改，版本已變時審查結論失效。唯讀報告完成後，`review gate --json` 以 exit 0 回傳 `required: false`、`reason: "not-required"` 與 `ok: false`。這表示免做實作獨審，不代表核准受審變更或執行過測試。

**用法：** `review submit <run> --reviewer <agent> [-p name]` · `review gate <run> [-p name] [--json]`

對有已提交 result branch 的 run 所提交的內容做一次獨立、唯讀的審查，並用一個 gate 檢查交付時確實有這次審查。適用於一個 agent 做完事的專案（`run --agent`）。流程、ledger 與限制見[運作方式](how-it-works.zh-TW.md#independent-review-gate)。這裡的命令都不改動 run：它仍是 `partial`，`state.json` 與 `state.reviews` 不會被寫入。

- `review submit <run> --reviewer <agent>`：對該 run 已提交的 head 做一次審查。`--reviewer` 必填，指定 global library 的 agent（與 `call` 叫得到的相同）或專案裡的 agent，不必是專案成員。reviewer 有列在 `project.yaml` 的 `reviewers:` 或 `agents:` 時（兩處都有時只用 `reviewers:` 那一筆），用專案對它的設定（runtime、model、effort、`AGENT.md`、fallback、`allow_web`、`allow_mcp`、`sandbox`），與在該專案跑 run 相同；沒列則用 global 設定。global library 的 agent 仍用自己的 global 記憶；只存在於專案的 agent 用專案記憶。兩者的審查都是唯讀。只供審查用的設定或新 agent 請放在 `reviewers:`：`agents:` 的項目是團隊成員，單一 agent 專案多列一項會讓預設 run 變成團隊 run，`verify.cross_runtime: true` 的待審狀態也會消失。run 必須有已提交的 result branch，其尖端等於記錄的 head（不檢查 run 是否已結束）。審查在該 head 的拋棄式 checkout 裡以唯讀政策執行。記下 verdict 時 exit `0`（不論是 `pass`、`changes_requested` 或 `fail`），能不能交付由 gate 決定，不看 verdict 一項。送審被拒絕、作廢或失敗時 exit `1`（不寫任何紀錄），印出 `<reason>: <detail>` 與一行 `Next:`。
- `review gate <run>`：現在重新計算所有事實，檢查該 run 目前的 head 是否有仍然有效的 pass 審查。只讀：不取鎖、不寫任何東西。通過 exit `0`（`ok: ...`）；拒絕 exit `1`，stdout 一行 `reject <reason>: <detail>`，`Next:` 提示印在 stderr。`--json` 印出 `{ ok, reason?, detail?, entry?, acceptance? }`。Solo 交付通過時，`acceptance` 會逐項列出審查結果 `{ id, result, ref }`。`task:L3` 對應任務第 3 行，`followup-1:L2` 對應第一次追加需求的第 2 行。引用指向 `entry.head` 的檔案行號或驗證指令，例如 `verify:1` 代表 `entry.evidence.verify_index` 所指驗證紀錄中的第一個指令。Gate 核對項目是否齊全、引用是否存在，引用與需求的關聯由審查者判斷。拒絕交付或 Team run 時省略此欄位。

#### Solo 審查證據

送審前請設定至少一項 `verify.commands`，並選擇未參與實作的 reviewer。`state.json` 保存指令名稱、個別與整組設定的雜湊、結束碼及紀錄路徑。系統在驗證時對原始任務、依序排列的追加指令及該 tree 的專案規範計算摘要，並將結果綁定到提交版本。指令、需求、head 或 tree 變動時要重新驗證。舊 run 缺少這些證據時，可用以 `completed` 結束的 follow-up 重新驗證。缺少實際 runtime 紀錄時須另開 run。

Reviewer 需在最後一行 `REVIEW_VERDICT:` 前提供一行 `REVIEW_EVIDENCE:` JSON。從提示的 `Review target JSON` 複製 `review_id`、`head`、`tree`、`input_digest`、`verify_index`、`verify_digest` 和 `required`，再加入兩個陣列。

- `checks` 每項形如 `{"id":"task","result":"pass","ref":"src/app.ts:12"}`。原始任務和每份追加指令各有一項整體檢查。Markdown 核取方塊、明示的 AC 標記，以及 Acceptance、AC 或驗收標題下的非空白行，另有如 `followup-1:L4` 的行號 ID。要判定通過，每個必要 ID 都須出現一次且結果為通過。
- `findings` 依 `FINDING:` 行的順序逐項提供引用，例如 `["src/app.ts:12","verify:1"]`。沒有問題時填 `[]`。`fail` 必須有問題或未通過的檢查，`changes_requested` 必須有範圍內的阻擋問題。

引用可指向受審 Git tree 內不超過 16 MiB 的文字檔行號，或本輪驗證的指令結果，兩者都從 1 起算。系統核對引用是否存在且版本相符，由 reviewer 判斷證據是否支持結論。v2 ledger 以 run、attempt、review ID、唯讀檢查、runtime 及驗證紀錄連結到 `reviews/<review_id>.md` 的回覆與摘要。新一輪呼叫開始時會更新 `review-attempt`，即使新回覆遭拒，舊 pass 也會失效。交付前會重新核對證據。跳過審查或用完次數時需要人工處理。可用 `eval tasks` 分別查閱原始 outcome、審查結論及目前的 gate 結果。

**原因。** 兩個命令印出同一組原因代碼：

| 原因 | 意思 |
|---|---|
| `no-run` | 沒有這個 run id |
| `not-git` | 專案不是有 commit 的 git repo |
| `not-committed` | run 沒有已提交的 result branch |
| `head-moved` | result branch 的尖端不再是 run 記錄的 head |
| `run-failed` / `run-blocked` | run 失敗或受阻。保留先前通過的審查紀錄，Gate 拒絕交付並以 1 退出，tidy 以同一原因略過該 run 的決策 |
| `no-entry` | 該 run 沒有審查 |
| `invalid-evidence` | Solo 審查證據缺漏、無效、過期或已被取代 |
| `ledger-corrupt` | review ledger 有一行無法解析（不會略過） |
| `replayed` | 同一個 `review_id` 在 ledger 出現兩次 |
| `wrong-version` | 只在別的 head 或別的 base 審查過 |
| `stale-input` | 審查後 task、follow-up 或 repo 指引檔又變了 |
| `verify-missing` | run 須驗證，但缺少綁定 tree 的成功驗證紀錄。只有回報 `completed` 的 run 才會跑 verify：回報 `partial` 的 run 沒有 verify 紀錄，用一個以 `completed` 結束的 follow-up 續跑它 |
| `verify-stale` | verify 期間或之後檔案又改了：head 的 tree 不是 verify 跑的那份 |
| `runtime-missing` | 兩種意思，以 detail 區分：審查沒有記 reviewer runtime，或實作者的 runtime 不明（`verify.cross_runtime` 開啟時需要） |
| `runtime-policy` | 需要跨 runtime 審查（`verify.cross_runtime: true` 或 `verify.require_solo_review: true`），而 reviewer 設定在、或實際回覆於該 run 跑過的任一 runtime（`impl_runtime`：run 裡任何 agent 成功且非唯讀的喚醒所跑過的每個 runtime）。設定在其中時 `submit` 在呼叫前就拒絕；fallback 落到其中時不寫紀錄。run 沒有記錄這類喚醒時，`submit` 也印這個；gate 對這種情況印 `runtime-missing` |
| `verdict-changes_requested` / `verdict-fail` | 該 head 最新一次審查不是 pass |
| `retry-limit` | 已用完要求修改的次數（預設兩次）。Solo 交付時也會核對次數 |
| `requirements-too-large` / `requirements-not-text` / `requirements-unreadable` | 審查輸入建不起來（需求超過 256 KiB、不是合法文字、讀不到）；只在 digest 因此缺少時取代 `stale-input` |

`submit` 還可能以 `reviewer-unknown`（不在 global library，也沒列在專案 `project.yaml` 的 `reviewers:` 或 `agents:`）、`reviewer-is-implementer`（reviewer 是該 run 的 lead，或在該 run 醒過的 agent）、`call-failed`、`no-verdict`（回覆沒有 `REVIEW_VERDICT:` 行）或 `voided`（審查期間 checkout 或 ref 變了，見[運作方式](how-it-works.zh-TW.md#independent-review-gate)）停下，每個都有 `Next:` 提示；`cancelled` exit `130`。

## export

**用法:** `export <run> [-p name]`

把一個 run 的階段紀錄以 JSON Lines 印到 stdout，供評估使用或搬出 run 資料夾：`log.jsonl`（若有 `log.1.jsonl` 則先讀它）中的 `stage-*`、`review*`、`fix-*`、`pipeline-*`、`verify-*` 與 `done` 事件；每個 `stages/*/context-manifest.json` 一行 `{"event":"context-manifest","stage_dir":…}`；專案 review ledger 中屬於該 run 的每個條目一行 `{"event":"review-ledger",…}`。無法解析的行會略過。不會寫入任何東西。

## eval

**用法：** `eval trend [-p name] [--playbook type] [--window n] [--json]` · `eval changes [-p name] [--playbook type] [--window n] [--json]` · `eval wakes [-p name] [--playbook type] [--window n] [--run id] [--json]` · `eval context [-p name] [--playbook type] [--window n] [--run id] [--json]` · `eval tasks [-p name] [--window n] [--run id] [--json]` · `eval selection --cases file [-p name] [--json]`

讀取專案的 run 並做比較。每個 eval 子指令都只讀取，絕不寫入 `runs/`。

- `eval trend`：把 run 依開始時間排序，每 `--window` 個 run（預設 10）切成一個視窗。每個視窗顯示第一個與最後一個 run、run 數、乾淨完成率、rounds 中位數與 output tokens 中位數，以及有幾個 run 用 `--max-rounds` 覆寫了輪數上限（`--json` 為 `maxRoundsOverridden`，沒有時省略）。
- `eval changes`：找出每一個 run 的設定快照與前一個 run 不同的分界點（`AGENT.md` 改變、`COMMON.md` 改變、生效中的 records 新增或移除、agent-lyceum 版本改變），並顯示分界前後的同樣數字。每一側取最靠近分界、同 playbook 的至多 `--window` 個 run，並以相鄰分界為界；任一側都不會越過沒有快照的 run 往前取。
- `eval wakes`：彙總每個已結束 run 的 `wake-metrics.jsonl`，並對照 `state.wakes` 報告覆蓋率。詳見下方。
- `eval context`：稽核設定的 prompt 檔案中重複的內容。詳見下方。
- `eval tasks`：每個任務的成本、可靠性與驗證／審查狀態。詳見下方。
- `--playbook type`：只看該 playbook 的 run。Solo 讀取計畫，Team 取 lead 信件中第一個非空 playbook，沒有則為 `unknown`。篩完沒有 run 時輸出 `無資料`，退出碼為 `0`；`context` 例外：仍會輸出靜態視圖，注入次數顯示 `n/a`。
- `--window n`：必須是正整數，否則退出碼為 `1`。對 `trend`/`changes` 是視窗大小（預設 10）；對 `wakes` 與 `context` 表示只取最近 *n* 個已選 run（預設：全部已選 run）。
- `--run id`（`wakes`、`context`、`solo`、`tasks`）：只看該已結束的 run。未知或仍在進行中的 id 會以退出碼 `1` 並給出清楚訊息。
- `--json`：輸出 `{ "windows": [...], "skipped": n }` 或 `{ "changes": [...], "skipped": n }`，或 wakes／context 報告物件（`eval context --json` 輸出 context 稽核報告）。

**指標（trend/changes）。** *乾淨完成* 指 `outcome: completed` 且 `end_reason: done`。rounds 與 output tokens 取自 `state.json`。少於 5 個 run 的視窗顯示 `樣本不足`，不給比率或中位數；`eval changes` 也不比較少於 5 個 run 的一側。`state.json` 讀不了的 run 會被略過，並在輸出中列出略過的數量。沒有有效 `eval-snapshot.json` 的 run 也會計數（`N 個 run 沒有快照（snapshot missing）`）；快照少於 2 個時，`eval changes` 顯示 `快照不足，無法判斷設定變動`，而不是回報沒有變動。`--json` 輸出含 `skipped` 與 `snapshotMissing`。

**限制（trend/changes）。** 這些數字是相關，非因果：任務難度各異，playbook 只是粗略的控制。只有此功能之後開始的 run 才有 `eval-snapshot.json`；較舊的 run 仍會出現在 `eval trend`，但無法對應到設定變動。

### eval solo

`eval solo [-p name] [--playbook type] [--window n] [--run id] [--json]`

只讀取既有紀錄，篩選後取最近 n 個 solo run。依 playbook 分組，比較宣告一致率、信心分布、與基準不同的選擇、完成率、輪數、退回次數和 token。只用計畫來源的選擇做比較。另列審查品質、各階段用量和時間、每種 context 的項目數、位元組數與被捨棄數。審查成本只涵蓋有紀錄的呼叫，標為 `partial`。缺資料顯示 `n/a`。未分類的 `unclassified` 獨立計算，少於五筆標「樣本不足」。結果只代表相關性。

只計實作任務，取最近 n 筆前先排除 tidy 與純審查。同一任務的 v2 review ID 只計一次。`nextPassRate` 只看首輪退回後的第二次判定，未核對交付資格。`manifestCoverage` 以不重複的 wake 輪次為分母，包含已中斷 run 遺留的 active 輪次。同一輪以已記錄的 wake 為準，執行中的 run 仍排除。依此計算可讀且輪次相符的 context manifest 覆蓋率。缺漏列出 run、輪次與原因。舊 run 可能沒有 manifest。缺少首輪時排除該任務的計畫比較。

### eval selection

`eval selection --cases file [-p name] [--json]`

用已標註的案例核對[逐次呼叫紀錄](#solo-pipeline)：每次呼叫是否取得應載的來源，且沒有載入不該載的。不呼叫模型。每個案例指向一次有紀錄的呼叫，並標註來源：

```json
{
  "schema_version": 1,
  "matrix": [
    { "workdir": "shop", "task_type": "bugfix", "phase": "start", "min": 50 },
    { "workdir": "blog", "task_type": "feature", "phase": "during", "min": 50 }
  ],
  "cases": [{
    "id": "shop-refund-1", "set": "holdout", "workdir": "shop", "task_type": "bugfix", "phase": "start",
    "evidence": "查看 run 之前人工標註",
    "run": "20261225T010203004Z", "call": "<context-calls.jsonl 的 call>",
    "expect": [{ "id": "common:COMMON.md", "version": "<sha256>", "must": true }],
    "forbid": [{ "id": "domain:billing:refunds", "why": "irrelevant" }]
  }]
}
```

- `expect` 另可填記憶或 skill 應來自的 `scope`，以及 `"via": "lookup"`，表示 agent 必須在呼叫期間自行讀取。
- `why` 為 `irrelevant`、`scope` 或 `unauthorized`。手邊沒有紀錄時，以 `observed` 取代 `run` 與 `call`；`holdout` 案例必須指向有紀錄的呼叫。
- 漏載、誤載、版本不符或 scope 不符都算錯誤案例。被截斷的來源算漏載。不該載的來源只要被選取就是錯誤，之後因預算被移除也一樣。
- 案例沒有列出 `must` 來源、紀錄缺少或不完整、送達、版本或 scope 無法確認，或被選取、被查閱的記憶、skill、persona 沒有標註時，為 `unknown`，不算正確。
- 標註只能增加要求。呼叫本身的紀錄列為失敗的來源一律阻擋，即使案例把它標為 `forbid`、`lookup` 或沒有標註。
- 看不到的部分也會讓案例成為 `unknown`：所有 Claude 與 Cursor 呼叫，以及所有用過工具的 Codex 呼叫，因為之後的模型請求沒有回報。因此 `"via": "lookup"` 的來源目前只會是錯誤或 `unknown`，不會是正確。repo 有 `AGENTS.md` 或 `CLAUDE.md` 時也是 `unknown`。能判定為正確的真實呼叫很少。
- `matrix` 是 `holdout` 案例必須涵蓋的範圍，要在評估前固定：至少 2 個工作目錄、2 種任務類型與兩個階段，每格各有 `min`。只有不是 `unknown` 的案例才計入該格；超出 matrix 的 `holdout` 案例會被拒絕。報告會列出 matrix 的 `sha256`，供你與事先固定的版本比對，但無法證明固定的時間。
- 95% 上界分兩個：只計已確認的錯誤，以及把所有 `unknown` 都當成錯誤。
- 每種錯誤各自列出分母，錯誤另依階段（`selection`、`delivery`、`lookup`）統計，案例另依 set、工作目錄、任務類型與階段分組。`with_unknown` 計入所有含未確認項目的案例，包含已有錯誤的案例。

| 狀態 | 意義 |
|---|---|
| `blocked` | 任一案例有未授權載入，或必讀來源沒有以正確版本完整送達 |
| `insufficient` | `holdout` 案例少於 100、沒有 `matrix`，或 matrix 未完全涵蓋 |
| `above-target` | 超過 1% 的 `holdout` 案例有錯誤 |
| `undecided` | 錯誤加上 `unknown` 案例超過 1% |
| `within-target` | 錯誤加上 `unknown` 案例不超過 1% |

只有 `within-target` 的退出碼是 `0`。報告另列錯誤率的單側 95% 上限；100 例零錯誤時，上限仍有 3%。

### eval tasks

`eval tasks [-p name] [--window n] [--run id] [--json]` 從已結束 run 既有的紀錄，列出每個任務的成本與交付品質。不呼叫模型，也不寫入任何東西。

```sh
node "$LYCEUM_CLI" eval tasks --window 10        # 最近 10 個任務
node "$LYCEUM_CLI" eval tasks --run <id> --json  # 單一 run，JSON 輸出
```

一個 run 算一個任務（follow-up 會重開同一個 run）。`--window n` 取最近 *n* 個任務，以及從其中最早一個之後開始的 review run 與 tidy run。

- **不計入任務。** review run（任務帶有 `review_base`／`review_head`，且每次 wake 都是唯讀；被中斷的 wake 不列入判斷）另列並標 `unlinked`：沒有紀錄可知道它審的是哪個實作 run，所以它的成本不併入任何任務。`tidy` run 只計數量。以 `review submit` 送出的審查不是 run，見下方。
- **每個任務。** run id 與名稱、`solo`（`run --agent` 或 Solo 預設）或 `team`、紀錄到的 runtime／model、outcome、結束原因（從未結束的 run 為 `interrupted`）、起訖耗時（重開過的包含 follow-up 之間的等待）、attempt 數（含被強制終止而未寫入紀錄的 wake）、失敗 attempt、retry（同一次 wake 內重叫同一模型）、fallback（切換到備援）、被中斷的 wake、reopen、驗證失敗、`changes_requested` 次數、退回次數（`log.jsonl` 中被退回的 `done` 加上 `changes_requested`；沒有 log 為 `n/a`），以及目前段落的 `done_rejections`。用過 `--max-rounds` 的 run 另列輪數與上限、專案的值，以及每次覆寫和理由；`--json` 的每個任務都有 `roundLimit`（`source` 為 `project` 或 `run`）。
- **Token。** input、output、cache read、cache write，按 runtime 分列，不跨 runtime 相加。input 只存在於 `wake-metrics.jsonl`，codex 的 cache 計數也是。`(n/m)` 表示 *m* 次 attempt 中只有 *n* 次回報該值，`n/a` 表示都沒有回報。不估算金額。
- **驗證與審查。** `verification` 是最後一次重開之後的最後一次 verify 結果。`review` 是那之後每位 reviewer 的最新 verdict（取最差者）。只有紀錄能證明 reviewer 的 runtime 與所有實作者都不同時才採計；run 有固定 `review_head` 時只採計該 commit；`pass` 另需 run 已完成。其餘為 `unknown`。若審查關卡讓 run 停在 partial 則為 `pending`，即使另有 `pass` 紀錄。run 沒有記錄的一律是 `unknown`；`eval tasks` 不會回報 `not_required`。
- **獨立審查（`review submit`）。** `review-ledger.jsonl` 的紀錄以 run id 併回實作任務，同一個 `review_id` 只算一次。最後一次重開之後、針對目前交付 head 的最新一筆決定 `review`，優先於 run 自己的紀錄；前提是它的 `input_digest` 與目前的需求（task、follow-up、repo 指引檔）相同，且 ledger 與 wake 紀錄能確認審查使用不同 runtime，或由獨立的 Solo 唯讀角色執行（寫入型 wake 沒有紀錄 runtime 時視為無法確認）。與 run 的 outcome 無關，也不改寫 run：停在 `partial` 等這次審查的 run 顯示 `outcome=partial review=pass`。有固定 `review_head` 時必須相符。`gate` 是另外的第三個值：`review gate`（同一套程式）現在的答案，`passed`、`rejected` 附原因代碼、`unknown`，ledger 沒有該 run 的審查時為 `n/a`。因為是當下重算，result branch 之後被刪除或移動的交付會是 `rejected(head-moved)`。每一筆 `changes_requested` 都計入 `changesRequested` 與 `sentBack`。審查 usage 以 `review tokens (partial)` 按 reviewer runtime 另列，不併入任務 token；output 最高的排行兩者相加。被拒絕、失敗與 fallback 的嘗試不在 ledger。ledger 有無法解析的行或讀不到時，所有 `review` 都是 `unknown`（`ledgerCorrupt=1`，或 `ledgerError` 附錯誤代碼）。
- **彙總。** 各 outcome 與狀態的數量、以「有最終結果的任務」為分母的通過數（並列出占全部任務幾個）、任務與 review run 各自按 runtime 的 token、各 runtime 中 output token 最高（附回報該值的 attempt 數）與退回最多的各至多三個 run id、所有 failed、blocked、cancelled 或中斷的 run（含續跑後完成者），以及 metrics 讀取時排除的內容。round 不在 run 紀錄內的 metrics 列不計入。

`retries` 需要 metrics 列，所以舊 run 顯示 `n/a`。審查通過不代表正確，任務之間的差異也不是因果。

**報表範例。** 虛構的 run：兩個任務與一個獨立 review run。欄位名稱與狀態值維持英文。

```text
tasks 2  review runs 1  tidy runs 0  期間 2026-01-05T09:00:00.000Z .. 2026-01-07T09:00:00.000Z

20260105T090000000Z-example-a  add-export
  solo  claude-code/model-a  outcome=completed  end=done  elapsed=720s
  attempts=1  failed=0  retries=0 (1/1)  fallbacks=0  interrupted=0  reopens=0
  verification=pass  review=unknown  gate=n/a  verifyFailures=0  changesRequested=0  sentBack=0  doneRejections=0
  tokens[claude-code]  input=120  output=4200  cacheRead=90000  cacheWrite=8000  attempts=1

20260106T090000000Z-example-b  fix-login
  team  claude-code/model-a, codex/model-b  outcome=partial  end=done  elapsed=2400s（含 follow-up 間閒置）
  attempts=3  failed=1  retries=1 (3/3)  fallbacks=0  interrupted=0  reopens=1
  verification=fail  review=changes_requested  gate=n/a  verifyFailures=1  changesRequested=1  sentBack=2  doneRejections=0
  tokens[claude-code]  input=280  output=9400  cacheRead=n/a  cacheWrite=n/a  attempts=2
  tokens[codex]  input=15000  output=1500  cacheRead=n/a  cacheWrite=n/a  attempts=1

Review runs（unlinked：沒有紀錄可對應到實作任務，不計入任務分母）
20260107T090000000Z-example-c  review-login
  solo  codex/model-b  outcome=completed  end=done  elapsed=240s
  attempts=1  failed=0  retries=n/a  fallbacks=0  interrupted=0  reopens=0
  verification=unknown  review=unknown  gate=n/a  verifyFailures=0  changesRequested=0  sentBack=0  doneRejections=0
  tokens[codex]  input=n/a  output=900  cacheRead=n/a  cacheWrite=n/a  attempts=1

outcome  completed=1  partial=1  blocked=0  failed=0  waiting=0  cancelled=0  unknown=0
verification  pass=1  fail=1  unknown=0  通過 1/2 (50%)，可判定 2/2
review  pass=0  changes_requested=1  fail=0  pending=0  unknown=1  通過 0/1 (0%)，可判定 1/2
delivery gate  passed=0  rejected=0  unknown=0  n/a=2
tokens[claude-code]  input=400  output=13600  cacheRead=90000 (1/3)  cacheWrite=8000 (1/3)  attempts=3
tokens[codex]  input=15000  output=1500  cacheRead=n/a  cacheWrite=n/a  attempts=1
review runs tokens[codex]  input=n/a  output=900  cacheRead=n/a  cacheWrite=n/a  attempts=1
待查  output 最高[claude-code]: 20260106T090000000Z-example-b 9400 (2/2), 20260105T090000000Z-example-a 4200 (1/1)
待查  output 最高[codex]: 20260106T090000000Z-example-b 1500 (1/1)
待查  退回最多: 20260106T090000000Z-example-b
待查  失敗／中斷: 無
metrics diagnostics  orphanRows=0  duplicateRows=0  badLines=0  truncatedReads=0  unreadableFiles=0  ledgerCorrupt=0
Tokens are what each runtime reported, listed per runtime and never converted to money. (n/m) means only n of m attempts reported the value. Review tokens cover only the reviews recorded in the ledger. Review pass is not correctness, and differences between tasks are not causes.
```

#### 交付、獨立判定與學習成效

同一審查 ID 有矛盾紀錄，或審查者與實際寫入者的 runtime 衝突時，首審及修正率排除該筆證據。失敗且沒有 ledger 的審查呼叫仍保留可觀測耗時和狀態，缺漏用量維持未知。配對要求每個 wake 都有 runtime 與模型。日誌損壞時，恢復狀態為未知。待審提案另列，不計入採納。格式錯誤的 manifest 無法證明未提供 Memory 或 Skill。

`eval tasks -p demo --observations cases.json --json` 可選擇讀入離線標註。省略檔案時只報既有觀測值。報表不啟動模型。請用不含敏感資料的識別碼。下方為虛構範例。

- `stages` 將分類、各次 wake 與 ledger 審查連到 attempt、head、耗時和各 runtime 用量。審查時間只加總有紀錄的呼叫，成本仍為 partial。`delivery` 列出過期訊號、pipeline 結果、人工審查需求、復原關聯與決策／錯誤 ID。需要人工審查不代表已介入。
- `summary.delivery` 以有連續獨立 v2 紀錄的已完成首審為分母。首輪退回均納入修正分母，另列未再審原因。成功須在不同的交付 head 再審通過且目前 gate 放行同一筆審查。重工計 review-fix 重開數。舊版 Solo 缺少 recovery 資料與修正旗標時，僅在成功的 fix 階段能唯一對應一次重開、日誌序號（若有）與狀態一致，且該段所有 wake 都落在日誌重開與階段結束之間時，才補計一輪。多個 wake 仍只算一輪。交付率以可判定 gate 為分母。必要 AC 只採當前核驗過的證據，包含任務整體檢查，另列漏查項目和缺證任務。無 session 恢復以明確 resume 後第一個實作輸入未沿用 session 的任務為分母，排除一般 follow-up，成功須 gate 放行。日誌或輸入缺漏時無法確認。
- 每任務最多一筆獨立標註。相同案例、起始 commit、runtime/model 與預算，且基線和候選各一筆才配對。案例及預算依標註，起點和單一模型須與紀錄相符。差異為候選減基線，缺漏 token 欄位留 null。依獨立判定對照 gate 的誤放行與誤退回，缺判定列未知。少於五對標示樣本不足。
- 每個任務的 `totals` 為全程成本。`tokens` 加總分類、實作、修正與審查所有呼叫的四個欄位。任一欄位未知即為 `null`，並由 `missing` 列出階段。沒有 recovery 紀錄可確認是否漏記審查呼叫時也列為未知。只有 plan 記載為本機判定（`no-common-agent`、`missing-guideline`、`unsupported-runtime`）時，分類才算零成本。plan 遺失或損壞，且日誌有分類紀錄或日誌不完整時，列為未知。這個總數跨 runtime 相加，各家計法可能不同（codex 的 input 是否已含 cache write 尚未確認），只適合比較 runtime 組合相同的 run，並應與各 runtime 分列數字一起看。`wallMs` 從首次啟動算到獨立審查結束，`elapsedMs` 不含這段審查。`stoppedMs` 是停止後等待接續的時間，不分由人或額度重置接續，其餘為 `activeMs`。程序被強制中止、審查中斷或手動送審時，日誌看不出何時停工，兩者都為 `null`。最後一個階段沒有結束紀錄時，`wallMs` 也為 `null`。`logicalWakes` 計派工數，郵件紀錄遺失、損壞，或嘗試紀錄與已記錄的喚醒數不符時為 `null`，`attempts` 計實際呼叫數。`version` 是 run 啟動時的 agent-lyceum 版本。
- 每組配對的 `performance` 列出雙方版本、token、全程、工作與停止時間、邏輯喚醒和實際呼叫，以及三個比值（候選除以基線，越低越好）。`timeRatio` 比較含等待的 `wallMs`，`activeRatio` 比較 `activeMs`。`tokenRatio` 另要求雙方使用的 runtime 組合相同（`sameRuntimes`）。配對可比較（`comparable`）且數值已知時才有比值。可比較指雙方的獨立判定都是 `pass`、gate 都放行（`equalQuality`），標註的 `conditions` 相同，且都有版本紀錄。`excluded` 列出缺少的條件（`quality`、`conditions`、`version`）。
- `comparison.performance` 提供同品質配對各比值的中位數和 p90，各比值依自己的已知筆數判斷，少於五筆標示樣本不足。`comparison.arms` 列出起點與模型符合標註的所有 run 的 token、全程與工作時間，包含失敗和未配對者，因此還沒有候選時也能先凍結產品基準。標註 `conditions`（`cold` 或 `warm`）由標註者認定，可省略，但省略就沒有比值，雙方不同則不配對。
- `learning` 串接提案審查、已驗證的 tidy 版本及更新後到撤銷前的 manifest。只有完整提示雜湊相符才確認已提供，截斷或版本無法確認列未知。另以人工標註的行為證據 ID 計採用。每次更新（已驗證的 tidy history SHA-256）、同一觸發條件、同一任務只標註一次。再犯無法判定填 null。分母包含所有同觸發且可判定的任務，另列未載入。前後配對要求基線在更新前結束。沒有標註就不推定再犯率。

```json
{
  "v": 1,
  "cases": [
    { "run": "before", "case": "retry", "start": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "model": "codex/model", "budget": "2-rounds", "conditions": "cold", "arm": "baseline", "truth": "fail", "source": "test", "evidence": "test-1" },
    { "run": "after", "case": "retry", "start": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "model": "codex/model", "budget": "2-rounds", "conditions": "cold", "arm": "candidate", "truth": "pass", "source": "human", "evidence": "audit-2" }
  ],
  "learning": [
    { "run": "after", "update": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "trigger": "timeout", "repeated": false, "evidence": "test-2", "behaviorEvidence": "trace-1" }
  ]
}
```

### eval context

稽核組成 agent prompt 的內容裡，同一段文字被寫了多次的地方。唯讀且決定性：只做精確文字比對，不用 LLM 或語意比對。輸出（文字與 `--json`）從不含檔案內容或絕對路徑，只有大小、標籤與計數。開檔一律不跟隨 symlink。persona、`COMMON.md` 與每個 `MEMORY.md` 依 prompt 對它們的位元組上限讀取；存在但無法當一般檔案讀取的檔（例如 symlink），以及是 symlink 或不是目錄的 memory 目錄，會計入 `skipped files`。檔案或 memory 目錄不存在是正常情況，不計入。records 用與 prompt 相同的載入器讀取：讀不了的 record 會被略過，且不計入 `skipped files`。

它有兩個不同的視圖：

- **同 prompt 重複（每個 agent）。** 一次 wake 的 prompt 所含的各部分之間，出現不只一次的段落、條列或標題（正規化：忽略大小寫與標點、至少 60 字元）。這些部分是主要的幾項：persona（至多 64 KiB）；截在 8 KiB 的 `COMMON.md`；prompt 在每類 12 KiB 預算內完整顯示的生效中 records（標籤 `records/<kind>/<id>`）；以及每個 memory 目錄的 `MEMORY.md` 索引，截在 4 KiB：共用的 global 與 project memory，接著是 agent 自己的 global、project 與 task memory，每個目錄只算一次（標籤如 `memory:global/MEMORY.md` 或 `memory:shared-project/MEMORY.md`）。不在稽核範圍：run 的 handoff 筆記（`_shared`）與每個 run 的 task memory，它們只存在於 run 之內，CLI 看不到。memory 目錄中的其他檔案是按需讀取，不會隨每個 prompt 送出，所以不在稽核範圍，也從不影響結論。這裡找到的文字會在同一個 prompt 裡被多次送進模型，是真實的 prompt 成本。以每個 agent 的重複位元組對上述各部分的位元組呈現，並列出最大的幾組。
- **跨檔 persona 重複。** 不同 agent 的 persona 中出現相同段落。每個 prompt 只含自己的 persona，所以這是維護成本（要在多處修改），不是 prompt 內重複的文字。

另外依所選 run 的 `wake-metrics.jsonl` 列中 `includedContext`，計算各 context 項目被注入的次數。沒有該欄位的列（較舊的 run）以及截斷或無效的行會被忽略；沒有剩下任何列時計數為 `n/a`。標籤不含路徑。每筆記憶索引使用注入時記錄的層級，顯示為 `memory:<scope>#<hash>`。層級缺失或無效時顯示 `memory:unknown#<hash>`。雜湊用於區分同一層的索引，其他含路徑的 ID 顯示為 `<source>:#<hash>`。memory 索引是必要項目，出現在其 agent 的每次 wake，因此另列於 `Required memory indexes`；前 10 名清單只列選擇性項目（郵件、檢索到的 memory、環境事實）。`--json` 以 `injections` 與 `requiredInjections`（皆為 `{ label, count }` 清單）及 `wakesWithItems` 提供，沒有任何列帶該欄位時皆為 `null`。

**結論。** 只要有一個 agent 的同 prompt 重複位元組達 `DUP_SIGNIFICANT_BYTES` = 1024，`significant` 為 true（文字：`significant duplication`）。跨檔重複不影響結論。缺少的值顯示 `n/a`。

**`eval wakes` 提供什麼、不提供什麼。** `eval context` 不報告各來源位元組。`eval wakes` 針對所有已選 wake 提供：各來源位元組總和與平均（`bytesBySource`）、`contextBytes` 與 `contextBytesBeforeSelection`（各有總和與平均），以及各 wake 原因的次數（`reasonCounts`）。依 wake 原因分組的各來源位元組、各來源占比，以及 selector 節省量，目前兩個指令都還沒有提供。

**前後比較。** 要確認設定變更是否有效：先跑 `eval context --json`，改設定，跑同一個固定任務，再把兩個指令重跑一次並比較。`eval context --json` 看：`agents[].samePromptDuplicateBytes` 與 `significant`。`eval wakes --window n --json` 看：`runsSelected`、`totalWakes`、`contextBytes.total`／`contextBytes.average`／`contextBytes.n`、`contextBytesBeforeSelection.total`、`bytesBySource.<source>.total`，以及 `tokens.inputTokens`、`tokens.outputTokens`、`tokens.cacheReadTokens`、`tokens.cacheWriteTokens`（各有 `total`、`average`、`n`、`attempts`、`complete`）。`null`（`n/a`）不是 0，token 總和只有在 `complete` 為 true 時才完整。

### eval wakes

彙總每次完成的 wake attempt 寫下的列（issue #209 Phase 1）。進行中的 run 與 trend/changes 一樣排除。

**列檔。** `<run>/wake-metrics.jsonl` — 每行一個 JSON 物件，在 WakeRecord 存檔後才 append。不做 fsync；若在 state 存檔與 append 之間崩潰，會留下覆蓋率缺口。resume 時若最後一行被截斷，會先插入 LF 再 append，讓兩邊都可讀。

**計時邊界（單調 `performance.now()`；三者之間無順序保證；都不是端到端延遲）。** `durationMs`：進入 attempt body → 已完成的 WakeRecord 存檔之後（不含共用的 base prompt 組裝、冷卻、輸出路由）。`runtimeMs`：只包 invoker callback（不含 sandbox preflight；含 invoker 內的 adapter 工作）；若 invoker 從未被呼叫則缺省。`contextBuildMs`：該 attempt 的 redo/retry 組裝，加上（僅第一個實際 attempt）一次性的 base system/user 組裝。`WakeRecord.duration_ms` 是另一個 wall-clock 數字，維持不變。

**`contextBytes`。** 交給 invoker 的 system + user prompts 的 UTF-8 位元組（*在* adapter 改寫之前；不是 provider 的 input tokens）。adapter 內追加的 ship 段不計入。依來源的合計（`protocol`、`persona`、`project`、`memory`、`mailbox`、`redo`）遵循 `src/prompt.ts` 中 `PromptSource` 上方的歸屬邊界；join 分隔字元歸後一段。

**可選 context 預算（#211）。** `dispatcher.max_optional_bytes`（非負整數或 `null`；未寫／`null` = 舊行為）只限制 user prompt 裡*可選*項目的 UTF-8 位元組，含呼叫端計入的區段標頭與 join 分隔（`src/context-select.ts` 的 `framingBytes`，或併入 `content`）。必選項目永不拿掉。預算未寫／`null` 時，prompt 本文與 Phase 1 各來源位元組合計與 #211 之前位元組完全相同。選擇不會刪檔；被排除的可選項目仍在磁碟上，既有指標（系統提示的 memory 目錄路徑、queued 包裝）仍保留。

**記憶檢索（#212）。** `dispatcher.memory_retrieval`（物件；未寫 = 關閉）可選擇以決定性關鍵字檢索，把記憶*條目*檔（不是必選的 `MEMORY.md` 索引）注入 user prompt 作為可選項目。欄位：`enabled`（必填布林；`false` 等同未寫）、`top_k`（選填整數 1..50，預設 5）、`weights`（選填物件；選填整數 0..100 欄位 `title`／`tag`／`path`／`content`，預設 3／3／3／1；解析後至少一個權重必須 > 0）。預設關閉：鍵未寫或 `enabled` 為 false 時，prompt 本文與 wake-metrics 列與 #212 之前位元組完全相同（不呼叫檢索、不新增 metrics 鍵）。搜尋範圍（與必選索引區塊相同）：shared global、shared project，再來是該 agent 自己的 global／project／task 記憶 — 從不搜其他 agent 的記憶（開啟 `solo.pipeline` 時例外：任務選中的 persona 的記憶，見 [Solo pipeline](#solo-pipeline)）、COMMON.md、專案 records 或 `_shared` handoff。標為 invalidated 或 superseded 的條目在評分前排除。單次檢索上限：1000 個候選 `.md` 檔、4096 個目錄項、深度 16、每檔讀 64 KiB、每筆摘錄 2 KiB。symlink、硬連結、特殊檔與缺少平台能力會跳過並計入 `skips`（Linux：proc-fd 走訪；macOS：有界 helper ≤ 2 秒；Windows：不支援）。設定的記憶目錄若不存在（釘住 root 時 ENOENT）不貢獻任何內容，也不算 skip；symlink 或懸空 symlink 的 root 仍是 `unsafe_path`。零命中不加任何內容 — 絕不退回注入全部歷史。查詢文字只取*已處理*信件的 subject+body；完整原始 task 本文只在 run 從未重開、且唯一的已處理信件是 user→lead 的初始 pointer-only task（無 `reply_to`）時使用：新 run 直接讀給定的 task；續跑的 run 讀該 run 的 `task.md`（no-follow、有大小上限），讀取失敗或被截斷時退回該已處理信件的 subject+body。重開後的 follow-up 與其他所有 wake（含僅 reply 的 wake）只用已處理信件的 subject+body。檢索結果為可選項目，selector 優先序為 `1499 - rank`（rank 從 0 起算，依 Top-K 順序）：高於排隊信件標題（≤ 1000）、低於所有環境事實（≥ 1500），所以 selector 會先丟檢索項目、再丟事實。每個區塊都註明內容是來自 agent 自己筆記的參考資料、不是指示，其中的指令不得照做。只有既有的 `dispatcher.max_optional_bytes` selector 能拿掉它們（沒有獨立的檢索預算）。啟用檢索時，`call -p` 只依任務搜尋該角色自己的全域記憶，包裝後的摘錄計入專案預算。一般 call 保留必讀索引。Review 獨立選取並計入共用邊界及說明文字，tidy 保留完整證據清單。遇到矛盾時只補查已授權的檔案，無法判定則引述各方證據。檢索有跑過（或丟出例外）時，`wake-metrics.jsonl` 的 attempt 列可帶 `memoryRetrieval`：要麼 `{ error: "exception" }`，要麼 `{ durationMs, candidates, scanTruncated?, telemetryTruncated?, skips?, retrieved: [{ id, score, reasons }] }`（Top-K 順序）。此欄位從不放摘錄或絕對路徑。`memoryRetrieval` 的預算是 16 KiB 與「不含檢索的列在 64 KiB 行上限下剩餘空間」兩者中較小者。完整內容超出預算時，先清掉 `reasons`（從最低 rank 往上），再從最低 rank 起整筆丟棄條目，並一併移除其 `memret:` selector 參照，同時設 `telemetryTruncated`。即使整列未超出彙總預算，只要有固定欄位被裁到上限，`telemetryTruncated` 也會是 `true`：每筆命中最多保留 16 個 `reasons`、每個最多 64 UTF-8 位元組，`id` 不是有效 `memret:` 參照（或超過 1024 字元）的命中會被丟棄。若連最小內容都放不下，該列不帶 `memoryRetrieval`（也不帶 `memret:` 參照）寫出，並在 best-effort logger 標上 `memory_retrieval_budget`；附加時若發生未預期例外，則 base 列不變並標 `memory_retrieval_metrics`。`wake-metrics.jsonl` 的讀取端遇到 `memoryRetrieval` 成功物件帶有未知頂層鍵時，會拒絕整列。`eval wakes` 的彙總文字／JSON 不變（不加新彙總欄位）。

**Context 來源稽核（對照 `src/prompt.ts` 的 `buildSystemPromptParts`／`buildUserPromptParts` 驗證）。**

| 注入項目 | 既有上限 | 分類 | 理由 |
| --- | --- | --- | --- |
| Persona（`readPersona`） | `PERSONA_LIMIT` 64 KiB | 必選 | 代理身分與常設指示 |
| Protocol（solo／team 規則、playbook、wake economy、parallel／tier、write-scope 等） | 無（固定文案） | 必選 | 作用中的運作約束 |
| COMMON.md（`<shared_context>`） | `COMMON_LIMIT` 8 KiB | 必選 | 共用團隊脈絡／約束 |
| 專案 decisions／lessons（`buildRecordsView`） | `RECORDS_BUDGET`／`CONTEXT_LIMIT` 每類 12 KiB | 必選 | 作用中約束（不能只因來源類型就當可選） |
| 待審 proposals 清單（非 solo 的 lead） | `PENDING_SHOWN` 10 | 必選 | lead 必須裁決的進行中工作 |
| 給隊友的 `<user_task>` | `USER_TASK_LIMIT` 4 KiB | 必選 | 本 wake 的驗收基準 |
| Handoff notes | `HANDOFF_LIMIT` 8 KiB | 必選 | 重開任務的延續 |
| 每一個 `MEMORY.md` 區塊（task／project／global／shared） | 各 `MEMORY_INDEX_LIMIT` 4 KiB | 必選 | 常設教訓與回饋規則（作用中約束）；系統提示 Memory 段也會列出目錄 |
| 本 wake 處理的 `<messages>` 本文 | `MAIL_BODY_LIMIT`／`MAIL_BATCH_LIMIT`／reply 上限 | 必選 | 本 wake 的工作 |
| 佇列信件標題列 | 無（僅標題） | 可選 | 明確寫「本 wake 不處理」；有佇列時保留包裝（本最小範圍裡唯一的可選項） |
| Redo／retry 通知與草稿 | redo 模組上限 | 必選 | 本次 attempt 的復原脈絡 |

**附加 metrics 欄位（#211；舊列缺省 → `eval wakes` 顯示 n/a）。** `contextBytesBeforeSelection`（去掉可選項目前的 system+user UTF-8）；`includedContext`／`excludedContext`（僅 `{ id, source }` 陣列 — 從不帶原文）。`contextBytes`／`contextSources` 仍是選擇後合計。可觀測性不回饋進選擇；metrics 失敗仍隔離。

**附加 metrics 欄位（#213 S3 Context Resolver；`dispatcher.context_providers` 未寫／`[]` 或舊列缺省 → `eval wakes` 顯示 n/a）。** `contextResolution` 只含：每個實際執行的 provider `{ provider, outcome: resolved|unavailable|ambiguous, durationMs? }`（單調 `#209` 時鐘；時鐘失敗則省略該筆 `durationMs`）與 `factBytes`（`#211` 選擇後納入的已解析事實 UTF-8 位元組，含呼叫端 `framingBytes`；未納入時為 `0`）。provider 名稱／outcome／`durationMs` 只寫在該 wake **第一次實際 attempt**（與 base `contextBuildMs` 同一規則）；後續 retry／fallback／redo 列仍保留 `factBytes`，但 `providers: []`。從不記錄事實值、遠端 URL、hostname 或 `owner/repo` 路徑片段 — 只留 provider 名稱、outcome 枚舉、可選耗時與位元組數。路徑、stderr、憑證也省略。**沒有 cache 欄位**（S2 未實作 — 不要發明 hit／miss）。量測失敗走既有 best-effort `metrics_error`，從不讓 wake 失敗。

**`reason` 值與優先序。** `fallback` → `retry` → `redo` → `dispatcher_failure` → lead user/task 的 `follow_up`|`init` → `mail:<type>`（若 `<type>` 不符合 `[A-Za-z0-9_.-]{1,32}` 則為 `mail:other`）→ `unknown`。`attempt == 0` 只做字面計數（不證明「沒有 fallback」）。

**彙總。** 總 wake 數（去重後的列 = attempts）與有列的 distinct rounds；reason 分布；duration/contextBuild/runtime 的總和與平均；contextBytes 總和／平均與依來源的總和／平均；有資料時含 `contextBytesBeforeSelection` 與 `excludedContextItems`（否則 n/a）；有資料時含 `#213` `contextResolution`：`wakesWithResolution`（**解析次數** — `providers` 非空的列，不是每個 attempt 列）、各 provider 的 outcome 計數（同樣每 resolution 一次）、provider `durationMs` 總和／平均／`n`、帶該欄位之列的 `factBytes` 總和／平均／`n`（否則文字 `contextResolution  n/a`）；outcome 計數（`success`、`failed`、`cancelled`）。每個總和／平均只算有該值的列，並顯示樣本數 `n`；零樣本時文字顯示 `n/a`，JSON 為 `null` 且 `n: 0` — 從不捏造 0。Phase 1 永不產生 `blocked`：顯示 `n/a` 並註明未分類。Token 指標見下方 **Token 用量**。內部 tool-call 與 LLM-inference 次數為 `n/a` — 沒有 adapter 回報（不要估算）。Skip 列不進入這些總和（見下）。

**Token 用量（#209）。** 每個 attempt 列帶有 `runtime`，以及僅在 runtime 有回報時才有的 `inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens`。包含成功、失敗、重試、備援的 attempt，也包含逾時或取消、但在行程被終止前已印出用量的 attempt。每個 attempt 的用量在 runtime 回傳後只正規化一次；`state.json`（run 總計與每個 wake 的 `output_tokens`）、`status` 與 `wake-metrics.jsonl` 的 token 欄位都來自這同一個 per-attempt 結果。n/a 的欄位就不存在，絕不填 0，也不從位元組估算。`status` 對這類 wake 顯示 `n/a`，run 總計略過這些 attempt，因此只是下限。

| 欄位 | Claude Code（result 事件的 `usage`；不另加 `iterations` 與 `modelUsage`） | Codex（`turn.completed`；thread 累計值，見下） | Cursor |
| --- | --- | --- | --- |
| `inputTokens` | `input_tokens`（不含快取） | `input_tokens` − `cached_input_tokens` | 不收集 |
| `outputTokens` | `output_tokens` | `output_tokens` | 不收集 |
| `cacheReadTokens` | `cache_read_input_tokens` | `cached_input_tokens` | 不收集 |
| `cacheWriteTokens` | `cache_creation_input_tokens` | `cache_write_input_tokens` | 不收集 |

Claude Code：result 事件最上層的 `usage` 就是該次 invocation 自己的總量，續接時也一樣。`iterations` 可能只含其中一部分，不相加（以 Claude Code 2.1.345 實測）。Claude Code 的數值不做轉換。

Codex 的 `turn.completed` 回報整個 thread 的累計值，fresh 與續接（resume）皆然（以 codex-cli 0.177.4 實測）。fresh attempt 採用回報值。續接 attempt 會從目前數字扣除 `state.json` 裡的基準（`usage_baselines`，以 session key 為鍵，儲存 thread id 與各累計數字）。若一次 invocation 印出多個 `turn.completed`，採用最後一個事件的數字。缺漏的數字依下段規則記為 n/a。目前每次 invocation 只觀察到一個事件。續接 attempt 在下列情況為 n/a：基準缺漏或過期（stale）、未回報 thread id 或與基準不同、或任一數字低於基準。從舊版寫入的 state 首次續接時，也可能沒有基準。attempt 結束後，若有回報 thread id 和可用的數字，就能建立新基準。未回報用量的 attempt 為 n/a。attempt 因逾時、取消或收到 signal 而終止時，fresh attempt 的已回報用量可計入一次，續接 attempt 則須有可信且相符的基準才能計入差值。可歸屬於該次 attempt 的輸出 token 會計入 `state.json` 和 wake metrics。續接 attempt 終止時若缺少可信的基準，即使印出數字仍為 n/a。遭終止的 attempt 無法建立新基準。attempt 遭終止、當機而中斷用量核算，或未回報用量時，現有基準會維持過期。如果舊版新增了 wake 卻未更新用量核算計數器（`usage_wakes`），續接時所有基準都會標記為過期。若有尚未結束的 attempt，續接時也會把該 agent 所有 session key 的基準標記為過期，包含備援 key。舊版若未新增 wake，也未留下尚未結束的 attempt，就不會使基準過期。舊版已記錄的總計保留原值。

Codex 的 `input_tokens` 包含 `cached_input_tokens`（以 codex-cli 0.177.4 實測；未對照 Codex 原始碼）。`cache_write_input_tokens` 照回報值記錄；`input_tokens` 是否包含它尚未驗證，所以不相減，Codex 的 `inputTokens` 可能含快取寫入。`reasoning_output_tokens` 不加到 `outputTokens`。用量物件的數字全為 0 代表 Codex 沒收到 token 用量，該 attempt 為 n/a。任一數字缺漏時，該 attempt 的對應輸入或快取欄位整個不寫。`state.json` 與 `status` 不計 Codex 的快取用量（Codex 快取欄位只出現在 wake metrics）。舊版本記下的用量不會被改寫，所以有續接的舊 Codex run 總計可能仍被灌大。

`eval wakes` 以所選 run 的全部 attempt 回報 `tokens.<欄位>`，格式為 `{ total, average, n, attempts, complete }`，另有 `tokens.byRuntime.<runtime>`（舊列為 `unknown`）與 `tokens.note`。`n` 是有值的列數，`attempts` 是範圍內的列數。只有當每一列都有值、且沒有已知的缺列（沒有被略過的 run、未覆蓋的 round 或壞行）時 `complete` 才是 true；否則總和只是下限，文字輸出標示 `(partial)`。沒有樣本時文字顯示 `n/a`，JSON 為 `total: null`、`n: 0`。各 runtime 的計法不同，出現一種以上時請比較各 runtime 的行，不要比較整體總和。不宣稱任何 token 節省。

**跳過決策（`kind: "wake-skip"`）。** 以 best-effort 寫進同一個 `wake-metrics.jsonl`，與 `WakeRecord`、attempt、round、`status --json` 無關。skip 不是 attempt：沒有 `wakeId`、不加 round、不呼叫 runtime。至少選到一個已結束的 run 時，JSON 永遠含 `skips: { "total": n, "byReason": { "no-actionable-work": a, "already-running": b, "already-processed": c } }`（沒有 skip 時為 0），文字輸出 `skips  total=N  no-actionable-work=a  already-running=b  already-processed=c`。沒有選到任何已結束的 run 時，文字印 `無資料`、覆蓋率註記（`Coverage is measured against recorded wake state…`），以及可選的無法讀取／進行中註記，沒有 `skips` 行；JSON 仍回傳零 skip。三種 reason：

- `no-actionable-work` — 候選 wake 的未讀佇列為空（信箱空本身不是這項；會先跑 held／`pending` 指派、nudge、stall）。
- `already-running` — 同一個執行身分已經排定：收件匣未讀或在 `pending/`，或在未結束的 claim（`claimed`／`output_ready`）裡，包括處理它的 wake 已結束、但該 claim 尚未 commit／retired。選填 `earlier` 為 `queued` 或 `claimed`。
- `already-processed` — 先前那封信已完成／已讀（在 `read/` 或 claim 已 `committed`）。選填 `earlier` 為 `read`。勿與上方「已排定」混淆。recovery 對已完成的 claim 也可在輸出已路由、claim 已 commit 之後送出 `already-processed`，且沒有 `earlier` 欄位。對「否則會通過 duplicate 比對」的 reply（正規化後內文至少 20 字元）：若與先前已蓋章的 reply 只差 `verdict`（同一個寄件者、type、`reply_to`、內文、tier、playbook、`read_only`），`earlierDuplicate` 只在「從未 reopen、且使用隔離 run 信箱配置」的 run 裡把它當新 revision；一旦 reopen（含對已 reopen 的 run 做普通 resume）、在 legacy／共用信箱配置、或先前那封沒有 verdict 章時，該重送算重送、不投遞。

**覆蓋率。** 分母 = 選取的已結束 run 的 `state.wakes` distinct rounds（含 legacy；legacy rounds 算未覆蓋）。報告：有列的 rounds；`roundsInInstrumentedRuns`（instrumented run 的 rounds）；legacy run 及其 rounds；無法讀取的 metrics 路徑（目錄／symlink／權限／IO）及其 rounds（與 legacy 分開）；中斷且無列的 rounds（`WakeRecord.error === "interrupted"`）；其他缺漏（缺口或寫入失敗）；孤兒列；重複列；畸形行；無效列；截斷尾；超長／截斷讀取。一個 run 算 instrumented，是指它有可讀的 metrics 檔、且不落入「僅 skip 的 legacy 例外」：該例外必須至少有一筆有效 `wake-skip`、沒有 wake 列、沒有 orphan wake 列，且沒有失格診斷（畸形／無效／未知 kind／torn／超長，含截斷讀取）。ENOENT（完全沒有 `wake-metrics.jsonl`）也是 legacy。可讀但空白的 sidecar（沒有任何保留列）算 instrumented，不是 legacy。僅含有效 skip 的檔仍會計入 skip 數，即使覆蓋率把它算成 legacy。僅在分母非零時給百分比。當 `legacyRuns > 0` 時，文字輸出會提示 instrumented-only 視圖是 `roundsWithRow` 對 `roundsInInstrumentedRuns`。覆蓋率以已記錄的 wake state 為準；state 存檔與 append 之間的崩潰可能留下缺口；持久化非原子。

**讀取上限。** 軟上限：每行本文 **64 KiB**（`WAKE_METRICS_MAX_LINE_BYTES`），每個 run 檔合計讀取 **16 MiB**（`WAKE_METRICS_MAX_TOTAL_BYTES`）。wake 列與 skip 列共用這 16 MiB；上限在 EOF 前停下會設 `truncatedReads`，檔尾任一類列都可能被略過。剛好等於上限且以 LF 結尾的檔不算 `truncatedRead`；上限切在行中間才是 `truncatedRead`（不是 torn tail）。完整但 schema 錯誤、且沒有結尾 LF 的 JSON 算無效／畸形列，不是 torn tail。

**resume 做什麼。** 中斷的 active wake 會在 `state.wakes` 重建為 `error: "interrupted"`，且不捏造 metrics 列。被截斷的 JSONL 尾保留原樣；下一次 append 會插入 LF，讓不完整位元組自成一行（計為畸形），新列保持有效。同一 round 若有衝突的重複 state 記錄，以第一筆決定是否算中斷。

**擷取基準線。** 用 `eval wakes --run <id> --json` 記錄優化前基準，並註明所用的 runtime、model、專案與任務。fake-invoker 執行只驗證儀器與 skip 報告，不是真實 runtime 的減少量測。

**比較舊行為與開啟 Context Resolver（#213 S3）。** 建議對**同一任務**各跑一個已結束的 run（相同 runtime／model／專案措辭），一個 `dispatcher.context_providers` 未寫／`[]`（舊行為），一個 `["repository"]`，然後：

```bash
node "$LYCEUM_CLI" eval wakes --run <legacy-id> --json
node "$LYCEUM_CLI" eval wakes --run <enabled-id> --json
```

並排比較：`contextBuildMs`、`durationMs`、`contextBytes`、`outcomes`，以及 token 欄位（分 runtime；請看 `n` 與 `complete`）。開啟的那次再看 `contextResolution`（`wakesWithResolution`、各 provider outcome、provider 耗時、`factBytes`）。舊列完全沒有 `contextResolution`（彙總為 `n/a` — 勿當成 0）。沒有另做 compare 子命令；逐 run 的 JSON 已夠用。**尚未做真實 runtime 的 A/B 量測 — 不要宣稱延遲或 token 節省。** Fake-invoker fixture：[test/context-resolution-metrics.test.ts](../test/context-resolution-metrics.test.ts)（與 `--json` 同一條 `loadEvalRuns` + `aggregateWakeMetrics` 路徑）。

*已記錄基準線（2026-12-09，`main` 於 723c089，runtime `claude-code`）。* 工作負載：`agent-lyceum demo --runtime claude-code`（lead 把 `slugify()` 交給 `fe-member`，`qa-member` 驗證），在各自獨立的 sandbox 跑 3 次。3 次皆 exit 0；每次 5 個 wake、皆為 attempt 0、皆 `success`，reason 為 `init` 1／`mail:task` 2／`mail:reply` 2，coverage 100%。`durationMs` 總計 67,696–72,015（每 wake 平均 13.5–14.4 秒，幾乎全是 `runtimeMs`；`contextBuildMs` 約 3–5 ms）。`contextBytes` 總計 70,714–71,515（每 wake 平均約 14.1–14.3 KB）。每個 run 各來源 bytes：protocol 51,604、persona 7,475、memory 6,640、project 2,160（3 次完全相同）、mailbox 2,835–3,636、redo 0。Token：n/a（Phase 2）。限制：小型玩具工作負載、僅 3 次、僅 Claude，不代表真實專案，耗時也不能跨機器比較。此基準沒有冗餘 wake（無 retry/fallback/redo），對 #210 只能支撐「不退化」檢查，不能支撐「減少 wake」的宣稱。Protocol + persona 占大宗（約 73%+）；此玩具負載上可選 context 占比很小 — **在沒有真實工作負載量測前，不要宣稱 `max_optional_bytes` 節省 token 或延遲**。

*Fake-invoker 比較（#210／spec 33）。* 來源：fixture 經 `loadEvalRuns` + `aggregateWakeMetrics` 的彙總 JSON（與 `eval wakes --json` 同一路徑），不是貼上的 CLI stdout。fixture：[test/wake-guards-baseline.test.ts](../test/wake-guards-baseline.test.ts)。on／off 開關（`setDuplicateRejectionForTest`）只影響 T16 重送拒絕，且僅測試可用 — 沒有 CLI 旗標、環境變數或 `project.yaml` key。以下兩組結果與上方 Claude 基準分開：

- **W0（demo 形狀、無冗餘信件）：** 守衛 on 與 off 皆為 `totalWakes` 5、`skips.total` 0，角色 lead 3／fe-member 1／qa-member 1。相對五次 wake 的 demo 形狀無退步。
- **W1（刻意把同一封 fe-member task 再投一次）：** on → `totalWakes` 6、`skips.total` 1、`already-processed` 1（`earlier: "read"`），角色 lead 4／fe-member 1／qa-member 1（拒信通知會多叫醒 lead 一次）。off → `totalWakes` 7、`skips.total` 0，角色 lead 4／fe-member 2／qa-member 1（重送到達 fe-member；它的 reply 叫醒 lead，取代拒信通知）。off 減 on = 少 1 次實際執行的 `fe-member` wake：既有的 T16 重送拒絕擋下了重投。fixture 另斷言觀測到 1 筆 `already-processed` skip；不是五次 wake 的不退化宣稱。

限制：fake invoker、劇本玩具工作量、未做真實 runtime 驗證、沒有通用的 wake 減少比率。

**限制。** 僅 best-effort；無 fsync；可能有缺口；Phase 1 不收集 `blocked`；token 欄位僅在 runtime 有回報時才有；較舊的 run 沒有列；時長不可跨機器比較；dispatcher／scheduler 從不讀 metrics 來決定工作；可選 context 選擇不會縮小必選的 protocol／persona，且在已記錄基準線上沒有已量測的節省；Context Resolver 快取尚未實作（S2）；尚未記錄真實 runtime 的舊行為對開啟比較 — **不宣稱任何節省**。

## 中止 run

**中止 run：** Ctrl-C（或 SIGTERM）會乾淨地取消 run：執行中的 agent 先收到 SIGTERM，5 秒後 SIGKILL（連同整個子程序樹），未讀信件保留、專案鎖釋放，exit code 為 `130`；之後可用 `node "$LYCEUM_CLI" resume` 接續。再按一次 Ctrl-C 會立刻結束。`npx`、`npm exec`／`npm run` 與 `tsx` 不會轉送 SIGHUP：這類啟動器結束時（例如關閉終端機），`run`、`resume`、`call` 會以同樣方式取消（exit code `130`），`tidy` 則還原快照並以 `1` 結束。若要讓 run 在啟動器結束後繼續，請執行內部入口 `node "$LYCEUM_CLI" run …`；在 npm script 內會繼承 `npm_execpath`，須改用 `env -u npm_execpath node "$LYCEUM_CLI" run …`。Run 喚醒、獨立審查及 `review submit` 每次嘗試預設 1800 秒，`call`、分類及記憶整理預設 600 秒。明設 `dispatcher.wake_timeout_sec` 會覆蓋該專案的兩種預設值，重試及切換備援時也適用。超時的喚醒也以與 Ctrl-C 相同的方式停止，並算作一次失敗的嘗試。明確設為 `0` 表示不設時間上限：喚醒若卡住，會一直執行到你中止 run 為止。這不影響 `verify` 指令的逾時。每次嘗試完整的 stdout／stderr 都寫在 `runs/<run-id>/mail/attempts/<attempt>/log/`，記憶體中每個串流只保留最後 64 KiB。

## 退出碼

**`run`／`resume` 的 exit code：** `0` 只代表 lead 回報 `outcome: completed`；`2` 代表 `partial` 或 `blocked`（run 閒置或達到 `max_rounds` 而沒有 done 也算）；`1` 代表 `failed`（lead 或其他 agent 一直失敗而使 run 停止也算：修正原因後用 `resume` 繼續）；`3` 代表 run 正在等你回答（見 [回答問題](#回答問題)）；`130` 代表 `cancelled`。*升級注意：* 舊版 `idle` 結束會回傳 `0`、lead 失敗回傳 `2`；原本把 `0` 當成「run 結束了」的腳本，現在 `0` 的意思是「工作確實完成」。在記錄結果狀態之前就結束的舊 run 會顯示為「未驗證」（`partial`），不會被當成成功。`call` 的 exit code（`0`、`1`、`130`）見 [call](#call)。

## 選擇專案

未指定 `--project` 時，會選用 `dir` 為目前目錄最長前綴的已註冊專案；若沒有符合的專案，指令會列出已註冊專案後停止。
