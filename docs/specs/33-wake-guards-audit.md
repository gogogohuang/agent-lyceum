# 33. Wake 守衛審計與設計（#210 minimum scope）

狀態：設計（未實作）。基準：HEAD 3c3d632（`git diff --quiet 3c3d632 HEAD -- src` 為真，行號在兩者相同）。
依賴：#209（`wake-metrics.jsonl`、`eval wakes`、保留的 `kind` 欄位）已在 main。

## 0. 結論先講

- 排程是**信件驅動**：只有收件匣有未讀 `.md` 的 agent 才會被叫醒（`run-session.ts:826-834`、`mailbox.ts:227-235`），沒有獨立的「排程事件」來源。
- 三種原因**都已有守衛**，本案不新增跳過邏輯，只做「補測試＋可觀測性」：把既有的三個「決定不叫醒」點寫成 `kind: "wake-skip"` 列，並讓 `eval wakes` 報告。
- demo baseline **無冗餘**：5 次 wake 各處理一封不同的信，沒有重送、retry 或 redo。目標是「無冗餘、無退步」（demo 仍 5 wakes/run），不宣稱減少 N%。

## 1. 觸發點清單

「invoke」最後一律經 `wake()`（`run-session.ts:850`）→ `runWithFallback`（`:947`）→ `invokeWithSandboxChecks`（`:1047`）。主迴圈是 `run()`（`:1810`）：`assignHeld`（`:1825`）→ `pendingAgents`（`:1827`）→ nudge／stall → `idle`（`:1851`）→ `pickBatch`／`capBatch`（`:1858`，`wake-cap.ts:4-10`）→ `Promise.all(wake)`（`:1897`）→ `settle`（`:1328`）。所以下表列的是「讓收件匣多出一封未讀信」或「直接 invoke」的地方。

| # | file:line | 觸發 | 決定依據（既有 ID／狀態） | 分類 |
|---|---|---|---|---|
| T1 | `run-session.ts:472` | 新 run，把使用者任務交給 lead | 第一封 `user`→lead `task`；`state` 是新的 | 必留（lead 初始化） |
| T2 | `run-session.ts:453` | `resume` 帶 follow-up（reopen） | `followups/<n>.md`、`state.reopened` | 必留（使用者明確要求） |
| T3 | `run-session.ts:826-856` | 任何 agent 的收件匣有未讀信 | `unreadFiles`；`pickMessages`（`prompt.ts:680`）；`claimMessages`（`message-store.ts:225`） | 必留（task／reply／必要 review） |
| T4 | `run-session.ts:947-1011` | 同一次 wake 內 retry 或 fallback | `cfg.retry`、候選鏈、`ctx.attempt`；每個 attempt `++state.rounds`（`:1005`） | 必留（既有 retry policy） |
| T5 | `run-session.ts:1774-1803`、`message-store.ts:374-401` | resume 時 `claimed` 的 claim 改成 `abandoned`，信留在未讀 → redo | claim `status`、attempt 記錄、`redoContext`（`:1196`） | 必留（既有 recovery） |
| T6 | `run-session.ts:1792-1806` | resume 時 claim 是 `output_ready`：只 route 並 commit，**不再叫醒** | claim `status: output_ready` | 既有守衛（`already-processed`），補可觀測性 |
| T7 | `run-session.ts:1828-1839` | lead 最後被叫醒、沒寄信也沒寄 `done` → nudge 一次 | `nudged` 旗標、`deliverOnce` key `nudge:${rounds}` | 必留（完成保護） |
| T8 | `run-session.ts:800-823` | 有信卡在 held、沒有東西在跑 → 通知 lead | `deliverOnce` key `heldStallKey(ids)` | 必留 |
| T9 | `run-session.ts:703-720` | 有 instance 的角色：信先放在 `pending/`，有空 slot 才指派 | route journal 的 `held`／`assigned`（spec 23） | 既有守衛（`already-running`，slot 忙就等）；保留原樣 |
| T10 | `run-session.ts:1334` | 受保護檔案被還原 → 寄 failure 給 lead | `guard.check(batch)` | 必留（安全通知） |
| T11 | `run-session.ts:627` | read-only wake 改了檔案，被還原 → 通知 lead | claim 的 `read_only`／`head` | 必留 |
| T12 | `run-session.ts:1283`、`:1310` | 成員變更整合失敗、成員被拒 → 通知 lead | `deliverOnce` key `integration:<key>`、`refused:<run>:<agent>` | 必留 |
| T13 | `run-session.ts:1379`、`:1398` | `done` 不符合完成契約或 cross-runtime 閘門 → 退回 lead | `deliverOnce` key `done-reject:<source>`；上限 `MAX_DONE_REJECTIONS` | 必留（必要 review） |
| T14 | `run-session.ts:1568` | `done` 沒通過 verify → 退回 lead | `verify_rejected` 依 source 只算一次；spec 28 遇重複失敗就停 | 必留 |
| T15 | `run-session.ts:1589`、`:1619`、`:1627` | 回答 `ask`（resume 時 `:1773`）、退回格式錯的 `ask` | `deliverOnce` key `ask-answer:<ids>:<asker>`、`ask-reject:<source>` | 必留（main 上與 approval 最接近的機制） |
| T16 | `mailbox.ts:343`、`:536-569` | 路由成員 outbox；**內容相同的重送被拒，不投遞** | `earlierDuplicate`（`:308-333`：from、to、type、reply_to、正規化內文、tier、playbook、read_only） | 既有守衛（`already-processed`／`already-running`），補可觀測性 |
| T17 | `mailbox.ts:359`、`:561`；`duplicate-notices.ts:23-33` | 拒信通知（會叫醒寄件者） | `reject:<source>`、`dup:<source>`；同一個重送最多通知 2 次 | 必留（防無限迴圈的上限已存在） |
| T18 | `dispatcher.ts:16-18`；`project-lock.ts:373-377` | 一個行程只有一個 `RunSession`；同一個 run 有活著的持有者時，`resume` 會被拒 | per-run lock 檔、`lockHolderAlive` | 既有守衛（`already-running`）；被拒的是 CLI 指令，不是 wake |
| — | `call.ts:215` | `call -p`：使用者明確下的單次呼叫 | 不在 wake 迴圈內 | 範圍外 |

