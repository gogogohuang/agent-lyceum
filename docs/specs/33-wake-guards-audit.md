# 33. Wake 守衛審計與設計（#210 minimum scope）

狀態：設計修訂 1（回應設計審查 d8648faa）。slice A 已實作（node-engineer run 分支 55138a1），B、C 未實作。基準：HEAD 3c3d632（`git diff --quiet 3c3d632 HEAD -- src` 為真，行號在兩者相同）；標 `@55138a1` 的行號指 slice A 的 commit。
依賴：#209（`wake-metrics.jsonl`、`eval wakes`、保留的 `kind` 欄位）已在 main。

修訂 1 改了什麼：`already-running` 的定義與 skip 列新增的選填欄位 `earlier`（§2、§4）；重送比對加入 `verdict`（§4「attempt vs task revision」、slice B）；16 MiB 讀取上限（§4 讀取端）；T6 崩潰順序（§4）；slice B 的驗收改成可執行（§5）。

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
| T16 | `mailbox.ts:343`、`:536-569` | 路由成員 outbox；**內容相同的重送被拒，不投遞** | `earlierDuplicate`（`:308-333`：from、to、type、reply_to、正規化內文、tier、playbook、read_only；修訂 1 加 `verdict`，見 §4） | 既有守衛（`already-processed`／`already-running`），補可觀測性 |
| T17 | `mailbox.ts:359`、`:561`；`duplicate-notices.ts:23-33` | 拒信通知（會叫醒寄件者） | `reject:<source>`、`dup:<source>`；同一個重送最多通知 2 次 | 必留（防無限迴圈的上限已存在） |
| T18 | `dispatcher.ts:16-18`；`project-lock.ts:373-377` | 一個行程只有一個 `RunSession`；同一個 run 有活著的持有者時，`resume` 會被拒 | per-run lock 檔、`lockHolderAlive` | 既有守衛（`already-running`）；被拒的是 CLI 指令，不是 wake。lock 的持有者是 `run`／`resume` 的 dispatcher 行程，不是某個 wake |
| — | `call.ts:215` | `call -p`：使用者明確下的單次呼叫 | 不在 wake 迴圈內 | 範圍外 |

## 2. 既有守衛（每種原因）

**`no-actionable-work`：已有守衛。**
- `pendingAgents` 只列出收件匣有未讀信的 agent（`run-session.ts:826-834`）。
- `wake()` 在佇列為空時直接 `return { ok: true }`，不建 claim、不建 attempt、不 invoke（`run-session.ts:853`）。這是唯一靜默的跳過點。
- 「信箱空 ≠ 沒事做」也已經處理了：宣告 `idle`（`:1851`）之前，依序跑 `assignHeld`（`pending/`，`:1825`）、nudge（`:1828`）和 `stallHeld`（`:1842`）。
- redo 的信仍是未讀，會被 T3 撿到。答覆在 `recover()` 投遞（`:1773`）。verify 和 done 退回都是寄給 lead 的信。

