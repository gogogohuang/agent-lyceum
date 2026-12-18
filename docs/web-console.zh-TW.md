# 網頁操作台

在 `status --web` 頁面執行 agent-lyceum 的所有指令。僅限本機使用；見[安全](#安全)。

## 各指令在哪裡

| CLI | 頁面上的位置 |
| --- | --- |
| `run` | **Team** → **新增 Team 任務**，只有一位成員的專案請使用 Solo |
| `run --agent <name>` | **Solo** → **新增 Solo 任務**，選擇一位專案成員。頁面顯示執行者、喚醒紀錄與獨立審查結果 |
| `resume`（追問、續跑） | 專案頁，在沒有執行中的任務上按**續跑／追問** |
| `resume --answer` | 專案頁，在等待回答的任務上按**回答問題** |
| `clear` | 專案頁，**刪除這次任務** |
| `tidy` | 專案頁，**整理記憶** |
| `doctor` | 專案頁，**檢查設定** |
| `project`、`project add`、`project remove` | **工具**（`#!tools`） |
| `call`、`demo`、`init` | **工具**（`#!tools`） |
| `clear --lock --force` | **工具**（`#!tools`） |
| `status` | 頁面本身；任務的報告：**查看報告**（見[查看報告](#查看報告)） |

在某個任務上按**整理記憶**並確定後，那個任務會標成「已 tidy」。「已 tidy」也出現在新任務勾了「標記為 tidy」的 run，以及名稱含 `tidy` 的 run。選中徽章為「已 tidy」的任務時，這一頁的操作按鈕與**總結進度**都不能按，**刪除這次任務**除外。任務輸出裡，真正的 `tidy`（不是預覽、也不是還原）同樣顯示「已 tidy」。

可能跑很久的指令（`run`、`resume`、`call`、`tidy`、`demo`）以背景工作啟動，關掉頁面或停掉 `status --web` 後仍會繼續。每個工作有自己的資料夾 `<home>/web-jobs/<id>/`，裡面有 `out.log`，結束後還有 `exit.json`。輸出在**任務輸出**（`#!jobs`）。`tidy --dry-run`、`tidy --undo` 與 `demo --setup-only` 很快結束，輸出直接回傳。

## 查看報告

專案頁的**查看報告**會打開所選任務的報告。先出現列表，點一份就以排版後的文字閱讀，按**← 回到列表**可以回去。列表包含 `result.md`、每一份 `done-N.md`，以及這次任務中 agent 寄出的每封 `reply`、`done`、`failure` 信件（agent 沒有自己的報告檔）。`task` 信不算報告。

- `GET /api/reports?project=&run=` 回傳列表；`GET /api/report?project=&run=&id=` 以 markdown 回傳一份報告。兩者都是唯讀。
- `id` 只能是 `result`、`done-<n>` 或 `mail-<8 個十六進位字元>`。其他值（檔名、`../state`）一律回 HTTP 404，所以讀不到任務裡的其他檔案。
- 報告文字由 agent 寫成。頁面用 `marked` 把 markdown 轉成 HTML，再用 `DOMPurify` 清理；報告裡的 HTML 標籤只會顯示成文字或被丟掉，不會執行。

## 決策

**決策**（`#!decisions`）列出每個已註冊專案的決策，一個專案一個分頁，每筆以 ADR 呈現（狀態、日期、來源 run、取代／被取代，然後是內文）。資料不是從 run 目錄讀的，所以 `clear` 不會移除它們。已被取代的條目預設隱藏，勾選後才顯示。

- `GET /api/decisions` 回傳每個專案的清單；`GET /api/decision?project=&id=` 以 markdown 回傳一筆。兩者都是唯讀；`id` 必須是紀錄 id（`[a-z0-9-]`），所以讀不到其他檔案。
- 兩個來源：lead 寫的專案紀錄，以及 `shared/common/decision-log/`：`clear`（CLI 或**刪除這次任務**按鈕）在刪除 run 之前，會把 `## Decisions` 裡的每一則決策各留成一個檔（`run-<id>.md`、`run-<id>-2.md`、…）。有結構的決策只有區塊有這段文字時才寫 `## Context`、`## Decision`、`## Alternatives`、`## Consequences`；非空的 `## Not done` 只出現在第一個檔的 `## Follow-ups`。沒有 `###` 標題的自由文字仍是單一檔。寫出的每個檔最後一行都是 `<!-- adr-end run=<完整 run id> n=<k>/<total> -->`。只有這個標記是這個 run、這個 `n` 的最後一個非空行，而且 frontmatter 的 `run:` 也是這個 run，才算已經存過。不是最後一個非空行的 footer 算不完整。刪除有決策的 run 之前，`clear` 也會把 `result.md` 逐位元組複製到 `decision-log/reports/<完整 run id>.result.md`。這份複本不會被提升，`tidy --undo` 不會刪它，不會出現在 prompt，這個頁面也不列出它。既有的 ADR 路徑有問題時，輸出會有一行警告並帶上該路徑；`clear` 仍會刪除這個 run。`clear` 一律把自己的檔寫進 `decision-log/`，不會因為 `records/decisions/` 已經有同一筆就略過。報告複本的位元組不一致時，`clear` 會擲出，什麼都不刪。沒有雜湊後綴。頁面讀的是 `run-<id>` 或 `run-<id>-2` 底下的那一筆，不是 `reports/` 裡的檔。從設定 home 往下經過專案目錄、`tidy-promoted/`、`decision-log/`、`decision-log/reports/`、`records/decisions/` 或 `records/.archive` 的任何一層是 symlink，什麼都不寫。被殺掉的 tidy 從它的 pending 清單收回：清單列出確切的最終路徑與暫存路徑，以及原始位元組的 sha256，最終路徑只有原始位元組的 sha256 仍相符才刪，暫存路徑只依那個確切檔名刪。這份 log 不是一種紀錄類型，所以不會出現在 prompt 裡，也不計入 12 KB 的紀錄預算。

## Eval

`GET /api/eval?project=<name>[&window=<n>][&playbook=<type>]` 回傳與 `agent-lyceum eval trend`、`eval changes` 相同的數字，直接在行程內讀專案的 `runs/`（沒有指令 id、沒有 `POST`、不需要 token）。`window` 是不超過 200 的正整數（預設 10）；`playbook` 只接受 `[A-Za-z0-9_-]`，最長 64 字元。格式不對回 HTTP 400，未註冊的專案回 404；回應帶 `Cache-Control: no-store`。

- 報告包含 `caveat`（相關，非因果的說明，與 CLI 共用同一個常數）、`minSample`（5）、`runCount`、`skipped`、`snapshotMissing`、`inFlight`、`playbooks`、`windows`、`changes` 與 `snapshotState`（`none`、`insufficient` 或 `ok`；不是 `ok` 就無法判斷設定變動）。
- 每個視窗是 `{kind:"empty"}`（沒有 run）、`{kind:"insufficient", from, to, n}`（少於 5 個 run，沒有比率）或 `{kind:"ok", from, to, n, cleanRate, medianRounds, medianTokens}`。數字只存在於 `ok`，頁面不可能替樣本不足的視窗顯示百分比。判斷由伺服器做，用戶端只負責呈現。
- 沒有 `ended_at` 且仍存活的 run（判斷方式同 `status`：run lock，否則記錄的 pid）是進行中：不計入任何視窗、分界或數量，只以 `inFlight` 回報。沒有 `ended_at` 但行程已不在的 run 是被殺或當掉的 run：照舊以未乾淨完成留在視窗內。無法判斷存活時視為不存活（CLI 會印 `N 個進行中，未計入`）。`eval --json` 保留原有的 key，另外多了 `runCount`、`inFlight`、`minSample` 與 `caveat`。
- 和 `/api/decisions` 一樣，能連到伺服器的人都讀得到這份報告；`--host` 不是 loopback 時，這包含 run id 與 playbook 名稱。

## 確認

確認等級由伺服器強制執行，頁面只是先問一次。等級可能隨請求內容而變，以 `web/src/commands.ts` 為準。

- 一般：直接執行。包括 `run`、`resume`、`call`、`doctor`、`init`、`project add`、`demo`，以及 `clear` 與 `tidy` 的預覽（dry-run）。
- 確認：`clear`、`tidy`、`project remove`（`clear --dry-run` 與 `tidy --dry-run` 除外）。有預覽的指令，頁面會先顯示預覽再詢問。請求沒帶 `confirm: true` 時，伺服器回 HTTP 428。
- 輸入確認：`project remove --purge` 與 `clear --lock --force`。你要輸入專案名稱或任務 id；`confirmText` 與它不完全相同時，伺服器回 HTTP 428。

## 安全

- **限制：**整個 `/api/*`（讀取與寫入）都只限本機。`--host` 不是 loopback 位址時，`/api/*` 的每種 method 都回 HTTP 403，無法執行任何指令。沒有旗標可以開啟；不支援把操作台暴露到網路上。在此之前，非 loopback 的 `--host` 會關掉寫入路由的檢查。
- `POST /api/*` 需要有效的 `Host`、同源的 `Origin`（一定要有）與放在 `X-Lyceum-Token` 的每次啟動專屬 token。token 在每次伺服器啟動時隨機產生，並注入 `index.html` 的 `<meta name="lyceum-token">`。重複出現的 `Origin` 或 token 標頭會被拒絕。`POST /quota` 維持原規則（`Origin` 可有可無）。
- 每個指令都以 `process.execPath` 加參數陣列啟動，不經過 shell。任務這類自由文字放在 `--` 之後，不會被當成選項。
- 500 回應只有通用訊息；細節印在伺服器的 console。

## 限制

- 請求本文最大 256 KB；短指令超過 120 秒會被停止，並回傳到那時為止的輸出。
- 頁面開著時若伺服器重新啟動，下一個動作會被拒絕，頁面會請你重新整理（token 已更換）。
- 工作的結束碼存在 `exit.json`。工作的程序已消失、卻沒寫下它時，頁面顯示「已結束（結束碼不明）」。