## 2. 既有守衛（每種原因）

**`no-actionable-work`：已有守衛。**
- `pendingAgents` 只列出收件匣有未讀信的 agent（`run-session.ts:826-834`）。
- `wake()` 在佇列為空時直接 `return { ok: true }`，不建 claim、不建 attempt、不 invoke（`run-session.ts:853`）。這是唯一靜默的跳過點。
- 「信箱空 ≠ 沒事做」也已經處理了：宣告 `idle`（`:1851`）之前，依序跑 `assignHeld`（`pending/`，`:1825`）、nudge（`:1828`）和 `stallHeld`（`:1842`）。
- redo 的信仍是未讀，會被 T3 撿到。答覆在 `recover()` 投遞（`:1773`）。verify 和 done 退回都是寄給 lead 的信。

**`already-running`：已有守衛。**
- 跨行程：per-run lock（`project-lock.ts:373-377`）。
- 同一個行程內：一個 batch 對每個 agent 名稱最多一個 wake（`pendingAgents` 以 agent 為單位，`capBatch` 只做切片）。
- `wake()` 從 `listUnread`（`:852`）到 `claimMessages`（`:856`）之間沒有 `await`，`Promise.all` 裡的 wake 不會交錯。
- 角色忙碌時，新信在 `pending/` 等（T9）。
- 唯一會在執行時觸發、可觀測的情況是 T16：被重送的那封信還沒讀（在收件匣或 `pending/`）。

**`already-processed`：已有守衛。**
- claim 狀態機：`commitClaim` 先標 `committed` 再移到 `read/`（`message-store.ts:259-267`）。`recoverRunMail` 在迴圈開始前就把 `committed` 收尾（`:391-394`），`output_ready` 則只 route 不重叫（T6）。
- `deliverOnce` 遇到已讀的信不會再寫一次（`mailbox.ts:170-176`）。
- T16 的重送檢查會掃 `read/`。
- spec 28 對重複的 verify 失敗會停下。

結論：三種原因都是「已有守衛 → 補測試＋可觀測性」，**不新增任何跳過條件**。