**`already-running`：已有守衛。**
- 定義（修訂 1）：**同一個執行身分已經排定**，也就是三者之一：收件匣裡未讀（還沒 claim）、在 `pending/` 等 slot、或在一個未 commit 的 claim 裡（`status` 是 `claimed` 或 `output_ready`，`message-store.ts:173`）。它不保證有 runtime 正在跑；「排定」包含還沒開始的工作。skip 列用選填欄位 `earlier` 說是哪一種（§4）。
- 跨行程：per-run lock（`project-lock.ts:373-377`）。被 lock 拒絕的行程什麼都不寫，所以這種情況**不在** skip 指標裡（§6）。
- 同一個行程內：一個 batch 對每個 agent 名稱最多一個 wake（`pendingAgents` 以 agent 為單位，`capBatch` 只做切片）。
- `wake()` 從 `listUnread`（`:852`）到 `claimMessages`（`:856`）之間沒有 `await`，`Promise.all` 裡的 wake 不會交錯。
- 角色忙碌時，新信在 `pending/` 等（T9）。
- 唯一會在執行時觸發、可觀測的情況是 T16：被重送的那封信還沒讀（在收件匣或 `pending/`），不論有沒有 claim。例如 lead 在同一輪 outbox 寄了兩封相同的 task：第一封投遞後還沒有 claim，第二封被拒，得到 `earlier: "queued"`。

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
  earlier?: "queued" | "claimed" | "read"; // 修訂 1，只有 T16：先前那封信的狀態（選填；slice A 的列沒有它）
}
```

| 位置 | reason | earlier | skipId | messageIds |
|---|---|---|---|---|
| `wake()` 佇列為空（`:853`） | `no-actionable-work` | — | `empty:<agent>:<afterRound>` | `[]` |
| `recover()` 處理 `output_ready` claim（`:1806` 之後） | `already-processed` | — | `ready:<claimId>` | `claim.message_ids` |
| T16 重送，先前那封在 `read/`，或它的 claim 已 `committed` | `already-processed` | `read` | `dup:<source>:<to>` | `[earlier.meta.id]` |
| T16 重送，先前那封未讀，且它的 id 在一個 `claimed`／`output_ready` claim 裡 | `already-running` | `claimed` | `dup:<source>:<to>` | `[earlier.meta.id]` |
| T16 重送，先前那封在收件匣未讀、沒有未 commit 的 claim，或在 `pending/` | `already-running` | `queued` | `dup:<source>:<to>` | `[earlier.meta.id]` |

**`earlier` 只用既有證據，不建新狀態**：
- 位置來自 `earlierDuplicate` 找到那封信的目錄（`mailbox.ts:313-314` 的 `dirs`：收件匣、`read/`、`pending/`）。mailbox 只回報位置 `"inbox" | "pending" | "read"`，不讀 claim。
- claim 狀態由 `run-session.ts` 判定（它擁有 `runDir`）：用新的唯讀函式 `openClaimStatusOf(runDir, messageId): ClaimStatus | undefined`（放在 `message-store.ts`，寫法照 `previousClaim`（`:207-222`）掃 `claims/*.json`；只在找到重送時才掃，平常不花成本）。多個 claim 含同一 id 時，取 `created` 最新的那個。
- 對應規則是純函式 `earlierState(location, claimStatus)`（放在 `wake-skip.ts`）：`read` 位置或 `committed` → `read`；`claimed`／`output_ready` → `claimed`；其他（沒有 claim、`abandoned`、`pending/`）→ `queued`。`abandoned` 算 `queued`，因為那封信會被 redo（T5）。
- `reason` 由 `earlier` 決定：`read` → `already-processed`；`queued`／`claimed` → `already-running`。不新增 reason 值。

**batch settle 的時間窗**（審查 major 1）：
- `settle()` 先等這一批 wake 全部結束（`run-session.ts:1897-1900`），再路由（`:1364`），最後才 commit 這一批的 claim（`:1443-1451`）。
- 所以在路由時，剛被這一批處理完的信仍在收件匣、claim 仍是 `claimed`／`output_ready`。如果有人在同一批重送它，標記是 `reason: "already-running"`、`earlier: "claimed"`，即使處理它的 wake 已經結束。
- 我們接受這個標記，不另開一種狀態：claim commit 之前，這封信的輸入確實還沒消耗。這時崩潰，resume 會 redo（T5）或只路由（T6），所以「排定、未完成」是正確的描述。`eval wakes` 的文件要寫明：`already-running` 包含「同一批剛做完、尚未 commit」。

- **不是 attempt**：沒有 `wakeId`，不動 `state.rounds`，不寫 `WakeRecord`／`state.wakes`／`last_wake`／`state.active`，也不寫 `log("wake")`。`WakeRecord` 型別和 `status --json` 都**不變**；沒有 skip 時，`state.json` 與 `status --json` 和現在位元相同（skip 根本不碰 state）。
- **讀取端**（`src/wake-metrics-read.ts`）：
  - `parseWakeMetricRow` 遇到 `kind === "wake-skip"` 且 `v === 1` 時改交給 `parseWakeSkipRow`。欄位不合法就算 `invalidRows`。其他 kind 和 `v !== 1` 照舊算 `unknownKind`（`:150`、`:298`）。
  - `WakeMetricsReadResult` 新增 `skips: WakeSkipRow[]`（同一個 skipId 只留第一筆），diagnostics 新增 `duplicateSkipIds`。skip 列不做 orphan 檢查，也不進 coverage（coverage 只看 `kind: "wake"`）。
  - 已在 slice A：skip 列的 `runId` 必須等於 run 的 id，否則算 `invalidRows`（`wake-metrics-read.ts:160 @55138a1`）。`duplicateSkipIds` 只出現在 `readWakeMetrics` 的 diagnostics（`:60 @55138a1`），`eval wakes` 的 diagnostics 行不印它（`eval-wakes.ts:406 @55138a1`）；本案接受，它只是讀取端去重的細節。
  - `earlier`（slice B）：slice A 的 `parseWakeSkipRow` 會丟掉不認得的欄位（`wake-skip.ts:97-115 @55138a1`），所以 A 讀到含 `earlier` 的列照常計數。slice B 讓 parser 認得它：值不在三者之內，或和 `reason` 對不上（例如 `earlier: "read"` 配 `already-running`），整列算 `invalidRows`，和 `from`／`source` 不合法時一樣。
  - **16 MiB 上限**（審查 minor）：skip 列和 wake 列共用每個 run 16 MiB 的讀取上限（`WAKE_METRICS_MAX_TOTAL_BYTES`，`wake-metrics-read.ts:15-18`）。超過後剩下的內容不解析，`truncatedRead` 為真（`:402-404 @55138a1`）。所以「skip 列不影響 wake 統計」只在上限以內成立：超過時，檔尾的 wake 列和 skip 列一起被略過。一列 skip 約 250–400 bytes，要幾萬列才會碰到上限。slice B 加一個邊界測試（用可注入的 `maxTotalBytes`，`:234 @55138a1`），docs-writer 在 `eval wakes` 的文件寫明這個限制和 `truncatedReads` 的意思。
- **舊 binary 讀到新資料**（0.62.0）：skip 列算進 `unknownKind`，不會報錯；wake 統計在同一個 16 MiB 讀取上限（`WAKE_METRICS_MAX_TOTAL_BYTES`）以內不變。未知的 skip 列仍會消耗舊 reader 的位元預算（`wake-metrics-read.ts:150`、`:298`），所以 skip 列很多的檔案，舊 binary 可能比新 binary 更早截斷，檔尾的 wake 列被略過。
- **新 binary 讀舊資料**：沒有 skip 列 → `skips.total = 0`。

### 守衛位置（只用既有 ID／狀態，不建第二份執行狀態）

1. `wake()` 在 `:853` return 之前呼叫 `emitWakeSkipBestEffort`。identity 用 agent 名稱和 `state.rounds`。
2. `recover()`：對 `rec.ready` 裡的每個 claim，在 `commitClaim`（`:1806`）**之後**送出 `ready:<claimId>`。
3. T16：`routeOutboxes` 的 `RouteResult` 新增 `duplicates: { from; to; source; duplicateOf; earlierAt: "inbox" | "pending" | "read" }[]`，在 `:556`／`:569` 兩個分支填入。`earlierDuplicate` 原本就知道是在哪個目錄找到的，只需一併回傳。這只是**回報**，投遞、搬檔、拒信、通知、journal 全部不變。`settle()` 在 `routeOutboxes` 回傳後（`:1364` 之後）逐筆用 `openClaimStatusOf`＋`earlierState` 算出 `earlier` 再送出。
- **claim 查詢必須在和 `emitWakeSkipBestEffort` 同一道 fail-open 邊界內**（lead 裁決，審查 minor）：`openClaimStatusOf` 加 `earlierState` 的整段（含 `readdir` 目錄列舉錯誤）都包進同一個 try/catch，不可只包單檔讀取。`previousClaim` 的寫法（`message-store.ts:207-217`）把 `readdir` 放在 catch 之外，不能照抄那一段。查詢失敗 → 不送 skip 列（或 `earlier` 省略），**不改變路由結果、不改變 run 結果**，也不拋出。

**attempt vs task revision**：
- retry／fallback 是同一個 claim 的下一個 attempt（`message-store.ts:317-341`）。redo 是 abandoned claim 的信仍未讀。這三個跳過點都不讀 attempt，所以 retry 和 redo 不可能被跳過。
- 同一個 thread 上的新信只要內文、type、reply_to、tier、playbook 或 read_only 有任何一項不同，就是新的 revision：`earlierDuplicate` 不會把它當重送，會照常投遞並叫醒。`verdict` 另依下面的 verdict-only 規則處理，不是「只要不同就一律算新 revision」。

**verdict-only revision**（lead 裁決；取代修訂 1「verdict 也是 revision 的一部分」，並撤銷先前接受「reopen 後蓋章 `changes_requested` → 同內文 `pass` 仍投遞」的例子）：
- 問題（仍成立）：QA 回 `verdict: changes_requested`，lead 讀了；QA 用**相同內文**再回 `verdict: pass`。若 `earlierDuplicate` 完全不看 verdict，第二封被當重送拒絕，`state.reviews` 沒有 pass，跨 runtime 閘門一直擋住 `completed` 的 done。這違反任務驗收 4（去重要分得出 revision）和 5（必要的 review 要保留）。
- 前提：投遞出去的信必須能蓋上選填 `verdict`（`MessageMeta`／`DeliverInput`／`deliveredMeta`；`routeOutboxes` 把已解析的 `verdict` 傳進 `deliverOnce`），否則先前那封永遠沒有章，verdict-only 路徑永遠走不到。
- 規則（`earlierDuplicate`；閘門在 `src/run-session.ts:1387–1389`，比對在 `src/mailbox.ts:347–369`；正規化後內文至少 20 字元才進入 duplicate 比對，見 `src/mailbox.ts:312–314,347–348`）：
  1. 一封**否則會通過 duplicate 比對**的 reply，若與先前已蓋章的 reply 只差 `verdict`（同一個寄件者、type、`reply_to`、內文、tier、playbook、`read_only`）時，**只有**在「從未 reopen、且使用隔離 run 信箱配置（isolated run mail layout）」的 run 裡才算新 revision，會投遞。
  2. 一旦 reopen（含對已 reopen 的 run 做普通 resume）、在 legacy／共用信箱配置、或先前那封沒有 `verdict` 章時，沿用舊比對：該重送是 duplicate，**不投遞**。
  3. 先前那封蓋章的 verdict 和新信相同、內文也相同 → 仍被拒（防迴圈保護不變）。
  4. 兩封都沒有 verdict → 和現在完全相同。
- 理由：reopen 之後若把舊審查的 verdict-only 重送當成新 revision，會以當下時間記入，並讓沒有人審查過的 segment 通過跨 runtime 閘門（已確認的 security major，class `stale-review-credit`）。reopen 後的正確做法是：reviewer 寄一封有實質更新的審查，或 lead 寄一封新的 review task。
- 結果（例子；皆假設該 reply 否則會通過 duplicate 比對）：
  - 從未 reopen + 隔離 run 信箱 + 先前蓋章 `changes_requested`、新信內文相同但 `pass` → 新 revision，會投遞，`state.reviews` 記下 pass，閘門放行。
  - 同一對信，但 run 已經 reopen（或 legacy／共用信箱、或先前無章）→ **不投遞**（舊比對）。
  - 先前蓋章的 verdict 和新信相同、內文也相同 → 仍被拒。
  - 先前沒有 `verdict` 章，新信不論帶什麼 verdict → 仍被拒（作者要改內文）。
- 已拒絕的替代方案：以記憶體見證 recovery 之後投遞的 task（為罕見路徑加太多歸因邏輯）；時間戳截止；持久化的 segment 章；改動 review gate。先前接受「reopen 後蓋章 `changes_requested` → 同內文 `pass` 仍投遞」的例子一併撤銷。
- 相容（仍適用的部分）：
  - 舊信沒有 `verdict` 欄位 → 依規則 2 仍算重送，不投遞。
  - 舊 binary 讀到帶 `verdict` 的信：`readMessage` 照收所有 key；舊的 `earlierDuplicate` 不看它，行為和現在一樣。
  - 收件人的 prompt 只印挑選過的欄位，不會多一行 `verdict`，prompt 位元不變。
  - 崩潰後 replay：若 journal 的 plan 是舊 binary 寫的，新 binary 重寫未讀檔時可能多一行 `verdict`；內容不變，只多 metadata；已讀的信不會重寫。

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
  - T6（修訂 1 更正）：append 排在 `commitClaim` 整個完成之後（`run-session.ts:1806`）。`commitClaim` 先寫 `committed`，再把輸入移到 `read/`（`message-store.ts:259-267`）。
    - 在寫 `committed` 之前死：claim 仍是 `output_ready`，resume 時它仍在 `rec.ready`，會路由、commit、append 一次。這之前**沒有**任何 append，所以不會重複。
    - 寫了 `committed` 之後（不論輸入有沒有移完）、append 之前死：resume 時 `recoverRunMail` 把 `committed` 的 claim 直接收尾（`:391-394`），它不在 `rec.ready`，所以**不會**送出 skip 列 → 缺口。
    - append 之後死：claim 已 `committed`，同上不會再送 → 不重複。skipId 去重只是保險。
    - 測試用既有的 `claim:marked` fault 步驟（`message-store.ts:262`）模擬 kill。測試的 fault hook 丟出的錯誤會穿出 `recover()`，因為它不在 best-effort 的保護範圍內。這是測試模擬 kill 的方式，正式環境沒有這條路徑；測試要接住這個錯誤，再 resume 一次。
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
- 驗證：

```
npm run typecheck && npx vitest run test/wake-skip.test.ts test/wake-metrics-read.test.ts test/eval-wakes.test.ts
```

**B. 三個 emit 點、`earlier`、verdict 比對＋必要 wake 的回歸測試**（**會碰 `mailbox.ts` 的重送比對和路由回報；claim 的寫入和持久化邏輯不動；reviewer 要看 mailbox 的 diff**）
- 可改：
  - `src/wake-skip.ts`：`emitWakeSkipBestEffort`、`setWakeSkipFaultHook`、純函式 `earlierState`；`parseWakeSkipRow`／`buildWakeSkipRow` 加選填 `earlier`（必填欄位和 `v: 1` 不變）。
  - `src/run-session.ts`：只動 `:853`、`recover()` 的 ready 迴圈、`settle()` 的 route 之後，再加一個 instance 層級的測試 seam（見下面「空佇列」）。
  - `src/mailbox.ts`：`MessageMeta.verdict`、`DeliverInput.verdict`、`deliveredMeta`、`earlierDuplicate` 的 verdict 參數與比對、`RouteResult.duplicates`（含 `earlierAt`）。
  - `src/message-store.ts`：**只新增**唯讀的 `openClaimStatusOf`；不改任何既有函式。
  - 測試：`test/wake-guards.test.ts`（新增）、`test/wake-skip.test.ts`、`test/wake-metrics-read.test.ts`。
- 不可改：`run-store.ts`、`status.ts`、`project-lock.ts`、`review-gate.ts`、`prompt.ts`、`wake-metrics.ts` 的 wake 列格式、`message-store.ts` 既有的 claim 寫入函式。
- 時間、id、路徑的控制：
  - skip 列的 `at` 由 `emitWakeSkipBestEffort` 從 wake-metrics 的時鐘取得，測試用 `setWakeMetricsClock`（`wake-metrics.ts:152`）固定。
  - 路由出來的 message id 是 `deterministicId`（`message-store.ts:167`）。`dup:` 的 skipId 由 outbox 檔名組成（測試自己命名），是確定的。`ready:` 的 skipId 用 claim id，含時間和隨機位元組（`message-store.ts:227`）：對同一個 claim 穩定，但每次執行不同，所以測試用前綴和數量斷言，不比對完整值。
  - 每個測試用自己的暫存 `AGENT_LYCEUM_HOME` 和暫存 git repo，不碰真的 `~/agent-lyceum-config`。
- 測試（`test/wake-guards.test.ts`，scripted fake invoker）：
  - **"verdict-only revision is delivered" (never reopened, isolated run mail layout)**（先紅後綠；§4 lead 裁決）：QA（和實作者不同 runtime）回 lead `verdict: changes_requested`，lead 醒來讀完；QA 用相同內文回 `verdict: pass`。run 從未 reopen，且信箱是隔離 run 配置。
    - 改之前：第二封在 `RouteResult.rejected` 裡（duplicate），`state.reviews` 沒有 pass，`crossRuntimeBlock(...)` 回傳字串。
    - 改之後：第二封被投遞，收件匣的檔案有 `verdict: pass`，`state.reviews` 最後一筆是 pass，`crossRuntimeBlock(...)` 回傳 `undefined`，沒有 skip 列。
  - **"verdict-only after reopen is still a duplicate"**（`test/wake-guards.test.ts:469,535–582`）：同上兩封，但 run 已 reopen → 第二封仍被拒為重送，不投遞（§4；撤銷「reopen 後仍投遞」的舊例子）。fixture 覆蓋 reopen 本身；普通 resume 以原始碼追蹤（`src/run-session.ts:371–387`）。
  - **"same verdict and same body is still a duplicate"**：同一封 `pass` reply 寄兩次 → 第二封被拒，1 列 skip（`earlier: "read"`，`already-processed`）。
  - **"mail without verdict compares as before"**：手寫一封沒有 `verdict` key 的舊信放進 `read/`，再送一封沒有 verdict、內容相同的 reply → 仍被拒。
  - **"upgrade + reopen replay"**：先前那封 reply 在 `read/`、沒有 `verdict` key；同內文、帶 `verdict: pass`、從新的 outbox 檔名重送 → 被拒為重送，`crossRuntimeBlock(...)` 仍回傳字串。
  - **"claim lookup throws → routing unchanged"**：讓 `openClaimStatusOf` 的 `readdir`（例如 `claims/` 是檔案）和單檔讀取各拋一次 → 路由結果（`rejected`／`delivered`）和 run 結果與沒拋錯時相同，沒有 skip 列（或 `earlier` 省略），run 不結束於錯誤。
  - **重送分類**，各一列、`reason` 和 `earlier` 都斷言：
    - 先前那封在 `read/` → `already-processed`／`read`。
    - lead 在同一輪 outbox 放兩封相同的 task 給同一個成員 → 第二封被拒，`already-running`／`queued`；第一封沒有 claim 檔。
    - 先前那封在收件匣，而且用 `claimMessages` 建了 `claimed` 的 claim（模擬同一批剛做完、還沒 commit）→ `already-running`／`claimed`。
    - 先前那封在 `pending/`（有 instance 的角色）→ `already-running`／`queued`。
  - `earlierState` 的純函式表格測試（`test/wake-skip.test.ts`）：三種位置 × 五種 claim 狀態（含沒有 claim）。parser：`earlier` 不合法或和 `reason` 對不上 → `null`；沒有 `earlier` 的 slice A 列照常解析。
  - 同 thread、內文不同的新信 → 照常 wake，不產生 skip。
  - **空佇列**（`:853`）：`RunSession` 的 opts 加一個只給測試的 `beforeWakeQueue?: (agent: string) => void`，在 `wake()` 呼叫 `listUnread` 之前執行（只屬於這個 instance，不是模組全域，CLI 不設它）。測試在 hook 裡把該 agent 唯一的未讀信移到 `read/`。斷言：invoker 沒被呼叫、沒有新的 claim 檔、`state.rounds` 不變、正好 1 列 `empty:<agent>:<round>`（`no-actionable-work`）。
  - resume 時 claim 是 `output_ready` → 沒有新 wake，產生 1 列 `ready:` skip；再 resume 一次也不重複計數。
  - **T6 崩潰**：用 `setFaultHook` 在 `claim:marked` 丟錯 → 測試接住從 `recover()` 穿出的錯誤 → 再 resume。斷言：claim 是 `committed`、輸入在 `read/`、`ready:` skip 列是 0（記錄下來的缺口），沒有新 wake。
  - resume 時 claim 是 `claimed` → 會 redo（reason `redo`），不產生 skip。
  - 必要 wake 各一：
    - lead 初始化（`init`）。
    - reviewer 收到 review task 會醒。
    - `ask` 答覆後 asker 會醒。這是 approval 的代用品：main 上沒有 approval gate，`ask` 答覆（以及 resume 時的答覆，`run-session.ts:1773`）是最接近的「等外部回答後再叫醒」機制。
    - `cfg.retry` 第二次 attempt 會執行（reason `retry`）。
    - recovery redo。
    - 以上全部 `skips.total === 0`。
  - 同一 batch 多個成員 → 每個 message id 只出現在一個 claim 裡。同一個 run 第二次 `takeLock` 會被拒（重用 `project-lock` 的既有測試方式），而且 `wake-metrics.jsonl` 沒有新增任何列。
  - **兩個 sink 同時故障**：
    - 單元測試：直接呼叫 `emitWakeSkipBestEffort`，`setWakeSkipFaultHook` 讓 append 丟錯，傳入的 `log` callback 在 `metrics_error` 時也丟錯 → 函式正常返回、不 throw。
    - 整合測試：`wake-metrics.jsonl` 是目錄（EISDIR），再加上會丟錯的 `log` → run 的 `outcome`、`end_reason` 和 wake 數與對照組（同一個 script，sink 正常）相同。
  - **無 skip 時位元不變**（確定性比較，不比兩次 run 的時間戳）：
    - `state.json`：在 `setWakeSkipFaultHook` 裡，於每次 emit 前後各讀一次 `state.json` 的位元組 → 前後相同（skip 從不寫 state）。
    - `status --json`：用同一份存好的 `state.json` fixture，在 `wake-metrics.jsonl` 有 skip 列和沒有 skip 列兩種情況下各跑一次 `status --json`，用 `vi.useFakeTimers()`＋`vi.setSystemTime` 固定時鐘（若輸出含相對時間也不會漂）→ 兩次輸出位元相同（`status.ts:360-382` 不讀 `wake-metrics.jsonl`）。
  - **16 MiB 邊界**（`test/wake-metrics-read.test.ts`）：`maxTotalBytes` 設成剛好容納前 N 列 skip 列；後面接一列 wake → `truncatedRead === true`、那列 wake 不在 `rows` 裡。斷言這是已知限制，不是錯誤。
- Red→green：
  - 改之前，"verdict-only revision is delivered (never reopened, isolated run mail layout)" 失敗（第二封被拒），「重送時 skip 列數 === 1」也失敗（目前是 0）。
  - 改之後：從未 reopen 的隔離 run 案例通過；"verdict-only after reopen is still a duplicate" 斷言第二封仍被拒；其餘回歸測試改前改後都通過。
- 驗證：

```
npm run typecheck && npx vitest run test/wake-guards.test.ts test/wake-skip.test.ts test/wake-metrics-read.test.ts test/integration.test.ts test/wake-metrics-run.test.ts test/instances-mailbox.test.ts test/duplicate-notices.test.ts test/review-gate.test.ts
```

**C. on/off 比較**（碰 `mailbox.ts`：只加測試 seam，預設行為不變）
- 可改：`src/wake-skip.ts`（`setDuplicateRejectionForTest`）、`src/mailbox.ts`（讀這個 seam 的一行判斷）、`test/wake-guards-baseline.test.ts`（新增）。
- Red→green：W0 on/off 都是 5 wakes、0 skip；W1 off 的 `totalWakes` 比 on 多，on 的 `skips.byReason["already-processed"] === 1`，那一列 `earlier === "read"`。測試結束後還原 seam（`afterEach`）。
- 驗證：

```
npm run typecheck && npx vitest run test/wake-guards-baseline.test.ts
```

之後：docs-writer（`docs/commands*.md` 兩種語言）寫比較結果和限制，並寫明：`already-running` 包含「同一批剛做完、尚未 commit」（`earlier: "claimed"`）；skip 列和 wake 列共用 16 MiB 讀取上限，超過時看 `truncatedReads`；verdict-only revision 依 §4（僅從未 reopen 的隔離 run 信箱；reopen／legacy／無章則不投遞）。→ qa 跑完整 DoD。

## 6. 否決的方案

- **新增 skip 判斷（例如依 `state.active`、thread 去重）**：已有等價守衛，重做違反「不要重做」。而且 resume 後的 `state.active` 會被重設（`run-session.ts:367`），用它判斷會擋掉 recovery。
- **把 skip 寫進 `WakeRecord` 或 `state.json`**：會改變 `status --json`。
- **把 skip 寫進 `log.jsonl`**：log 會輪替，`eval wakes` 也不讀它。
- **CLI 被 lock 拒絕時，寫 skip 列到別人的 run**：被拒的行程沒有持有那個 run，不該寫它的檔。
- **用環境變數或 `project.yaml` 當開關**：會讓使用者在正式環境關掉防迴圈保護，也是設定格式變更。
- **只比「有冗餘 vs 無冗餘」兩種工作量、不做 off**：使用者明確要求 on/off 比較；測試 seam 成本低。
- **未讀的重送也算 `already-processed`**：比較簡單，但這樣 `already-running` 永遠不會出現，也會混淆「已完成」和「已排入」。
- **新增第四種 reason（例如 `already-queued`）**（修訂 1）：能把「排定未開始」和「claim 中」分開，但會改變三種 reason 的契約和 slice A 的 parser。改用選填 `earlier` 表達同樣的資訊，A 不需重做。
- **把 batch settle 時間窗裡的重送標成 `already-processed`**（修訂 1）：處理它的 wake 雖然結束了，但 claim 還沒 commit，崩潰後會 redo；標成「已處理」會誤報。
- **在 mailbox 裡直接讀 claim**（修訂 1）：mailbox 目前不認識 claim store（`mailbox.ts:15` 只從 `message-store` 匯入 `deterministicId`、`fault`、`RouteJournal`、`sourceIdOf`），讓 run-session 分類可以維持這個邊界。
- **verdict 存在 route journal，而不是寫進投遞的信**（修訂 1）：journal 記的是投遞計畫，不是內容；`earlierDuplicate` 掃的是信件目錄，也要能比對升級前、沒有 journal 的信。寫進 `MessageMeta` 和 `tier`／`playbook` 同一種做法。
- **用 `state.reviews` 判斷 verdict 是否改變**（修訂 1）：`state.reviews` 沒有記信件 id，也不分收件人，無法對應到「先前那封」。

## 7. 維度涵蓋

1. **相容與格式**：只在 jsonl 新增一種 kind，並帶自己的 `v`。舊 binary 把它算進 `unknownKind`；新 binary 讀舊 run 時 skip 為 0。`earlier` 是選填欄位，slice A 的 parser 會忽略它。投遞的信多一個選填 `verdict`：舊 binary 讀得到但不用它；新 binary 只在先前那封帶 `verdict` key 時才比對 verdict，舊信照舊算重送（§4）。`state.json`、`WakeRecord`、`status --json`、`project.yaml`、`team.yaml` 都不變。
2. **檔案與行程安全**：skip 只 append 到 run 目錄裡的 `wake-metrics.jsonl`，不碰信、claim 或 worktree。沒有新的寫入範圍，也沒有新的子行程。
3. **並發與復原**：不新增鎖，沿用 per-run lock、無 await 的 claim 區段、journal。崩潰順序見 §4：允許缺口，靠 skipId 去重避免重複計數；resume 不會遺失 pending 信（skip 不移動信）。batch settle 時間窗內的重送標為 `already-running`／`claimed`（§4）。`openClaimStatusOf` 是唯讀掃描，讀到寫到一半的 claim 檔就略過；整段查詢（含 `readdir`）和 emit 在同一道 fail-open 邊界內，失敗不改路由（§4）。
4. **平台與可維運**：純 Node 檔案 I/O，macOS 和 Linux 相同。與 runtime adapter 無關。每個決定點只多一次 append。不新增依賴。
5. **可測試與可維護**：`wake-skip.ts` 的 build／parse／`earlierState` 是純函式；時間經 `setWakeMetricsClock` 注入（測試可固定）。空佇列的 seam 是 instance 層級的 opts，不是模組全域。所有測試用 fake invoker 和暫存 home。`dup:`／`empty:` 的 skipId 是確定的；`ready:` 用 claim id（含隨機位元組），對同一個 claim 穩定，測試只比前綴和數量。
6. **可觀測與可診斷**：`eval wakes`（文字和 `--json`）顯示總數和各 reason 的數量。寫入失敗記 `metrics_error`（同樣 best-effort）。讀取端的 `invalidRows`、`duplicateSkipIds`、`unknownKind` 可以說明異常資料。