## 3. Baseline 判定：無冗餘

- 證據 1：`docs/commands.md:325` 記錄 3 次 demo run，每次 5 wakes，全部 attempt 0、`success`，reason 分佈為 `init` 1／`mail:task` 2／`mail:reply` 2，沒有 retry、fallback、redo。
- 證據 2：`src/demo.ts:11-15` 的計畫是 lead(init) → `fe-member`(task) → lead(reply) → `qa-member`(task) → lead(reply 後寄 `done`)。每個 wake 都消耗一封不同的信（`task` 不能合批，`prompt.ts:97`），也沒有內容相同的重送。所以 T6、T16 和 `:853` 都不會觸發。
- 判定：**無冗餘、無退步**。實作後 demo 應仍是 5 wakes/run、0 skip。本 wake 沒有另跑 fake-invoker probe；slice C 的測試會把這點變成斷言。

## 4. 設計

### Shape

在 `<run>/wake-metrics.jsonl` 追加一列（與 `kind: "wake"` 共用同一個檔案）。型別放在新模組 `src/wake-skip.ts`：

```ts
export type WakeSkipReason = "no-actionable-work" | "already-running" | "already-processed";
export interface WakeSkipRow {
  kind: "wake-skip";
  v: 1;                    // skip 列自己的格式版本
  runId: string;
  skipId: string;          // 由既有 ID 組成的確定性 key，讀取端用來去重（見下表）
  at: string;              // ISO 時間
  agentId: string;         // 沒被叫醒的 agent（重送時是收件人）
  reason: WakeSkipReason;
  messageIds: string[];    // 被去重的信 id（佇列為空時是 []）
  afterRound: number;      // 決定當下的 state.rounds（唯讀，不加一）
  from?: string;           // 只有 T16：寄件者
  source?: string;         // 只有 T16：sourceIdOf(sender, file)
}
```

| 位置 | reason | skipId | messageIds |
|---|---|---|---|
| `wake()` 佇列為空（`:853`） | `no-actionable-work` | `empty:<agent>:<afterRound>` | `[]` |
| `recover()` 處理 `output_ready` claim（`:1806` 之後） | `already-processed` | `ready:<claimId>` | `claim.message_ids` |
| T16 重送，先前那封在 `read/` | `already-processed` | `dup:<source>:<to>` | `[earlier.meta.id]` |
| T16 重送，先前那封還沒讀（收件匣或 `pending/`） | `already-running` | `dup:<source>:<to>` | `[earlier.meta.id]` |

- **不是 attempt**：沒有 `wakeId`，不動 `state.rounds`，不寫 `WakeRecord`／`state.wakes`／`last_wake`／`state.active`，也不寫 `log("wake")`。`WakeRecord` 型別和 `status --json` 都**不變**；沒有 skip 時，`state.json` 與 `status --json` 和現在位元相同（skip 根本不碰 state）。
- **讀取端**（`src/wake-metrics-read.ts`）：
  - `parseWakeMetricRow` 遇到 `kind === "wake-skip"` 且 `v === 1` 時改交給 `parseWakeSkipRow`。欄位不合法就算 `invalidRows`。其他 kind 和 `v !== 1` 照舊算 `unknownKind`（`:150`、`:298`）。
  - `WakeMetricsReadResult` 新增 `skips: WakeSkipRow[]`（同一個 skipId 只留第一筆），diagnostics 新增 `duplicateSkipIds`。skip 列不做 orphan 檢查，也不進 coverage（coverage 只看 `kind: "wake"`）。
- **舊 binary 讀到新資料**（0.62.0）：skip 列算進 `unknownKind`，所有 wake 統計不變（`wake-metrics-read.ts:150`、`:298`），不會報錯。
- **新 binary 讀舊資料**：沒有 skip 列 → `skips.total = 0`。

### 守衛位置（只用既有 ID／狀態，不建第二份執行狀態）

1. `wake()` 在 `:853` return 之前呼叫 `emitWakeSkipBestEffort`。identity 用 agent 名稱和 `state.rounds`。
2. `recover()`：對 `rec.ready` 裡的每個 claim，在 `commitClaim`（`:1806`）**之後**送出 `ready:<claimId>`。
3. T16：`routeOutboxes` 的 `RouteResult` 新增 `duplicates: { from; to; source; duplicateOf; earlierRead: boolean }[]`，在 `:556`／`:569` 兩個分支填入。`earlierDuplicate` 原本就知道是在哪個目錄找到的，只需回傳 `read/` 與否。這只是**回報**，投遞、搬檔、拒信、通知、journal 全部不變。`settle()` 在 `routeOutboxes` 回傳後（`:1364` 之後）逐筆送出。

**attempt vs task revision**：
- retry／fallback 是同一個 claim 的下一個 attempt（`message-store.ts:317-341`）。redo 是 abandoned claim 的信仍未讀。這三個跳過點都不讀 attempt，所以 retry 和 redo 不可能被跳過。
- 同一個 thread 上的新信只要內文、type、reply_to、tier、playbook 或 read_only 有任何一項不同，就是新的 revision：`earlierDuplicate` 不會把它當重送，會照常投遞並叫醒。

**Check-and-claim**：沿用既有同步機制，不新增鎖。
- per-run lock（`project-lock.ts:373`）保證只有一個 dispatcher 行程。
- `wake()` 的 `listUnread`→`claimMessages` 是無 `await` 的同步區段。
- claim 以 `atomicWrite` 寫入（`message-store.ts:192-194`），信以 `rename` 移到 `read/`（`:250-257`）。
- instance 由 journal 化的 assigner 指派（spec 23）。
- skip 只做 `appendJsonLine`，**不建 claim，不移動、不 ack、不改任何信**。

**Best-effort 與崩潰順序**（lesson `sidecar-observability-isolate-sink-and-crash-order`）：
- `emitWakeSkipBestEffort` 照抄 `emitWakeMetricBestEffort`（`wake-metrics.ts:256-282`）：build＋append 包在 try 裡，`log("metrics_error")` 包在**另一個** try 裡，整個函式絕不 throw。
- 崩潰 hook 用專用的 `setWakeSkipFaultHook`，不加進共用的 `fault()` 流（lesson `fault-seams-gate-to-feature`）。
- 逐一走過 kill 的時機：
  - `:853`：沒有 state 寫入，只有 append 一個寫入點；崩潰最多留下缺口。
  - T6：append 排在 `commitClaim` 之後。在 commit 之前死 → resume 時 claim 仍是 ready → 再 append 一次 → 讀取端用 skipId 去重。在 commit 之後、append 之前死 → 缺口。
  - T16：outbox 檔在 `routeOutboxes` 裡就被 rename 到 `rejected/` 或 `sent/`（`mailbox.ts:366-368`、`:604-605`）；append 在那之後。rename 之前死 → replay 時重新偵測，append 一次。rename 之後、append 之前死 → 缺口。
- 政策：允許缺口，不允許重複計數（由 skipId 去重保證）；結果不影響 run outcome。

### `eval wakes`（`src/eval-wakes.ts`）

- `WakeEvalReport` 新增 `skips: { total: number; byReason: Record<WakeSkipReason, number> }`，永遠輸出（無 skip 時三個都是 0）。
- 文字輸出多一行 `skips  total=N  no-actionable-work=a  already-running=b  already-processed=c`。
- `totalWakes`、`reasonCounts`、`durationMs`、`contextBytes`、`outcomes` 和 coverage 仍只用 `kind: "wake"` 列計算，`applyRow` 不變。
- 現行報表只有 total／average，沒有 P50／P95（`eval-wakes.ts:67-96`），本案不新增百分位數。
- 唯一的 JSON 消費者是 `cli.ts:1214`（`git grep` 在 `web/`、`plugins/` 沒找到）。新增欄位是加法變更。

### 開關（只給 on/off 比較用）

- 只有 T16 的重送拒絕「關掉後的行為有定義」（信照常投遞）。`:853` 關掉後會用空佇列去 invoke；T6 關掉會重做已完成的 wake，破壞 exactly-once。這兩個不提供開關。
- `src/wake-skip.ts` 匯出 `setDuplicateRejectionForTest(enabled: boolean)`。`routeOutboxes` 在 `enabled === false` 時略過 `earlierDuplicate`。
- 這只是模組層級的測試 seam（與 `setFaultHook`、`setWakeMetricsClock` 同一種慣例），不是環境變數或 `project.yaml` key，所以使用者無法在正式環境關掉防迴圈保護。

### fake-invoker 比較工作量（驗收 7）

- **W0（demo 形狀）**：scripted fake 照 demo 計畫回信。斷言 on 和 off 都是 5 wakes、0 skip。
- **W1（含冗餘）**：同 W0，但 lead 在收到 `fe-member` 的 reply 後，把**同一封** task 再寄一次給 `fe-member`，然後照常往下走。
  - on：重送被拒，產生 1 列 `already-processed`。拒信通知會多叫醒 lead 一次。
  - off：`fe-member` 多 1 次 wake，加上它的 reply 又叫醒 lead 一次。
  - 預期 off 比 on 多 1 個 wake。實際數字以測試輸出為準，scripted fake 依呼叫次數回信，保證會結束。
- 報告：兩種模式各取 `aggregateWakeMetrics` 的 JSON（與 `eval wakes --json` 同一條路徑，`cli.ts:1214`），測試印出 `totalWakes` 和 `skips`。docs-writer 把結果和限制（fake invoker、不是真實 runtime、玩具工作量）寫進 `docs/commands.md` 和 `docs/commands.zh-TW.md`。

## 5. Slice 計畫（node-engineer → cli-reviewer）

**A. Skip 列型別、讀取端、`eval wakes` 報告**（不碰 mailbox）
- 可改：`src/wake-skip.ts`（新增：型別、`parseWakeSkipRow`、`buildWakeSkipRow`）、`src/wake-metrics-read.ts`、`src/eval-wakes.ts`、`test/wake-skip.test.ts`（新增）、`test/wake-metrics-read.test.ts`、`test/eval-wakes.test.ts`。
- 不可改：`src/run-session.ts`、`src/mailbox.ts`、`src/message-store.ts`、`src/status.ts`、`src/run-store.ts`。
- Red→green：fixture 檔含 2 列 wake、1 列 `wake-skip`、1 列重複 skipId 的 `wake-skip`、1 列 `kind:"future"`。改之前：`unknownKind === 3`，報表沒有 `skips`。改之後：`skips.total === 1`、`byReason["already-processed"] === 1`、`duplicateSkipIds === 1`、`unknownKind === 1`，`totalWakes === 2` 不變；`v: 2` 的 skip 列算 `unknownKind`。
- 驗證：`npm run typecheck && npx vitest run test/wake-skip.test.ts test/wake-metrics-read.test.ts test/eval-wakes.test.ts`

**B. 三個 emit 點＋必要 wake 的回歸測試**（**會碰 `mailbox.ts` 的路由回報；claim 和持久化邏輯不動；reviewer 要看 mailbox 的 diff**）
- 可改：`src/wake-skip.ts`（`emitWakeSkipBestEffort`、`setWakeSkipFaultHook`）、`src/run-session.ts`（只動 `:853`、`recover()` 的 ready 迴圈、`settle()` 的 route 之後）、`src/mailbox.ts`（`RouteResult.duplicates`，以及 `earlierDuplicate` 回傳是否在 `read/`）、`test/wake-guards.test.ts`（新增）。
- 不可改：`message-store.ts`、`run-store.ts`、`status.ts`、`project-lock.ts`、`wake-metrics.ts` 的 wake 列格式。
- 測試（`test/wake-guards.test.ts`，fake invoker，暫存 `AGENT_LYCEUM_HOME`）：
  - 重送 → 收件人不多 wake，產生 1 列 skip，reason 依先前那封信的位置判定。
  - 同 thread、內文不同的新信 → 照常 wake，不產生 skip。
  - resume 時 claim 是 `output_ready` → 沒有新 wake，產生 1 列 `ready:` skip；再 resume 一次也不重複計數。
  - resume 時 claim 是 `claimed` → 會 redo（reason `redo`），不產生 skip。
  - 必要 wake 各一：lead 初始化（`init`）、reviewer 收到 review task 會醒、`ask` 答覆後 asker 會醒（main 上沒有 approval gate，以此代替）、`cfg.retry` 第二次 attempt 會執行（reason `retry`）、recovery redo。全部 `skips.total === 0`。
  - 同一 batch 多個成員 → 每個 message id 只出現在一個 claim 裡。同一個 run 第二次 `takeLock` 會被拒（重用 `project-lock` 的既有測試方式）。
  - sink 故障注入：`wake-metrics.jsonl` 是目錄時（EISDIR），run outcome 不變，`metrics_error` 也被吞掉。
  - 無 skip 時 `state.json` 和 `status --json` 與改前位元相同（以同一個 scripted run 比較）。
- Red→green：改之前「重送時 skip 列數 === 1」失敗（目前是 0），改之後通過。
- 驗證：`npm run typecheck && npx vitest run test/wake-guards.test.ts test/integration.test.ts test/wake-metrics-run.test.ts test/instances-mailbox.test.ts test/duplicate-notices.test.ts`

**C. on/off 比較**（碰 `mailbox.ts`：只加測試 seam，預設行為不變）
- 可改：`src/wake-skip.ts`（`setDuplicateRejectionForTest`）、`src/mailbox.ts`（讀這個 seam 的一行判斷）、`test/wake-guards-compare.test.ts`（新增）。
- Red→green：W0 on/off 都是 5 wakes、0 skip；W1 off 的 `totalWakes` 比 on 多，on 的 `skips.byReason["already-processed"] === 1`。測試結束後還原 seam（`afterEach`）。
- 驗證：`npm run typecheck && npx vitest run test/wake-guards-compare.test.ts`

之後：docs-writer（`docs/commands*.md` 寫比較結果和限制）→ qa 跑完整 DoD。

## 6. 否決的方案

- **新增 skip 判斷（例如依 `state.active`、thread 去重）**：已有等價守衛，重做違反「不要重做」。而且 resume 後的 `state.active` 會被重設（`run-session.ts:367`），用它判斷會擋掉 recovery。
- **把 skip 寫進 `WakeRecord` 或 `state.json`**：會改變 `status --json`。
- **把 skip 寫進 `log.jsonl`**：log 會輪替，`eval wakes` 也不讀它。
- **CLI 被 lock 拒絕時，寫 skip 列到別人的 run**：被拒的行程沒有持有那個 run，不該寫它的檔。
- **用環境變數或 `project.yaml` 當開關**：會讓使用者在正式環境關掉防迴圈保護，也是設定格式變更。
- **只比「有冗餘 vs 無冗餘」兩種工作量、不做 off**：使用者明確要求 on/off 比較；測試 seam 成本低。
- **未讀的重送也算 `already-processed`**：比較簡單，但這樣 `already-running` 永遠不會出現，也會混淆「已完成」和「已排入」。

## 7. 維度涵蓋

1. **相容與格式**：只在 jsonl 新增一種 kind，並帶自己的 `v`。舊 binary 把它算進 `unknownKind`；新 binary 讀舊 run 時 skip 為 0。`state.json`、`WakeRecord`、`status --json`、`project.yaml`、`team.yaml` 都不變。
2. **檔案與行程安全**：skip 只 append 到 run 目錄裡的 `wake-metrics.jsonl`，不碰信、claim 或 worktree。沒有新的寫入範圍，也沒有新的子行程。
3. **並發與復原**：不新增鎖，沿用 per-run lock、無 await 的 claim 區段、journal。崩潰順序見 §4：允許缺口，靠 skipId 去重避免重複計數；resume 不會遺失 pending 信（skip 不移動信）。
4. **平台與可維運**：純 Node 檔案 I/O，macOS 和 Linux 相同。與 runtime adapter 無關。每個決定點只多一次 append。不新增依賴。
5. **可測試與可維護**：`wake-skip.ts` 的 build／parse 是純函式；時間經 `at` 注入（測試可固定）。所有測試用 fake invoker 和暫存 home，沒有隨機性（skipId 是確定性的）。
6. **可觀測與可診斷**：`eval wakes`（文字和 `--json`）顯示總數和各 reason 的數量。寫入失敗記 `metrics_error`（同樣 best-effort）。讀取端的 `invalidRows`、`duplicateSkipIds`、`unknownKind` 可以說明異常資料。
