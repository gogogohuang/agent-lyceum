# solo run 內接 reviewer：重做的實作計畫（最小狀態）

**Goal:** `run --agent <impl> --reviewer <name>` 讓「實作 → 審查 → 退回 → 複審」留在同一個 run，不喚醒 lead。行為完全照 [spec 31](../specs/31-solo-reviewer.md) D-01～D-17，D-03、D-06、D-14～D-17 以 [第一版計畫](2026-11-28-31-solo-reviewer.md) 的 D 表為準。本計畫**不改任何行為決議**，只決定實作方式。

**Architecture:** 只有一筆新的持久狀態 `state.solo_review` 與一種新檔 `mail/claims/<claim id>.proposals.json`。審查走到哪一步，由「郵件、claim、attempt、journal 的現況」加這筆狀態推出來（`deriveReviewPhase`，純函式）。每一次持久寫入後都有一個 `fault()` seam，崩潰掃描測試逐點中斷再 `resume`，結果必須與沒中斷時相同。純規則放 `src/solo-review.ts`，`src/run-session.ts` 只插入呼叫。

**Tech Stack:** Node >=20（ESM，內建 `fs`／`crypto`／`child_process`）、TypeScript ^7.0.2、Commander ^14.0.3、YAML ^2.5.0、Zod ^4.6.5、Vitest ^4.1.11（沿用假 invoker）、Biome ^2.5.15（`package.json:34-35,59-70`）。**不新增依賴。**

**與第一次嘗試的差別：** 不用 `wake` record、每次喚醒的 outbox 目錄、`bound`、`prior`、`owed`、`floor`、`terminal`、`transition`、`consumed_reply`、`pending-done.md`、`outbox/<agent>/parked/`。不改 `src/policy.ts` 的可寫路徑，不改 `src/review-gate.ts` 的函式本體。

---

## 1. 事實查核（HEAD `578e6ec`，0.59.0）

| # | 任務 §3 的說法 | 結果 | 依據 | 計畫怎麼處理 |
|---|---|---|---|---|
| 1 | `parkOutbox` 把失敗／取消嘗試的 outbox 移到 `mail/attempts/<id>/outbox/`；嘗試開始時不清 outbox | **確認**，另有一點補充 | `src/message-store.ts:366-378`；呼叫在 `src/run-session.ts:1045`（取消）、`1051`（失敗）；`beginAttempt` 在 `src/run-session.ts:961`，之前沒有 park。補充：`recoverRunMail` 也會把還是 `started` 的嘗試的 outbox park 到**同一個** attempt id（`src/message-store.ts:394-398`） | reviewer 的 outbox 在 `beginAttempt` **之後立刻** park 到這次 attempt id（§4.3 決定 P-1） |
| 2 | `fault`／`setFaultHook` 與既有 seam；約 10 個測試檔在用 | **確認**（11 個檔） | `src/message-store.ts:6-13`；seam：`claim:marked` `message-store.ts:280`、`claim:moved` `:283`、`park:moved` `:374`、`route:intent` `mailbox.ts:165`、`route:written` `:177`、`route:delivered` `:180`、`route:moved` `:369`/`:606`、`route:source-done` `:603`、`park:before-finish` `run-session.ts:1046`/`:1052`、`wake:ready` `:1246`、`verify:stopped` `:1450`、`verify:counted` `:1461`、`verify:sent` `:1469`、`run:ended` `:1816`。`git grep -l setFaultHook -- test \| wc -l` → `11` | 新 seam 一律 `review:` 前綴（§4） |
| 3 | spec 27 verify 用 `state.verify_rejected` 讓「計數＋寄信」可重播 | **確認** | `src/run-session.ts:1434`（`counted = verify_rejected.includes(source)`）、`:1455-1458`（先記）、`:1460-1461`（`saveState` → `verify:counted`）、`:1462-1469`（`deliverOnce("verify-reject:"+source)` → `verify:sent`） | `solo_review.counted` 照抄這個模式（§4.1） |
| 4 | `deliverOnce` 先寫 journal 再寫檔、重試寫同檔、已讀不再寫 | **確認**，但有一個後果原文沒寫 | `src/mailbox.ts:149-182`（`alreadyRead` `:172`、`:176`）。**後果：** 重播時 `fresh === false`，`routeOutboxes` 直接 `continue`（`src/mailbox.ts:599`），這封信**不會**出現在 `route.delivered`；而 `state.reviews` 只在 `route.delivered` 迴圈裡加（`src/run-session.ts:1259-1263`）。崩潰在 `route:delivered` 之後、`saveState`（`:1337`）之前，這筆 review 會遺失 | 有 `solo_review` 的 run，reviewer 的 verdict **不在** `:1259` 記錄，改在判定步驟與計數同一次 `saveState` 記（§4.2 W-6） |
| 5 | `recover()` 經 `recoverRunMail`：`claimed`→`abandoned`、`output_ready`→`ready` | **確認**，另有一點補充 | `src/run-session.ts:1666-1702`、`src/message-store.ts:392-418`。補充：`ready` 的 claim 在 `settle([], [])` **之後**才 `commitClaim`（`src/run-session.ts:1700`），所以 recover 的 settle 裡 reviewer 的 claim 還是 `output_ready` | `deriveReviewPhase` 把 `output_ready` 與 `committed` 都當作「這次喚醒已結束」（§3） |
| 6 | `read_only` task → claim 帶 `read_only`/`head`/`dirty`，`revertReadOnly` 還原 | **確認**，有限制 | `setClaimReadOnly` `src/message-store.ts:217-220`、`wakeIsReadOnly` 判斷 `src/run-session.ts:835`、`revertReadOnly` `src/run-session.ts:564-600`。限制：沒有自己的 worktree（`!ws`）時只記錄不還原（`:572-588`）——就是 shared 模式，D-14 已拒絕 | reviewer 直接用；D-14 在 CLI 擋 shared |
| 7 | message id 不含喚醒身分 | **確認** | `sourceIdOf` `src/message-store.ts:175-183`（sender、basename、`Math.round(mtimeMs)`、內容）；id 是 `deterministicId(source, to)`（`src/mailbox.ts:157`）。同 id 第二次 → 第 4 項的 `fresh === false` → 這封 reply 被**靜默吞掉** | 只在有 `solo_review` 的 run，reviewer 的 source 加上 attempt id（§4.4） |
| 8 | 提案基準只在記憶體，`guard.ts` 約 148 行建構時讀 | **部分更正** | 基準是在 `rebase()` 讀（`src/guard.ts:143-149`），每批喚醒前呼叫（`src/run-session.ts:1788`），不是建構時；比對在 `checkSoloProposals` `src/guard.ts:285-321`。仍只在記憶體，崩潰後遺失——結論不變 | reviewer claim 建立時寫 `mail/claims/<claim id>.proposals.json`（§5.3）。**注意：** 只有 sha256 無法還原被改的內容，見 §5.3 決定 G-1 |
| 9 | main 沒有 `solo_review`；`NEW_RUN_SCHEMA_VERSION=2`、`STATE_SCHEMA_VERSION=4` | **確認**，另發現一個降版陷阱 | `git grep -n solo_review -- src test \| wc -l` → `0`；`src/run-store.ts:15,17,19`（`CHECKOUT_SCHEMA_VERSION = STATE_SCHEMA_VERSION`）。**陷阱：** 開 instances 時 `if (state.schema_version !== CHECKOUT_SCHEMA_VERSION) state.schema_version = 3;`（`src/run-session.ts:623`）會把 5 降成 3 | §2.3 |
| 10 | 每個 solo run 的 lead 不能寄信，`soloProject` 清空成員的 `canMessage` | **更正** | `src/solo.ts:15-20` 只清 `name`（實作者）自己的 `canMessage`；**其他成員保留 `team.yaml` 的設定**（今天不會被喚醒所以沒差） | `soloReviewProject` 必須把 reviewer 的 `canMessage` 明確設成 `[implementer]`，並設 `canAskUser:false`、`canEditAgentMd:false`（§5.6） |

---

## 2. 狀態與 schema

### 2.1 型別（`src/run-store.ts`）

```ts
/** spec 31: a solo run with a reviewer. Absent on every other run (and then never written). */
export interface SoloReviewState {
  reviewer: string;
  /** changes_requested verdicts sent back in this segment (D-09, cap 2). */
  send_backs: number;
  /** reminders sent to the reviewer for a wake with no verdict in this segment (D-11, cap 2). */
  nudges: number;
  /** Keys already counted in this segment (see 4.1), so a replay neither counts nor decides twice. */
  counted: string[];
  /** sourceIdOf of the implementer's done under review. Set: the implementer is not woken. */
  pending_source?: string;
  /** D-17: the implementer's next wake resumes its stored session. Cleared after the successful correction claim retires. */
  keep_session?: boolean;
}
// RunState gets:  solo_review?: SoloReviewState;
```

`WireState`（`src/run-store.ts:243` 起）加：

```ts
solo_review: z.object({
  reviewer: z.string().min(1),
  send_backs: nonNeg, nudges: nonNeg,
  counted: z.array(z.string()),
  pending_source: z.string().optional(),
  keep_session: z.boolean().optional(),
}).optional(),
```

`normalize()` 不動：沒有這個鍵就不補（不補 `undefined` 鍵，`JSON.stringify` 才逐位元組相同）。

### 2.2 誰讀、誰寫

| 位置 | 讀／寫 | 內容 |
|---|---|---|
| `RunSession` 建構（`src/run-session.ts:285-286`） | 讀 `resume.solo_review?.reviewer` 或 `opts.soloReviewer` | 有 reviewer 時 `base = soloReviewProject(...)`；`:276` instances 檢查同樣換掉 |
| 新 run（`:376-400`） | 寫 | `solo_review: { reviewer, send_backs: 0, nudges: 0, counted: [] }`，並升版（2.3） |
| reopen（`:359-363`，`done_rejections = 0` 旁） | 寫 | `send_backs = 0`、`nudges = 0`、`counted = []`、刪 `pending_source`、`keep_session`（D-16）。`reviews` 保留 |
| `settle` 的審查步驟（§4） | 讀寫 | 唯一會改 `send_backs`／`nudges`／`counted`／`pending_source`／`keep_session` 的地方 |
| `wake`（`:883-887`、`:964`、`:994-997`） | 讀寫 `keep_session` | D-17（§5.7） |
| `pendingAgents`（`:798`） | 讀 `pending_source` | 有值時不選實作者 |
| `finishLead`（`:1564`） | 讀 | `reviewsInSegment` |
| `status.ts` | 讀 | §5.11 |
| `cli.ts:438` resume preflight | 讀 `state.solo_review?.reviewer` | 兩人 preflight |

### 2.3 `schema_version: 5` 怎麼接

`src/run-store.ts`：

```ts
export const STATE_SCHEMA_VERSION = 5;          // newest this binary reads
export const NEW_RUN_SCHEMA_VERSION = 2;        // unchanged
export const CHECKOUT_SCHEMA_VERSION = 4;       // literal now: a checkout run without a reviewer stays v4
export const SOLO_REVIEW_SCHEMA_VERSION = 5;    // only a run with solo_review
```

`src/run-session.ts` 新 run（`:398-399` 之後）：

```ts
if (plan.taskBranch !== undefined) state.schema_version = CHECKOUT_SCHEMA_VERSION;     // existing line, unchanged
if (state.solo_review) state.schema_version = SOLO_REVIEW_SCHEMA_VERSION;              // new: after it, so a checkout run with a reviewer is 5
```

v5 隱含 v4：能讀 v5 的 binary 一定也懂 checkout 分支，所以「checkout + reviewer」寫 5 不會讓 checkout 的保護變弱（舊版 4 也會拒絕它）。

降版陷阱（`src/run-session.ts:623`）改成：

```ts
if (state.schema_version < 3) state.schema_version = 3;
```

對既有值：2→3、3→3、4→4，與現在逐一相同；5→5。solo run 本來就開不了 instances（實作者 `canMessage: []`，寄不出 `parallel: true` 的 task），這是防禦性修正。

**沒有 `--reviewer` 的 run 寫的位元組不變：** `solo_review` 鍵不存在；版本仍是 `NEW_RUN_SCHEMA_VERSION`（2）或 `CHECKOUT_SCHEMA_VERSION`（4，數值同今天）；`:623` 對 2/3/4 結果相同。測試：`test/checkout-state.test.ts`、`test/instances-store.test.ts` 既有「checkout 寫 4」「新 run 寫 2」「開 instances 寫 3」斷言不改，只改「本版最高讀到幾版」那一條。

**舊 binary 讀到 v5：** `loadRunState` → `assertSupportedVersion(5, 4, file)` 丟 `Run state … uses schema_version 5, newer than this agent-lyceum understands (4). Upgrade agent-lyceum.`（`src/run-store.ts:22-26`、`:354`）。這是刻意的。已知副作用（未在本版驗證，來自專案經驗）：舊版的 `status`／`resume` 走 `listRuns` 時可能把讀不了的 run 當成不存在，訊息是「run not found」而不是升級提示；第一次發版時在 release note 寫一句。

---

## 3. 階段推導（`src/solo-review.ts`）

### 3.1 簽名

```ts
export const MAX_REVIEW_SEND_BACKS = 2;
export const MAX_REVIEW_NUDGES = 2;

export interface ReviewMailView {
  id: string;                 // meta.id
  from: string;
  type: string;
  verdict?: "pass" | "changes_requested" | "fail";
  file: string;
  read: boolean;              // true when it is in read/
}

export interface ReviewSnapshot {
  review: SoloReviewState;
  implementer: string;
  /** deliverOnce journal: was `solo-review:<pending_source>` delivered to the reviewer? */
  taskDelivered: boolean;
  /** Journal delivery marker for the current claim’s already-counted nudge, if any. */
  nudgeDelivered: boolean;
  /** Ids of this review's mail (reviewMailIds) that are unread in the reviewer's inbox, MINUS the ids of `settling` (F4). */
  reviewerUnread: number;
  /**
   * The reviewer claim whose output this settle routes (F2/F4): in a normal settle `claims.get(reviewer)`; in recover the
   * reviewer's claim in `rec.ready`. Its input is still unread on disk but already handled, so it is not counted above.
   */
  settling?: { id: string; status: ClaimStatus; message_ids: string[] };
  /** The reviewer's latest claim (previousClaim(runDir, reviewer, "")) when nothing is settling. */
  reviewerClaim?: { id: string; status: ClaimStatus; message_ids: string[] };
  /** Mail from the reviewer in the implementer's inbox, unread and read/; `verdict` read from the delivered file's frontmatter (F1). */
  verdictMail: ReviewMailView[];
  /** F6: the pending done could not be found in outbox/<impl>/ nor outbox/<impl>/read/. */
  sourceMissing: boolean;
}

export type ReviewPhase =
  | { kind: "none" }                                          // no review in flight
  | { kind: "send" }                                          // pending_source set, review task not delivered yet
  | { kind: "reviewing" }                                     // the reviewer has to (re)do a wake: nothing to do in settle
  | { kind: "judge"; mail: ReviewMailView }                   // a verdict reply waits to be decided
  | { kind: "nudge"; claimId: string; n: number }             // no verdict; send reminder n (1 or 2)
  | { kind: "finalize"; key: string; mail?: ReviewMailView }  // a final decision was counted; finish the run the same way
  | { kind: "stuck"; why: string };                           // inconsistent snapshot: log it, let the loop end (idle, D-13 note)

export function deriveReviewPhase(s: ReviewSnapshot): ReviewPhase;

/** The id set a reviewer wake of this review could have handled: the review task and nudges 1..2 (deterministicId of their source keys). */
export function reviewMailIds(pendingSource: string, reviewer: string, idOf: (sourceKey: string, to: string) => string): Set<string>;
```

快照由 `run-session.ts` 的一個小私有方法 `reviewSnapshot()` 組（`listUnread`、讀 `read/`、`RouteJournal.get`、`previousClaim`）；判斷全在純函式。

### 3.2 推導表（依序比對，第一個符合的生效）

| # | 可觀察的狀態 | phase | `run`／`resume` 下一步 |
|---|---|---|---|
| 1 | `pending_source` 無 | `none` | 什麼都不做。實作者 inbox 若有未讀的 reviewer reply（`send-back:<id>` 已記），一般迴圈會喚醒實作者，帶 `keep_session` |
| 1a | `pending_source` 有；`sourceMissing`（F6） | `stuck`（why `done report missing`） | 記錄 `review-source-missing`（source、搜尋目錄），保留狀態，禁止喚醒兩方，以 `idle` 結束並指明缺檔；同第 9 列 |
| 2 | `pending_source` 有；`counted` 有 `final:<id>` 或 `nudge-cap:<claim>` | `finalize` | 重做 W-8～W-9b（§4.2）：把該 reply 移到 `read/`（已移則略過），結束 run，結果同第一次 |
| 3 | `pending_source` 有；`verdictMail` 有一封 `read:false`、帶 `verdict`、`send-back:<id>` 未記 | `judge` | W-6／W-7：判定並計數 |
| 4 | `pending_source` 有；`taskDelivered` 為假 | `send` | W-4：用同一個 source key 再 `deliverOnce` 審查 task |
| 4a | `c = settling ?? reviewerClaim` 是本次審查的 `output_ready`／`committed`，且 `nudge:<c.id>` 已記但該提醒的 journal 尚未標 delivered | `nudge`（n = `nudges`） | 先補 W-11，即使 `route:written` 已留下未讀檔 |
| 5 | `pending_source` 有；`reviewerUnread > 0`（已扣掉 `settling` 的 id），或沒有 `settling` 且 `reviewerClaim` 是 `claimed`／`abandoned` | `reviewing` | 什麼都不做。迴圈喚醒 reviewer（`abandoned` 的輸入仍未讀） |
| 6 | `pending_source` 有；`c = settling ?? reviewerClaim` 是 `output_ready`／`committed`，且 `c.message_ids` 與 `reviewMailIds(pending_source)` 有交集；`nudge:<c.id>` 已記 | `reviewing` | W-11 已標 delivered。沒有未讀也不再補寄，記錄一致性診斷並按 D-13 結束 |
| 7 | 同 6，但 `nudge:<c.id>` 未記，`nudges < 2` | `nudge`（n = `nudges + 1`） | W-10、W-11 |
| 8 | 同 6，但 `nudge:<c.id>` 未記，`nudges >= 2` | `finalize`（key `nudge-cap:<c.id>`） | W-10'：記下，`partial`，note 含 `verdict` |
| 9 | 其他（例如 `c` 沒處理這次審查的信） | `stuck` | `log("review-stuck", snapshot)`；不改狀態。迴圈若沒有可喚醒的人就以 `idle` 結束，note 含 `review did not finish`（D-13） |

第 5 列把 `output_ready` 排除在外：它表示這次喚醒已完成，輸出正在這次 settle 被路由（事實 5）。第 3 列優先於第 6～8 列：reviewer 這次有寄 verdict 就不是「沒給 verdict」。

**F4（`settling` 淨額）：** recover 的 `settle([], [])` 在 `commitClaim` **之前**跑（`src/run-session.ts:1697-1700`），一般 settle 的審查步驟則在 `commitClaim` 迴圈（`:1338-1346`）之後。兩處的差別只在「`settling` 的輸入是否已移到 `read/`」。快照一律扣掉 `settling.message_ids`，所以同一個磁碟狀態在兩處推出同一列。走一遍：第一次 reviewer 喚醒零輸出（或唯一的檔被靜默拒收），崩潰在 `wake:ready` → resume：claim `output_ready` 進 `rec.ready` → `settling` = 它 → 審查 task 被扣掉，`reviewerUnread = 0` → 第 7 列 → W-10、W-11 寄提醒 1 → `commitClaim` 把 task 移到 `read/` → 迴圈看到 reviewer 有未讀提醒 → 喚醒。與沒中斷的那次相同（不中斷時：`commitClaim` 後審查步驟 → 第 7 列）。

**F5（只看這次審查的信）：** reviewer 的未讀若有不屬於 `reviewMailIds(pending_source)` 的信，不計入 `reviewerUnread`、不喚醒、不被 claim（§5.5c），並 `log("review-stray-mail", { ids })`。所以 `c` 只可能是處理這次審查 task／提醒的 claim；failure-only claim 不會產生（§5.5 的所有拒收都不寄 failure）。

審查步驟只在 `!this.endReason` 時跑（取消、`agent_failed` 已決定結局時不再動審查狀態）。reviewer 喚醒失敗到用盡：claim 是 `abandoned`（輸入留未讀）→ 第 5 列 → 不提醒；`settle` 照現有邏輯設 `agent_failed`（D-11）。

---

## 4. 寫入表

### 4.1 `counted` 的 key 格式

照 `state.verify_rejected`（`src/run-session.ts:1434,1455-1458`）：先把 key 寫進 state 再做外部動作，重播看到 key 就不再計數、不再改判。

| key | 何時記 | 意義 |
|---|---|---|
| `send-back:<verdict message id>` | `changes_requested` 且 `send_backs < 2` | 已退回；`send_backs` 已加 1 |
| `final:<verdict message id>` | `pass`、`fail`、或第 3 次 `changes_requested` | 已決定結局 |
| `nudge:<reviewer claim id>` | 這次 reviewer 喚醒沒有 verdict，`nudges < 2` | 已提醒；`nudges` 已加 1 |
| `nudge-cap:<reviewer claim id>` | 這次沒有 verdict，`nudges` 已是 2 | 已決定 `partial` |

message id 已含 attempt id（§4.4），所以兩輪內容相同的 reply 也是兩個 key。reopen 時 `counted = []`。

**F1：`counted` 是 `state.reviews` 去重的唯一依據。** 既有 `ReviewRecord` 沒有 id（`src/run-store.ts:278`、`src/attribution.ts:10-17`），所以不加 record id：`reviews` 只在「這次 `saveState` 新增 `send-back:<id>`／`final:<id>`」時加一筆，與 key 在同一次寫入；key 已在 `counted` → 不加。

### 4.2 依序的每一次持久寫入

所有 seam 用既有的 `fault()`。「結果相同」= §6 的比對項目全部相同。

**送審（實作者的 `done` 在 `settle` 通過契約、verify，且 `this.doneOutcome === "completed"`，位置 `src/run-session.ts:1383-1385` 之後）**

| # | 寫入 | seam | 在這之後崩潰 → resume |
|---|---|---|---|
| W-1 | 既有：verify 紀錄（`state.verify`，`:1337` 的 `saveState`）、`result.md`、`done-<n>.md`（`:1383-1384`，內容由 done 檔決定） | `review:verified`（verify 紀錄寫入後）、`review:result-written`（第一份報告後）、`review:segment-report-written`（第二份報告後） | done 仍在 outbox、`pending_source` 無 → 重跑契約；**verify 依 §5.12 重用已成功的紀錄**（同 source 且同 `diff_hash` 才重用，否則重跑）→ 走到 W-2。結果相同 |
| W-2 | `solo_review.pending_source = sourceIdOf(done)`，`saveState` | `review:pending` | **F6：** 在 `routeOutboxes` **之前**，`retirePendingSource()`（§5.12）找到 outbox 裡 `sourceIdOf === pending_source` 的檔並做 W-3；這封 done 因此不會再經過一般 done 准入（records 預算、契約、閘門、verify 都不跑）。接著第 4 列 → W-4。結果相同 |
| W-3 | `finishDone(done.file)` → `outbox/<impl>/read/`（既有函式，rename 保留 basename、mtime、內容，所以 `sourceIdOf` 不變）。接著將 outbox 裡其他 `type: done` 的檔逐一移到 `rejected/`（不寄 failure），`log("review-extra-done")` | `review:done-moved`、`review:extra-done-moved` | 第 4 列 `send` → W-4。結果相同 |
| W-4 | `deliverOnce(journal, "solo-review:" + pending_source, { from: "dispatcher", to: reviewer, type: "task", read_only: true, … })` | 既有 `route:intent`／`route:written`／`route:delivered`，之後 `review:sent` | `deliverOnce` 冪等；已送 → 第 5 列 `reviewing`。結果相同 |

送審時跳過 `crossRuntimeBlock`（D-04/D-12），維持 run 進行中，清除記憶體的 `openPrRequested`（只在 pass 重新取回）並將 `this.pendingDoneFile` 設回 `undefined`（done 已不在 outbox）。`pending_source` 在 `outbox/<impl>/` 與 `read/` 都找不到 → 第 1a 列（`stuck`），run 以 `idle` 結束，note 含 `review did not finish` 與 `done report missing`。`this.doneMessage`／`doneOutcome`／`doneNote`／`doneVerification`／`openPrRequested`／`dispatcherVerification` 都是記憶體欄位：結局時由 `rehydrateDone()` 從 `outbox/<impl>/read/` 裡 `sourceIdOf === pending_source` 的已准入檔重建（`doneContract` + `resolveDoneOutcome` 只用於呈現保存的完成報告，不能再跑准入或 verify；重建 `dispatcherVerification` 用 `state.verify` 裡 `source === pending_source` 的最後一筆，並恢復 `open_pr`），所以崩潰後不需要額外的暫存檔。

**reviewer 喚醒（`wake`，只在 `agent.name === solo_review.reviewer`）**

| # | 寫入 | seam | 在這之後崩潰 → resume |
|---|---|---|---|
| W-5a | 既有 `claimMessages`（`:828`，只 claim `reviewMailIds` 內的信，§5.5c），接著寫 `mail/claims/<claim id>.proposals.json`（§5.3，含 `base_stamp`、`live_at_base`，沒有 `settled`） | `review:baseline` | claim 仍 `claimed`、sidecar 沒有 `settled` → **在 `recoverRunMail` 之前**依 §5.1 還原或保留（W-R1）→ 再由 `recoverRunMail` 標 `abandoned`；輸入未讀，重做。結果相同 |
| W-5b | 既有 `beginAttempt`（`:961`），**緊接著** `parkOutbox(runDir, outboxDir(project, reviewer), att.id)` | 有檔才有既有 `park:moved` | 嘗試 `started` → `recoverRunMail` 標 failed 並 park 到**同一個** `att.id`；輸入未讀，重做。結果相同 |
| W-5c | 既有 `finishAttempt(att, "output_ready")`（`:1036`）→ `markOutputReady`（`:1068`）。runtime 的行程群組在 `invoke` resolve 前已確認結束（§4.6a） | `review:attempt-ready`（兩筆寫入之間）；`review:claim-ready`（之後） | 只完成第一筆：attempt `output_ready` 但 claim 仍 `claimed` → claim 被當成 `abandoned` 重做；§5.1 先 park 至原 attempt 再補標 failed。該 attempt 不會被選為 settle 的來源；輸入未讀走第 5 列。兩筆均完成：以該 claim 為 settling，補 W-5d／W-R1／W-R2 後路由。結果相同 |
| W-5d | settle 的 `guard.check(batch)` 之後、`wake:ready` 之前：把 guard 對提案的處置寫進 sidecar 的 `settled`（§5.3） | `review:settled` | claim `output_ready`、sidecar 有 `settled` → recover **不再還原**（guard 已決定，保留的就保留）。崩潰在 check 之後、寫 `settled` 之前 → 沒有 `settled` → W-R1 重做：check 已還原的部分比對後無差異；check 保留的（另一個 run 重疊）W-R1 同樣保留。結果相同 |

**消費 claim／attempt（F2、F4）**

| # | 寫入 | seam | 在這之後崩潰 → resume |
|---|---|---|---|
| W-C1 | 路由後 `commitClaim`，先標 committed，再逐封移到 read | 既有 `claim:marked`／`claim:moved` | `recoverRunMail` 補搬；§5.1 補 W-C2。判定依 inbox／journal，沒有 verdict 以 committed claim 走第 4a、5、7 或 8 列 |
| W-C2 | 將同一 claim 的成功 attempt 標 committed | `review:attempt-committed` | 不再拿此 attempt 路由；若還沒判定，依 W-C1 的相同 phase 接續 |

**recover 的提案回滾（F3，`recover()` 一開頭，`recoverRunMail` 之前）**

| # | 寫入 | seam | 在這之後崩潰 → resume |
|---|---|---|---|
| W-R1 | 對 reviewer 每個 `claimed`／`output_ready` 且 sidecar 沒有 `settled` 的 claim：`restoreProposals`（或保留，§5.1），被還原的現值先存 `violations/` | 既有 `keep()` 無 seam；每還原一個路徑 `review:restore-path` | claim 仍是 `claimed`／`output_ready`，`settled` 仍無 → 下一次 recover 再做 W-R1（比對現值與基準，已還原的路徑無差異，冪等）。**第二次中斷**也是同一列 |
| W-R2 | sidecar 寫 `settled: { by: "recover", … }` | `review:restored` | `settled` 已有 → 略過；`recoverRunMail` 照常把 claim 標 `abandoned`／回報 `ready`。結果相同 |

**判定（`settle` 末段的審查步驟，`phase.kind === "judge"`）**

| # | 寫入 | seam | 在這之後崩潰 → resume |
|---|---|---|---|
| W-6 | `changes_requested` 且 `send_backs < 2`：**一次** `saveState`：`counted += send-back:<id>`、`send_backs += 1`、`reviews` 加一筆（只在這次新增 key 時，§4.1 F1）、刪 `pending_source`、`keep_session = true` | `review:judged` | 第 1 列 `none`；reply 仍未讀在實作者 inbox → 喚醒實作者，帶 session。結果相同 |
| W-7 | `pass`／`fail`／第 3 次 `changes_requested`：**一次** `saveState`：`counted += final:<id>`、`reviews` 加一筆（同上） | `review:judged` | 第 2 列 `finalize` → W-8、W-9。結果相同 |
| W-8 | 把 verdict reply 從實作者 inbox 移到 `read/`（`finishDone(reply.file)`；同一個 rename） | `review:reply-read` | 第 2 列 `finalize`（reply 已在 `read/`，略過移動）→ W-9。結果相同 |
| W-9 | 設結局：`pass` → `rehydrateDone()`，`endReason = "done"`；其他 → `doneOutcome = "partial"`、note 含 `changes_requested`／`fail`，第 3 次 `changes_requested` 時把 reply 本文接到 `result.md`（`atomicWrite`，內容由 `done-<n>.md` + reply 決定，重寫相同）。刪 `pending_source`（記憶體；由下面的結束 `saveState` 寫下） | `review:terminal-report`（僅在重寫結果報告後） | 結束前崩潰：`pending_source` 仍在 → `finalize` → 重做 W-9。結果相同 |
| W-9a | 既有 `finishLead`（`:1806`）：lead worktree 的收尾 commit（`finishLeadBranch`）或 checkout 的 commit（`finishCheckoutBranch`）。**F7：** 有 reviewer 的終局 key 時依 §5.13 帶本段 Git trailer 校驗 closing commit | `review:lead-committed`（只在有 `solo_review` 的 run） | `pending_source` 仍在 → `finalize` → W-9 → W-9a：判斷式成立 → **不再 commit**，從現在的 tip 算出同一個 `ResultBranch`（branch、head、base、files）。結果相同（head 相同、commit 數相同） |
| W-9b | 既有結束 `saveState`（`end_reason`、`result_branch`）→ `run:ended`（`:1816`） | 既有 `run:ended` | run 已結束：**CLI** `resume` 印出已存的結果並以同一個 exit code 結束（`src/cli.ts:443-449`），不再呼叫 `runTeam`。結果相同 |

**沒有 verdict（`phase.kind === "nudge"` 或 `nudge-cap`）**

| # | 寫入 | seam | 在這之後崩潰 → resume |
|---|---|---|---|
| W-10 | `nudges < 2`：一次 `saveState`：`counted += nudge:<claim id>`、`nudges += 1` | `review:nudge-counted` | 第 4a 列 → 只重做 W-11。結果相同 |
| W-11 | `deliverOnce(journal, "solo-review-nudge:" + pending_source + ":" + nudges, { from: "dispatcher", to: reviewer, type: "task", read_only: true, … })` | 既有 `route:*`，之後 `review:nudge-sent` | 未標 delivered → 第 4a 列補 journal；已標 delivered 且有未讀 → 第 5 列。結果相同 |
| W-10' | `nudges >= 2`：一次 `saveState`：`counted += nudge-cap:<claim id>` | `review:judged` | 第 2 列 `finalize` → W-9（`partial`，note 含 `verdict`，沒有 reply 可移）。結果相同 |

**實作者被退回後的喚醒**：`keep_session` 在 `:1035` 的 `if (result.ok)` 裡確認喚醒成功；對處理 `send-back:<id>` 的 correction claim，在消費該 claim 後才把清旗標落盤（§5.7）。崩潰在消費前 → redo 仍帶 session（D-17）。

### 4.3 reviewer outbox 何時 park（決定 P-1）

**採用：`beginAttempt` 之後立刻 park，歸到這次的 attempt id。** 理由：

1. `beginAttempt` 之前沒有 attempt id；用「上一次」的 id 在第 1 次嘗試不存在。
2. 崩潰在 `beginAttempt` 與 park 之間：`recoverRunMail` 對 `started` 的嘗試做的就是 `parkOutbox(..., a.id)`（`src/message-store.ts:394-398`），目的地相同。兩條路收斂到同一個資料夾，不需要第二種命名。
3. 不改 `parkOutbox` 簽名，不在 `attempts/` 下加新的命名（`nextAttemptNumber` 的 regex `src/message-store.ts:337` 不受影響）。

被 park 的檔與這次嘗試失敗時自己的輸出會在同一個 `mail/attempts/<att.id>/outbox/`；只影響診斷，不影響路由（`attempts/` 裡的檔永遠不路由）。為了可診斷，park 到東西時寫 `log("review-outbox-parked", { attempt, files })`。

**捨棄：** 在 `beginAttempt` 前 park 到 `<attempt>-start` 標記——要多一種名字並說明它不佔號碼，且崩潰路徑會分成兩個目的地。

只對 reviewer、只在有 `solo_review` 的 run 做：實作者與所有其他 run 不變（逐位元組）。

**P-1 只處理 park 之前就在的檔。** park 之後才寫出的檔，由 §4.6 的「前一個寫入者已停止」處理。

### 4.4 attempt id 怎麼進 reviewer reply 的 source id

`routeOutboxes(project, routing?, review?)` 新增第三個選用參數：

```ts
export interface ReviewRouting {
  reviewer: string;
  implementer: string;
  /** The reviewer's attempt whose output is being routed; undefined = no reviewer attempt finished. */
  attemptId: string | undefined;
}
```

在 `src/mailbox.ts:356`：

```ts
// For reviewer files, use metadata and bytes from the same no-follow file descriptor.
const base = sourceIdOf(sender.name, file);
const source = review && sender.name === review.reviewer && review.attemptId ? `${base}@${review.attemptId}` : base;
```

message id 仍是 `deterministicId(source, to)`；`review` 沒傳（所有非審查的 run）時 `source === sourceIdOf(...)`，id 逐位元組不變。

`attemptId` 的來源（F2 修訂，取代「最新一筆 `output_ready`」）：**綁定到這次 settle 的 reviewer claim**。`reviewerAttemptForRouting(attempts, settling)` = `settling` claim（§3.1）底下 `claim_id === settling.id`、`status === "output_ready"` 的 attempt 中 `n` 最大者。`settling` 在一般 settle 是 `claims.get(reviewer)`，在 recover 是 `rec.ready` 裡的 reviewer claim。另加輸入綁定：`settling.message_ids` 必須與 `reviewMailIds(pending_source)` 有交集。下列任一情況，reviewer outbox 的檔一律 `reject(reason, false)`（不寄 failure），reason `written outside a reviewer wake`：沒有 `settling`、`settling` 底下沒有 `output_ready` attempt、輸入不交集、或 `pending_source` 無。舊的、沒被 commit 的 `output_ready` attempt（W-5c 崩潰、或 recover 從未 commit attempt，`src/run-session.ts:1697-1700`）因為不屬於 `settling`，不會被拿來蓋章。恢復與一般 settle 都依 §5.1 完成同一 attempt 的 `committed` 寫入。

**F1：verdict 跟著信走。** `DeliverInput` 加選用 `verdict?: Verdict`；`deliver`／`deliveredMeta`（`src/mailbox.ts:123-138,186-201`）在有值時才寫 `verdict`（與 `tier`、`playbook` 同一個條件展開寫法）。只有 §5.5 的 reviewer 路徑會傳它，所以其他所有信的位元組不變。重播時 `deliverOnce` 用同一個 `input` 寫出同一份檔（含 `verdict`），judge 步驟從**磁碟上**的信讀 verdict，不靠 `RouteResult.delivered`（重播時不出現，事實 4）。

### 4.5 `deliverOnce` 的 source key

| 信 | source key | to |
|---|---|---|
| 審查 task | `solo-review:<pending_source>` | reviewer |
| 提醒 n（1 或 2） | `solo-review-nudge:<pending_source>:<n>` | reviewer |
| 退回 | **不另寄**：reviewer 的 reply 本身由 `routeOutboxes` 投遞到實作者 inbox（D-08「review 內文寄給實作者」） | — |

退回不另寄信是本計畫的決定：reply 已經在實作者的 inbox，再包一封會讓實作者一次喚醒讀兩封同內容的信，也多一個崩潰邊界。

### 4.6 attempt 的來源（F2）

**(a) 前一個寫入者在下一次 `beginAttempt` 前的行程群組檢查。** 三個 adapter 都經同一個 `runInvocation`（`src/adapters/index.ts:2` import，`src/process-runner.ts:177-284`）：

- 子行程用 `detached: true` 開在自己的行程群組（`:185`）。
- 任何結束路徑（正常 `close`、`exit` 後 `settleWait`、逾時、取消、spawn 錯誤）都先進 `finish()`，第一件事是 `killGroup("SIGKILL")`（`:201-206`）。它送 `kill(-pgid)`，也送給取樣看過、還在行程表裡的子孫（`killTree`，`:144-152`）。之後才 resolve。
- `runWithFallback` 逐一 `await o.invoke(...)`（`src/fallback.ts:232-234`）。下一個候選或重試要等上一個 resolve，所以下一次 `beginAttempt`（`src/run-session.ts:961`，在 `invoke` 回呼裡）一定在上一次 `finish()` 之後。

現行 `kill()` 回傳只表示訊號已送出。只對 reviewer 啟用 `WakeInput.waitForGroupExit`，由 `src/adapters/index.ts:20-35` 傳給 runner。送完 SIGKILL 後，等待已 spawn 的直屬 child 之 exit 或 close，且每 10 ms 查 `process.kill(-pid, 0)` 直到 `ESRCH`。只把從未取得 PID 的 spawn 錯誤視為無行程。EPERM／其他未知錯誤視為仍可能存活，上限沿用 `killGraceMs`（預設 5000 ms）。成功才 resolve；超限回 `lingering: true`，`wake` 在寫 session／計數／`finishAttempt` 前轉成 `ok:false, kind:"config"`，保留取消狀態。既有 `nextStep` 對 config 立即停止 retry／fallback（`src/fallback.ts:115-117,232-239`）；照失敗路徑 park 並記 `review-writer-not-quiescent`。Claude Code 的 `claude -p`（`src/adapters/claude.ts:84-104`）、Codex 的 `codex exec`（`src/adapters/codex.ts:85-91`）與 Cursor 的 `agent -p`（`src/adapters/cursor.ts:142-154`） 都透過同一個 `realInvoker` switch 與 runner；各 adapter 的 parser 只在此 runner 交回結果，adapter 自身無第二條 spawn 路徑（`src/adapters/{index,claude,codex,cursor}.ts`）。不改非 reviewer 的 runner 路徑。

**決定 P-2：重用既有 attempt id 作為回信的傳輸標記。** 三個 runtime 都無法證明提早 `setsid`／double-fork 且未被 `killTree` 取樣看見的寫入者已離開，也無法靠 dispatcher 的 exit hook 涵蓋 dispatcher 收到 SIGKILL 之後的 resume（`src/process-runner.ts:109,144-152,185`）。因此每次 invoke 在 **本次 user prompt** 末尾提供本次的 YAML `reply_to: "<review_input_id>@<att.id>"`，由 reviewer 在既有 `reply_to` 欄原樣帶回；每次 retry／fallback／redo 都重產提示，不沿用之前的提示或草稿標記。路由要求該值與本次 claim 的最後一封審查輸入 id 及 attempt id 完全相同，缺失、重複鍵或不同值均靜默拒收。這是 v5 reviewer outbox 專用的 transport 值。投遞前還原成一般 `reply_to: <review_input_id>`，不用新 YAML 欄位，不把 attempt 標記存進 inbox、`state` 或新檔。D-03 的回信類型、收件人、verdict 及數量不變。這能區分遲到舊稿，無法驗證一個能探知新 attempt id、刻意偽造標記的同 UID 行程。模型漏帶或用舊值走 D-11 提醒，不會以舊 verdict 收尾。單靠 park、mtime 或群組輪詢會把群組外舊稿當成有效輸出，故捨棄；每次喚醒的 outbox 依任務範圍排除。

**走一遍晚到檔。** a1 失敗 → runner 等可見群組退出 → park 到 a1 → a2 `beginAttempt`→ park → 模擬逃離群組的 a1 在共享 outbox 補寫 `pass`（標記 a1），刻意排在 a2 的 `fail`（標記 a2）之前。a1 在入口遭拒，尚未搶到 journal 的第一封，a2 的 `fail` 正常投遞。resume 時遇到 dispatcher SIGKILL 前開始的 a1 同樣以舊標記拒收。Slice 3 單元測 runner 的直屬行程與群組退出、探測上限，使用現有 runner 測試慣例與可注入的群組探測／時鐘；Slice 4 假 invoker 在第二次 park 後才寫 a1，把兩檔 mtime 明確設成遞增；Slice 6 加 dispatcher 中斷／resume 路徑。

---

## 5. 整合點

### 5.1 `recover()`（`src/run-session.ts:1666`）

不另寫流程。只在有 `solo_review` 的 run 加三件事：

1. **`recoverRunMail` 之前（F3，W-R1／W-R2）：** `listClaims(runDir)`（§5.2）裡 `agent === reviewer`、`status ∈ {claimed, output_ready}`，的 claim，逐一處理。先做唯讀 worktree 還原（不受 sidecar 狀態影響），再對有效且沒有 `settled` 的 sidecar 做以下步驟：
   - `other = sidecar.live_at_base ∪ otherLiveRuns() ∪ runsStartedAfter(project.paths.runs, sidecar.base_stamp, runId)`。沿用原批次的三方聯集（`src/run-session.ts:405-412`、`src/guard.ts:81-91,185-188`）。reviewer 批次正常處理與 recovery 使用同一判斷：時間戳相等也保留，取樣失敗或觀察不到原本可列舉的 run 目錄也保留；call 的 foreign prefixes 沿用 `otherCallPrefixes` 的既有例外（`src/guard.ts:292-299`）。刪或覆寫每個路徑前重查。
   - `other` 非空 → 與基準不同的路徑**一律保留**（不刪、不寫回），`log("review-proposal-kept", { claim, paths, other })`。
   - `other` 為空 → `guard.restoreProposals(sidecar, [reviewer])`。
   - 最後寫 `settled`。

   claim 在這之前**不改狀態**，所以還原途中再崩潰，下次 recover 仍找得到它（修正 F3 第二個缺口：今天 `recoverRunMail` 先把 `claimed` 改成 `abandoned`，`src/message-store.ts:409-412`）。sidecar 不存在 → 這次喚醒還沒 invoke（W-5a 保證：基準先於 invoke），`log("review-baseline-missing", { claim })`。
2. 既有 `settle([], [])` 加上同一個審查步驟（§3），以 `rec.ready` 的 reviewer claim 當 `settling`，所以 `send`／`judge`／`nudge`／`finalize` 的重做自然發生。
3. 恢復和一般路徑都先路由，再依既有順序 W-C1 `commitClaim` → W-C2 `finishAttempt(..., "committed")`。recover 跑完 `recoverRunMail` 後把 reviewer **已 committed** 的 claim 遺留的同 claim `output_ready` attempt 補標 `committed`。對 reviewer **已 abandoned** 的 claim，把其 `output_ready` attempt 的共享 outbox 依 W-5c park 到該 attempt，再標 failed；此動作在 settle 前且尚未啟動新 writer。只處理與本 reviewer claim 綁定的 attempt。另對自然失敗／取消，保留 reviewer claim 為 `claimed` 直到唯讀與提案 rollback 完成，才 `abandonClaim`；該 claim 不當 `settling` 或成功 claim。沒有 reviewer 的 run 照舊。

### 5.2 `recoverRunMail` 與 claims 目錄

`<claim id>.proposals.json` 也以 `.json` 結尾。現有兩個列舉者（`recoverRunMail` `src/message-store.ts:400-410`、`previousClaim` `:226-237`）會 `JSON.parse` 它；沒有 `status`／`agent` 所以今天已被略過，但這是巧合。兩處加明確過濾 `!f.endsWith(".proposals.json")`。新增 `listClaims(runDir): ClaimRecord[]`（同樣過濾，給 §5.1 第 1 步用）。沒有 reviewer 的 run 沒有這種檔，行為不變。Slice 6 可先沿用 `previousClaim` 找最新 claim，並用既有 `listAttempts`／`loadClaim(attempt.claim_id)` 補退役。`src/redo.ts:163` 只讀指定的 `<id>.json`，不受影響。

### 5.3 guard 與提案基準（D-15，fact 8）

**檔案格式**（`atomicWrite`）：

```json
{
  "version": 1,
  "root": "<proposalsDir(project)>",
  "base_stamp": "<runStamp() at capture>",
  "live_at_base": ["<other live run ids at capture>"],
  "files": { "<path relative to root>": { "sha256": "<hex>", "b64": "<content>" } },
  "settled": { "by": "check" | "recover", "at": "<iso>", "restored": ["<rel>"], "removed": ["<rel>"], "kept": ["<rel>"], "other": ["<run id>"] }
}
```

`settled` 是 F3 要求的「guard 決定時寫下的逐路徑處置」。它在一般 settle 由 `guard.check(batch)` 之後寫（W-5d）。`check()` 回傳的 `Violation[]` 與 `takeUnattributed()` 已足以算出 `restored`／`removed`／`kept`：settle 先把 `takeUnattributed()` 的結果存在區域變數，再用於既有的 `say`／`log` 與 sidecar，不改 guard 的介面語意。`base_stamp`／`live_at_base` 讓 replay 用**原批次**的重疊範圍判斷，不只看 recover 當下的鎖：A 擷取後 B 開始、B 在 A resume 前結束，`runsStartedAfter(base_stamp)` 仍會列出 B → 保留。讀 sidecar 用 zod 驗證：`version !== 1` 或格式不符 → 當作「無法判斷」→ 保留（不刪）並 `log("review-baseline-invalid", { claim, file, error })`。原則是「有疑慮就保留並記錄，絕不刪」。

**決定 G-1（lead 確認保留原始 bytes）：** Shape 寫「path → sha256」。只有雜湊可以發現改動、可以刪掉新增的檔，但**無法還原被改或被刪的既有提案**，D-15 在崩潰情況下仍有缺口。所以每個項目多存原內容（`b64`）。提案是小型 markdown，guard 今天已把整棵樹讀進記憶體（`readTree`，`src/guard.ts:148`），量級相同。捨棄：只存雜湊並在無法還原時寫 note——留下 D-15 的缺口。

**sidecar 驗證與寫入安全。** 用 `readRegularFileNoFollow` 讀取，驗證 `root` 等於本次由 config 解出的 root，不能把 sidecar 內 root 當作權限來源。驗證 `base_stamp`、run id、各 disposition 列表、正規相對路徑（拒絕絕對路徑、空元件、`.`、`..`），以及 canonical base64 的 bytes SHA-256 符合記錄。由 retained root 向下以 lstat 驗證路徑，遇 symlink、目錄／檔型不符或 I/O 不確定，保留並指出路徑；不遞迴刪除。普通檔內容寫回用 `atomicWrite`。單次正常／復原都用同一還原操作；只由本 reviewer 的 proposal violation 留 `violations/` 及 log，避免 guard 的普通直寄 failure 在 crash replay 時改變 inbox 或喚醒實作者（其他 guard 路徑照舊）。如果在移除或覆寫前崩潰，下一次可以多留一份 forensic copy，信件和結局仍相同。

**ProtectedGuard 新增：**

- `proposalsBaseline(): { base_stamp, live_at_base, files }`：回傳同一個 `guard.rebase()` 的樹及批次資訊（W-5a）；不重新取樣另一份較晚的基準。
- `restoreProposals(baseline, suspects): Violation[]`：比對目前樹與基準，新增的刪掉、改過或刪掉的寫回，現值先用既有 `keep()` 存到 `violations/`。沿用 `insideRoot` 的 containment（`src/guard.ts:422-429`），但不使用會移除路徑上 symlink 的 `realDirs`。
- 一般 `check()`：本批 `running` 含 `project.reviewer` 時，`checkSoloProposals` 改為「任何改動都還原」（不套 own-prefix 例外）。**例外維持：** `other.length > 0`（另一個 live run）時照現有規則保留並記 unattributed（決議 `guard-unattributable-cross-run`）；理由見 Risks。
- 只有實作者在跑的批次：維持 spec 30，不動。

`readOnlyPolicy` 本來就不把提案目錄給 reviewer（OS 沙箱擋），guard 是事後保險（Cursor、沙箱不可用時）。

### 5.4 `revertReadOnly`（`src/run-session.ts:564`）

沿用還原器；reviewer crash rollback 必須在 W-R2 落盤前、claim 退役前完成。reviewer 的審查 task 與提醒都帶 `read_only: true` → `wakeIsReadOnly`（`:835`）→ claim 帶 `head`/`dirty` → settle 在 `wake:ready` 之後還原（`:1252-1255`），recover 時重用 `undoReadOnly`（`:1683-1692`）並提前到 W-R1，其他 agent 的順序不動。D-14 擋掉 shared，所以 `!ws` 分支不會發生在 reviewer 身上。checkout 模式下 `plan.mode` 仍是 `worktree`（`src/run-session.ts:296,302-303` 只在 state 記 `checkout`），成員有自己的 worktree——**node-engineer 在 Slice 4 用一個 checkout 測試確認**，若不成立回報（不要猜）。

### 5.5 mailbox 過濾（`src/mailbox.ts` `routeOutboxes`）

**(a) 單一路徑（F5）。** 有 `review` 參數且 `sender.name === review.reviewer` 時，`routeOutboxes` 在普通每檔讀取／拒收邏輯之前改走 `routeReviewerFile(project, journal, review, file, res)`，然後 `continue`。這個檔不會碰到任何既有的拒收點：parse 失敗（`src/mailbox.ts:374-378`）、run_id、type、verdict 驗證（`:390-399`）、標題閘門與格式計數（`:504-538`）、重複掃描（`:540-560`）、`reject:`／`dup:` failure 信。`routeReviewerFile` 的出口全部在下表，**所有出口都只留下拒收診斷**（D-11：failure 會讓下一次喚醒可寫，也會產生不屬於這次審查的 claim）：

| 順序 | 檢查 | 不通過 → |
|---|---|---|
| 1 | `parseRaw` 成功 | 移到 `rejected/`，reason `unparseable` |
| 2 | `run_id` 缺或等於本 run | 移到 `rejected/` |
| 3 | 綁定（§4.4）：有 `pending_source`、有 `settling`、`settling` 底下有 `output_ready` attempt、輸入交集 | 移到 `rejected/`，reason `written outside a reviewer wake` |
| 3a | 從同一份已讀取、no-follow 的 regular-file bytes 解析唯一 `reply_to`，精確符合本次輸入 id 與 attempt id | 移到 `rejected/`，reason `missing or stale reviewer reply_to`；不建立 journal intent |
| 4 | `classifyReviewerMail`（純函式）：`type: reply`、`to` 剛好是 `[implementer]`、`verdict` 是三者之一 | 移到 `rejected/`，reason 說明哪一項 |
| 5 | 這個 attempt 還沒有被放行過的信（b） | 移到 `rejected/`，reason `second reply in attempt <id>` |
| 6 | 通過 | `deliverOnce(journal, \`${sourceIdOf}@${attemptId}\`, { from: reviewer, to: implementer, type: "reply", subject, body, thread, reply_to, verdict })` → 移到 `sent/`（`route:source-done`、`route:moved` 照舊） |

拒收出口填 `res.rejected`，沿用 `rejected` log／終端訊息。必備標題缺少時**只加 warning**：body 前加既有 `formatWarning`（`src/mailbox.ts:577`），不計 `formatRejections`、不擋，因為 verdict 才是判定依據。**沒有重複掃描**：source 已含 attempt id（§4.4），新一輪內容相同的 reply 不會被當成舊信的重複。

**(b) 同一 attempt 只放行一封（F5，可跨崩潰）。** 「已放行」的唯一依據是 route journal（既有的持久紀錄）。`RouteJournal` 加唯讀方法 `hasSourceSuffix(suffix: string, to: string): boolean`，掃描建構時從 `journal.jsonl` 載入的 `entries`（`src/message-store.ts:50`）：有任一 entry 的 source 以 `@<attemptId>` 結尾、且 `to === implementer`，就表示已放行。第一封在 `deliverOnce` 的 `journal.intent` 就寫進 journal（`route:intent` 之前），所以第一封的 `route:moved` 之後崩潰，resume 時第二封會在第 5 步被拒。第一封自己重播時，`journal.get(source)` 已有，視為重播，不算「第二封」。這取代原本每次呼叫一個的 `alreadyAccepted`。接受時將 `thread` 和 `reply_to` 都釘到該次 claim 中實際喚醒它的 task／提醒（取最後一封，thread 沿用送審 task 的 root）。來源使用當次 prompt 提供的 token，投遞沿用原始 logical id。提醒的 thread 指向本次送審 task 並可由 journal 找回。判定候選信要驗證 route journal 和此 thread 屬於當前 `pending_source`；跨段或越權來源留在診斷，不能用任意 unread verdict 收尾。Partially appended journal 尾列沿用 `src/message-store.ts:109-125` 的換行隔開與 replay。

**(c) reviewer 只為這次審查被喚醒（F5）。** 走一遍：parse／verdict 不合法 → rejected，不派生 failure。若磁碟已有 stray failure，把它排除在 eligibility、wake batch 與 claim 淨額之外，只記診斷。沒有合格回信的成功 claim 走第 7／8 列；若已在 `route:moved` 寫成第一封，resume 看同 attempt 的 intent 拒絕第二封，第一封繼續走第 3 列。跨 attempt 同本文可各收一封。 `pendingAgents`（`:798`）：reviewer 只在 `pending_source` 有值，且它的未讀信與 `reviewMailIds(pending_source)` 有交集時才被選。`wake` 的 `pickMessages` 結果對 reviewer 只保留這些 id，其他信留在未讀並 `log("review-stray-mail")`。這些信都是 dispatcher 寄的 `read_only: true` task，所以 `wakeIsReadOnly`（`src/playbook.ts:40-48`，要求**每一封**都是唯讀 task）一定成立，reviewer 每次喚醒都套 `readOnlyPolicy`。

### 5.6 `soloReviewProject`（`src/solo.ts`）

```ts
export function soloReviewProject(project: ResolvedProject, implementer: string, reviewer: string, hints?: { globalAgents?: string[] }): ResolvedProject
```

= `soloProject(project, implementer, hints)`，再把 `agents[reviewer]` 設成 `{ ...r, canMessage: [implementer], canAskUser: false, canEditAgentMd: false }`，並加 `reviewer: reviewer`（`ResolvedProject` 新選用欄位，只有這裡設）。reviewer 不是成員：同 `soloProject` 的 `ConfigError` 句子（`src/solo.ts:11-13`）。`onlyAgents(project, [impl, reviewer])` 給 preflight。

### 5.7 session 保留（D-17，`wake`）

只在 `state.solo_review && agent.name === project.lead`：

- `:883-887`：`keep_session` 為真時整段 `if (agent.resume) {...}` 跳過（不 `dropAgentSessions`、不 `retainSessionsForMail`）。
- `:964`：`sessionId` 條件加上 `|| keep_session`；不看 `agent.resume`。
- `:994-997`：`result.ok && result.sessionId` 就寫 `state.sessions[sessionKey]` 與 `session_mail`，不看 `agent.resume`。
- `result.ok` 之後（`:1035`）可判定這是成功的 correction。只有當 claim 處理的是本段最後一個 `send-back:<id>`，且已 committed 並完成搬信，才清旗標並獨立儲存（`review:correction-consumed`）。resume 依同一 proof 補清；若 claim 仍 claimed，維持旗標，redo 帶原 session。應在同一 settle 的任何新審查判定之前清理，避免清到下一次退回的旗標。

reviewer 的 session 維持現況（新 task 就丟），不設 `keep_session`。

### 5.8 reviewer 的 prompt（`src/prompt.ts`）

- `buildSystemPrompt`（`:379-380`）：`project.solo && project.reviewer === agent.name` → `buildReviewerSystemPrompt(project, agent)`（新）；其他 solo 仍是 `buildSoloSystemPrompt`，逐位元組不變。內容：只能寄一封 `type: reply`、`to: <implementer>`、帶 `verdict` 的信；不能寄 `done`／`ask`；工作區唯讀；提案區不可寫。每次實際 invoke 在 user prompt 提供當前 `reply_to` 傳輸值（§4.6）；一般 user task 或舊草稿不提供有效標記。
- `<user_task>`：`userTaskBlock`（`:552-560`）不改。它本來就只給非 lead；solo run 沒有 reviewer 時沒有非 lead 被喚醒，所以沒有 reviewer 的 run 不受影響；有 `solo_review` 時 reviewer 的每次喚醒（審查 task 與提醒）都會帶上 `<user_task>`。審查 task 與提醒的本文**不**自己內嵌 `<user_task>`（避免 `:555` 的「信裡已有」判斷把它關掉後再重複）。
- 審查 task 本文：`## Goal`（審查這次 done）、`## Acceptance criteria`（回一封帶 verdict 的 reply）、`## Scope`（唯讀；`base_sha`..你的工作區快照）、`## Upstream`（`pending_source`），附 `done-<n>.md` 全文。

### 5.9 結局與 `pending_source`（D-13）

`run()` 結束段（`src/run-session.ts:1799` 起），`endOutcome` 之後：`state.solo_review?.pending_source` 仍在且 `endReason ∈ {max_rounds, agent_failed, cancelled, idle}` → `outcome_note` 後接 ` The review did not finish.`（測試斷言 `review did not finish`）。`result.md` 已在 W-1 寫成這封 done 的報告，不再寫。outcome 照 `endOutcome`：`max_rounds`/`idle` → `partial`，`agent_failed` → `failed`，`cancelled` → `cancelled`。`pending_source` **保留**（`resume` 從送審接續，D-11）。

`max_rounds`：送審與修正都經 `wake`，`state.rounds` 本來就加（`:959`），D-13 自然成立。

### 5.10 `Reviewed-by`（D-16）

`finishLead`（`:1564`）：有 `solo_review` 時 `reviews: reviewsInSegment(state.reviews ?? [], state.reopened?.at(-1)?.at ?? "")`；沒有時傳原本的 `state.reviews`（逐位元組）。

### 5.11 `status.ts` 與 `web/src/types.ts`

`RunReport`（`src/status.ts` 約 190 起）與 web 的同名型別加：

```ts
/** spec 31: only on a solo run with a reviewer; absent otherwise (status --json unchanged). */
review?: { reviewer: string; state: "waiting" | "reviewing" | "pass" | "changes_requested" | "fail" | "no_verdict"; send_backs: number; nudges: number };
```

`state` 的值域改為 `"waiting" | "reviewing" | "pass" | "changes_requested" | "fail" | "no_verdict"`（F10：補上第一次送審前的預設值）。依序取第一個成立的：

1. 本段 `counted` 有 `nudge-cap:` → `no_verdict`。即使 W-10′ 已存而 ended 未存，也優先於 `pending_source` 和較早的 verdict。
2. `pending_source` 有值 → `reviewing`。
3. `reviewsInSegment` 最後一筆的 verdict。
4. 都沒有（本段還沒送過審）→ `waiting`。

用條件展開（`...(s.solo_review ? { review: … } : {})`），沒有 reviewer 時鍵不存在。文字輸出在輪次那一行後面加 `review: <name> (<state>)`。`web/src/client/view.ts`、`ProjectView.tsx` 是 frontend 的範圍（Slice 8b）：在 `view.ts` 新增純函式 `reviewLine(run): string | undefined`，由 `test/web-review-line.test.ts`（新檔）測。

### 5.12 已提交 done 的接續與 verify 重用（F6）

- **`retirePendingSource()`**（`settle` 中 `wake:ready` 之後、`routeOutboxes` 之前；W-2 之後同一個 settle 也呼叫一次）。只在 `pending_source` 有值時做事：
  - 在 `outbox/<impl>/` 找 `sourceIdOf === pending_source` 的檔 → `finishDone`（W-3）。
  - 同一個 outbox 裡其他 `type: done` 的檔 → 移到 `rejected/`，不寄 failure（實作者在審查中不會被喚醒），並 `log("review-extra-done", { files })`。
  - 兩處都找不到 → `sourceMissing`（第 1a 列）。

  所以 records 預算等一般 done 准入，不會碰到已送審的 done。
- **verify 重用**（`verifyDone`，`src/run-session.ts:1412-1430`，只在有 `solo_review` 的 run）：先算 `diffHash`（`workingTreeHash`，`:1417`，即 spec 28 存進 `diff_hash` 的同一個值）。若 `state.verify` 最後一筆 `source === sourceIdOf(done)` 的紀錄 `passed === true`，且 `diff_hash === diffHash`（兩邊都有值），就不跑命令，直接回傳既有 `{ kind: "passed", record, cwd }`（同 `src/run-session.ts:1428-1430`），不追加一筆，並 `log("verify-reused", { source, diff_hash })`。若設定變更造成命令名稱或順序不同則重跑；既有記錄沒有完整命令設定簽章，同名命令內容變更的取捨見 §12。其餘情況照常跑（包括 `diff_hash` 缺：無法證明樹相同）。只有成功紀錄會被重用，失敗紀錄照 spec 27/28 既有計數處理。沒有 reviewer 的 run 不變。

### 5.13 收尾 commit 的持久判斷式（F7）

只在 W-9 的 reviewer 結局（`final:<mail id>` 或 `nudge-cap:<claim id>`）用專屬 Git trailer `Lyceum-Review-Finalization: <run id>/<segment>/<decision key>`，`segment = (state.reopened?.length ?? 0) + 1`。從持久 key 算出 marker 並傳給 `finishLead`，與 `Reviewed-by` 一起寫入同一個 closing commit。沿用既有 ASCII id 檢查和 Git 參數陣列；從 HEAD 的 trailer 解析 exact key/value，禁止只做訊息 substring 比較。捨棄用主旨／訊息相等，會把不同段的相同報告或人工同名 commit 當成同一步。

`src/worktree.ts` 在 `finishLeadBranch` 加選用 marker（現有 caller 不傳）。先以既有 pinned git 檢查 workspace／分支；當且僅當 HEAD 已有相符 trailer 且 index/worktree 均乾淨，跳過 `commitWorkspace` 和 clean-ahead 的空 commit（`src/worktree.ts:1151-1158`），走同一段 branch／head／base／files／patch 計算。marker 相同但工作樹又變髒，或預期分支被換掉，停止該次收尾並在 log／終端指出分支與 HEAD。將這個明確的 conflict 例外傳出現有 `finishLead` 的 catch，在 ended save 前停止；保留待收尾 run，避免把新變更併進已審查結果。不同 marker 視為另一段，依原規則收尾。乾淨且 HEAD 等於 base 的段原本就不 commit，仍按原規則。checkout 繼續用 `finishCheckoutBranch` 的 HEAD 分支檢查和 index 無變更即不 commit（`src/worktree.ts:1209-1225`），已 commit 的 checkout 用同樣的 marker 與髒樹檢查。

`review:lead-committed` 放在分支／patch 完成、任何 ended state 寫入之前，且在既有 `finishLead` 的 catch **外**。在 Git commit 原子完成、patch 尚未寫時崩潰，同一條件會略過 commit 並重建 patch。既有 open-PR 路徑仍先存 ended state 再做網路動作；這個 seam 不重送 PR。Slice 4 測一般收尾器同 marker 重入與不同段各自收尾；Slice 6 用 lead worktree 和 checkout 各注入一次 seam，比對 crash 時的 tip、resume 的 `result_branch.head`、commit 數與 patch。

## 6. 崩潰掃描測試輔助

**檔案：** `test/helpers/review-sweep.ts`（不是 `*.test.ts`，不會被 vitest 單獨跑）。建在 `test/verify.test.ts` 的崩潰＋`runTeam({ resume: loadRunState(runDir) })` 模式與 `test/solo-run.test.ts` 的 `makeEnv()`、`initGitRepo`、假 invoker 之上。

```ts
export interface ReviewScript {
  name: string;
  /** k-th done the implementer sends (0-based), chosen by how many reviewer replies it has seen (inbox + read/). */
  done: (k: number) => { outcome: "completed" | "partial"; body: string };
  /** k-th review the reviewer handles, chosen by how many dispatcher tasks it has seen (inbox + read/). null = write no mail. */
  verdict: (k: number) => { verdict: "pass" | "changes_requested" | "fail"; body: string } | null;
}
export interface RunSnapshot {
  outcome: string; exitCode: number; endReason: string;
  reviews: string[];            // verdicts in order
  sendBacks: number; nudges: number;
  counted: string[];            // key + normalised message or claim id
  pendingSource: boolean;
  resultMd: string;             // normalised
  outcomeNote: string;          // normalised; compared (F8)
  resultBranch?: { files: number; commits: number; headIsTip: boolean };
  /** F8: every mail, as a list (cardinality kept), per agent and folder, in journal order. */
  mail: Record<string, MailView[]>;
}
export interface MailView {
  box: "unread" | "read" | "pending";
  id: string;          // logical id, e.g. "M3" (see normalisation)
  thread: string;      // logical id of the thread root
  reply_to?: string;   // logical id
  from: string; type: string; subject: string; verdict?: string; read_only?: true;
  body: string;        // normalised body (payload is compared)
}
/** F8: what the user sees at the end, through the same code path the CLI `resume` uses. */
export interface Terminal { outcome: string; exitCode: number; printed: string }
export async function recordSeams(script: ReviewScript): Promise<{ seams: string[]; baseline: RunSnapshot; terminal: Terminal }>;
export async function crashAndResume(script: ReviewScript, k: number): Promise<{ seam: string; interrupted: RunSnapshot; snapshot: RunSnapshot; terminal: Terminal }>;
export async function sweep(script: ReviewScript): Promise<void>; // recordSeams, then crashAndResume for k = 1..seams.length, expect(snapshot).toEqual(baseline)
```

**運作：**

1. `recordSeams`：`setFaultHook((s) => seams.push(s))`，跑完整情境，取 `snapshotRun`。
2. `crashAndResume(k)`：新環境；`setFaultHook` 在第 k 次呼叫丟 `SweepCrash(step)`，之後**每一次**呼叫都再丟（黏著：模擬行程已死，`runWithFallback` 若吞掉例外也無法繼續）。`runTeam` 必須 reject 出 `SweepCrash`；若它 resolve 了，斷言失敗並印出 seam 名稱（表示這個 seam 在會被吞錯的位置，實作要改放置或在 helper 的 `KNOWN_SWALLOWED` 列出理由——預設為空）。然後 `setFaultHook(undefined)`，檢查 run lock 已釋放或清除本 fixture 的 stale lock（沿用 `test/verify.test.ts`）；以本節的 CLI resume 語意跑到底。
3. 假 invoker 的回覆**由情境步驟決定，不由呼叫次數決定**：實作者第 k 份 done = 它看過的 reviewer reply 數；reviewer 第 k 個 verdict = 它看過的 dispatcher task 數。所以 redo 寫出同一份內容。讓假 invoker 按邏輯步驟設定固定 mtime（`utimesSync`），用 `WakeInput` 的測試用解析器取本次 prompt 的 attempt id，寫入 outbox。其餘 clock／隨機 ID 由正規化處理。獨立 ID 測試以固定相同 base source 驗證 salt；mailbox 情境固定 mtime、basename 與 verdict 本文，只讓兩次各自的傳輸欄位不同。

**正規化（F8 修訂）：**
- **邏輯 id。** 依 journal 的 `seq` 順序（`mail/journal.jsonl`，崩潰重播不改變邏輯順序），把每個第一次出現的 message id 對應成 `M1`、`M2`…。不在 journal 的信（`deliver()` 直寄的 failure）排在後面，依 `(收件人, from, type, subject, body)` 排序後編號。`id`、`thread`、`reply_to` 與本文、`result.md` 內出現的 id 都經**同一張表**替換。所以兩封同主旨的信互換、或第二次退回覆蓋了報告，都會讓比對失敗。
- **mail 是 list 不是 set**（保留筆數），每個 agent、每個資料夾依邏輯 id 排序。比本文（payload）。
- **其他替換：** ISO 時間 → `<ts>`；claim id → 依出現順序 `C1`…，attempt 後綴保留 `-a<n>`；16 位 hex source → 由 routed message 的 journal 順序及解析 outbox/read 的原始來源建立 `S1`…。不用 mtime 排序或比對（F8）。
- **不比：** `rounds`、`wakes`、`notes`（redo 會多一次喚醒，這是預期）、`log.jsonl`、`mail/attempts/**`、`violations/**`。`outcome_note` **要比**。

**終局觀察走 CLI 的 resume 語意（F8）：** `crashAndResume` 中斷後，先取 `interrupted = snapshotRun(runDir)`（沒有要和 baseline 相等，只附在失敗訊息裡幫助診斷）。之後依 `src/cli.ts:443-449` 的語意走：
- `state.end_reason === "done"` → **不**呼叫 `runTeam`。改用 Slice 6 從 `cli.ts` 抽出的純函式 `finishedRunReport(state, dir): { printed, exitCode }`，與 CLI 同一段程式。
- 否則 → `runTeam({ resume: loadRunState(runDir) })`。

`terminal` 也和 baseline 的 `terminal` 比對。直接 `runTeam({resume})` 一個已結束的 run 會清掉結束欄位（`src/run-session.ts:343-345`），第 1 列會以 idle 結束，不是使用者會看到的結果，所以 helper 不這樣做。baseline，以及中途恢復到 ended 後，皆再以同一個 renderer 記錄終端輸出。Slice 8a 加真 CLI smoke：已存 W-9b 的 run 用 fixture PATH 執行 `resume`，比 stdout、exit，確認零新 wake。

**情境（各一個 `it`，在 `test/solo-review-sweep.test.ts`）：**

| 情境 | 腳本 | 預期 baseline |
|---|---|---|
| A | done → `changes_requested` → done → `pass` | `completed`、exit 0、reviews `[cr, pass]`、send_backs 1、nudges 0 |
| B | done → 無信 ×3 | `partial`、exit 2、reviews `[]`、nudges 2、note 含 `verdict` |
| C | done → cr → done → cr → done → cr | `partial`、exit 2、reviews `[cr,cr,cr]`、send_backs 2、`result.md` 含第 3 封 reply 本文 |
| D | done → `fail` | `partial`、exit 2、reviews `[fail]`、send_backs 0 |

每個情境另斷言：`seams` 至少含 `review:pending`、`review:done-moved`、`review:sent`、`review:judged`、`review:lead-committed`（B 含 `review:nudge-counted`、`review:nudge-sent`；有 verify 的獨立 fixture 含 `review:verified`），避免 seam 被刪掉而掃描變空。Slice 7 加了 `review:baseline`、`review:settled` 後掃描自動涵蓋它們。

**重複中斷（F3，Slice 7）：** `crashTwice(script, k, j)`：第 k 個 seam 中斷，resume 時在 recover 內第 j 次 `review:restore-path`／`review:restored` 再中斷，第三次 resume 跑到底，結果同 baseline。情境 E（Slice 7）：reviewer 在 A 腳本第一輪寫一個提案檔、改一個既有提案，對 E 跑 `sweep` 與 `crashTwice`。

---

## 7. Slices

每個 slice 一個或數個 commit，可單獨合併。Slice 1～7 期間 `--reviewer` 還沒接到 CLI，帶 reviewer 的整合測試以 `runTeam({ soloReviewer })` 驅動；Slice 2 僅驗查 loader 與初始化，不要求審查能跑完，所以中途合併不會讓使用者碰到半成品。

**驗證（F10，照使用者 §7、§8 原文）：** 每個 commit 跑 `pnpm typecheck` 與該 slice 列出的 vitest 檔，並把輸出貼進回覆。最後由 qa 依序跑 `pnpm typecheck`、`pnpm test`、`pnpm lint`、`pnpm check:docs`，輸出寫進 `## Verification`。有改 `web/` 的 slice 另跑 `cd web && pnpm typecheck`。

| # | 內容 | 可改（只限這些） | 不可改 | 新增／指定測試 | 估計行數 | 驗證（加上每 commit 的 `pnpm typecheck`） | 審查 |
|---|---|---|---|---|---|---|---|
| 0 | **逐位元組 fixture（先寫、在任何產品碼改動之前）**：釘住今天 main 的輸出 | `test/solo-review-bytes.test.ts`（新） | 所有 `src/**` | `bytes: solo run without reviewer — inbox files, system prompt, user prompt`、`bytes: team run — inbox files and status team rows`、`bytes: call (non-review) — result and inbox`、`bytes: status --json without reviewer`、`bytes: routed reply id === deterministicId(sourceIdOf(sender, file), to)`。用 `toMatchInlineSnapshot`，時間與 id 依 §6 規則正規化。之後的 slice **不得更新**這些 snapshot | +160 | `npx vitest run test/solo-review-bytes.test.ts` | cli-reviewer |
| 1 | 純規則：`rejectSoloReviewArgs`、`reviewerWorkspaceBlock`、`classifyReviewerMail`、`reviewsInSegment`、`deriveReviewPhase`（含 1a、4a、`settling` 淨額）、`reviewMailIds`、`reviewerAttemptForRouting(attempts, settling)`、`reviewStatus`（§5.11 優先序）、常數 | `src/solo-review.ts`（新）、`test/solo-review.test.ts`（新） | 其他全部 | `args: missing/same/stranger/global`、`shared refused, worktree+checkout ok`、`classify: reply to implementer with verdict accepted; done/ask/task/no-verdict/other-recipient rejected`、`segment filter`、`phase rows 1–9, 1a and 4a`（每列一個 case）、`settling ids are netted out (F4)`、`attempt for routing: only output_ready under the settling claim; stale output_ready of another claim ignored (F2)`、`status: waiting before first send; nudge-cap wins over earlier verdict (F10)` | +300 | `npx vitest run test/solo-review.test.ts` | cli-reviewer |
| 2 | 狀態與 schema：型別、zod、版本常數、`RunOptions.soloReviewer`、建構時初始化（`:285-291`）、`soloReviewProject`、新 run 寫 `solo_review`（`:376-400`）、`:623` 不降版、reopen 歸零（`:359-363`） | `src/run-store.ts`、`src/solo.ts`、`src/config.ts`（`ResolvedProject.reviewer?` 一行）、`src/run-session.ts`（只限 `RunOptions`、`:276`、`:285-291`、`:359-363`、`:376-400`、`:623`）、`test/checkout-state.test.ts`、`test/instances-store.test.ts`（只改「最高讀到幾版」）、`test/solo-review-state.test.ts`（新）、`test/solo.test.ts`（只加 case） | 其他 | `v5 loads with solo_review`、`v4 binary refuses v5`、`checkout+reviewer writes 5`、`checkout without reviewer writes 4`、`new run without reviewer writes 2 and has no solo_review key`、`instances never lower 4 or 5`、`reopen resets counts and keeps reviews`、`soloReviewProject: reviewer may message only the implementer` | +170 | `npx vitest run test/solo-review-state.test.ts test/checkout-state.test.ts test/instances-store.test.ts test/run-store.test.ts test/solo.test.ts test/solo-review-bytes.test.ts` | cli-reviewer；**risk**（格式） |
| 3 | **mailbox 與 runtime 契約**：`DeliverInput.verdict`（F1）、`routeOutboxes` 的 `review` 參數與 `routeReviewerFile`（§5.5a）、`RouteJournal.hasSourceSuffix`（§5.5b）、`reply_to` 傳輸值只在 reviewer routing 入口驗證、`runInvocation` 等群組消失與 `lingering`（§4.6a）、`buildReviewerSystemPrompt` | `src/mailbox.ts`、`src/message-store.ts`（只限 `RouteJournal.hasSourceSuffix`）、`src/process-runner.ts`、`src/adapters/{index,types}.ts`（只限 `waitForGroupExit`／`lingering` 傳遞）、`src/prompt.ts`、`test/solo-review-mailbox.test.ts`（新）、`test/process-runner.test.ts`（只加 case）、`test/prompt-data-tags.test.ts`（只加 case） | `src/run-session.ts`、`src/policy.ts`、`src/review-gate.ts`、`src/guard.ts` | `verdict is written to the inbox file only for the reviewer route (F1)`、`replayed reviewer reply rewrites the same bytes incl. verdict`、`parse error / bad verdict / missing headings / same body as an older reply: no failure mail, one exit each (F5)`、`missing headings → warning only, no format count`、`second reply in the same attempt rejected, also after a crash at route:moved (F5)`、`same name+content+mtime in two attempts → two ids`、`file with no settling claim is rejected`、`group writer is dead before invoke resolves`、`group still alive after the grace → lingering`、`solo prompt without reviewer unchanged`、`reviewer prompt names the implementer` | +280 | `npx vitest run test/solo-review-mailbox.test.ts test/process-runner.test.ts test/prompt-data-tags.test.ts test/mailbox.test.ts test/message-store.test.ts test/solo-run.test.ts test/solo-cli.test.ts test/solo-review-bytes.test.ts` | cli-reviewer；**security**（mailbox 過濾、行程群組） |
| 4 | **送審、判定與收尾**：W-1～W-4、W-5c、W-C1／W-C2（一般路徑）、W-7～W-9b、`retirePendingSource`、verify 重用（§5.12）、`rehydrateDone`、park 在 `beginAttempt` 後（W-5b）、`settling` 與輸入綁定（§4.4）、`pendingAgents`／`pickMessages` 限縮（§5.5c）、跳過 `crossRuntimeBlock`、`Reviewed-by` 本段、Git 收尾 marker | `src/run-session.ts`（只限：`settle` 的審查步驟與 `retirePendingSource`、兩處 `routeOutboxes` 呼叫、`wake` 的 `:828-843` 與 `:961` 之後的 park／attempt prompt／`waitForGroupExit`、`:979-1068` 的 `lingering` 正規化與 ready 標記、`pendingAgents`、`verifyDone`、`finishLead`、結束段 `:1799-1817`）、`src/worktree.ts`（只限 `finishLeadBranch`、`finishCheckoutBranch` 的 reviewer marker 參數與檢查）、`src/solo-review.ts`（只限收尾 marker 純格式化）、`test/solo-review-run.test.ts`（新）、`test/checkout-finish.test.ts`（只加 case） | `src/review-gate.ts` 本體、`src/policy.ts`、`src/guard.ts`、`recover()` | `pass: two wakes, one run, exit 0, reviews 1, Reviewed-by; inbox reply has verdict: pass (F1)`、`fail → partial exit 2, implementer woken once`、`partial/blocked/failed done not sent (D-05)`、`verify rejected → not sent`、`mixed runtime with reviewer: no cross-runtime gate`、`attempt 1 writes pass then fails, attempt 2 writes fail → fail; attempt 1 file under mail/attempts/<a1>/outbox`（§6.2）、`lingering reviewer attempt is treated as failed`、`stray mail to the reviewer is not claimed and the wake stays read-only (F5)`、`records over budget during review: pending done not rejected (F6)`、`second done while reviewing → rejected/, review-extra-done`、`pending done missing → idle, review did not finish`、`late a1 pass after a2 park is rejected before a2 fail (F2)`、`same finalization marker reuses head; a different segment closes independently (F7)`、`checkout run: reviewer has its own worktree and edits are put back`、`reviewer edits reverted (31.6-5)` | +330 | `npx vitest run test/solo-review-run.test.ts test/solo-run.test.ts test/solo-cli.test.ts test/review-gate-run.test.ts test/checkout-finish.test.ts test/verify.test.ts test/solo-review-bytes.test.ts` | cli-reviewer；**security**（read-only revert） |
| 5 | 退回、提醒、上限、D-13 結局、D-17：W-6、W-10、W-11、W-10'、`keep_session` | `src/run-session.ts`（只限審查步驟、`wake` 的 `:883-887`、`:964`、`:994-997`、`:1035`、消費 correction claim 後清旗標、結束段的 D-13 note）、`test/solo-review-run.test.ts` | 同 Slice 4 | `cr once then pass: implementer resumes its session (31.6-2, D-17)`、`3rd cr → partial, result.md has the reply, reply in read/`、`no verdict ×3 → partial, nudges 2, endReason done not idle, nudge wakes are read-only`、`max_rounds mid-review → partial, note 'review did not finish'`、`agent_failed mid-review → failed exit 1, review task still unread`、`cancelled mid-review keeps pending_source` | +200 | `npx vitest run test/solo-review-run.test.ts test/solo-run.test.ts` | cli-reviewer |
| 6 | resume 與崩潰掃描：`recover` 的 `settling`（`rec.ready`）、recover 後 reconcile reviewer attempt（§5.1-3）、`review-stuck` log、`finishedRunReport` 從 `cli.ts` 抽出（行為不變）、掃描輔助與情境 A～D | `src/run-session.ts`（只限 `recover()`）、`src/cli.ts`（只限把 `:443-449` 抽成 `finishedRunReport`，輸出不變）、`test/helpers/review-sweep.ts`（新）、`test/solo-review-sweep.test.ts`（新）、`test/solo-review-run.test.ts` | 其他 | 情境 A～D 的 `sweep`；`crash at wake:ready with zero output → nudge 1 after resume (F4)`；`recover commits the reviewer attempt`（含 claim:marked、claim:moved）；`ready claim with only rejected output still nudges after resume`；`stale reply after dispatcher crash cannot get the new attempt’s verdict slot`；`resume before W-2 reuses passed verify for same source and tree; reruns on changed tree`；`W-2 resume retires exact source before over-budget routing with an extra done`；`finalization crash after lead commit (worktree lead) → same head, one closing commit`；`finalization crash after checkout commit → same head`；`resume after cancel while reviewing: implementer not woken again, one review task (31.6-6)`；`reopen: counts reset, earlier pass not reused (31.6-7)`；`resume of a finished run prints the saved result (finishedRunReport)` | +330 | `npx vitest run test/solo-review-sweep.test.ts test/solo-review-run.test.ts test/redo.test.ts test/verify.test.ts test/integration.test.ts test/solo-cli.test.ts` | cli-reviewer；**risk**（恢復） |
| 7 | guard 與提案基準：W-5a、W-5d、W-R1／W-R2、`restoreProposals`、`check()` 的 reviewer 規則、`listClaims` 與兩處過濾、sidecar 的 zod 驗證、`crashTwice` 與情境 E | `src/guard.ts`、`src/message-store.ts`（只限 `listClaims` 與兩處過濾）、`src/run-session.ts`（只限 W-5a、reviewer 失敗／取消的 claim 退役、settle 的 guard 段 W-5d、`recover()` 開頭的 W-R1／W-R2）、`test/solo-review-guard.test.ts`（新）、`test/guard-proposals.test.ts`、`test/guard-concurrent-runs.test.ts`（只加 case）、`test/helpers/review-sweep.ts`、`test/solo-review-sweep.test.ts` | `src/policy.ts` | `reviewer writes a proposal → removed`、`reviewer edits an existing proposal → restored`、`crash before guard → resume restores from baseline`（§6.4）、`run B started after capture and ended before resume → B's proposal kept (F3)`、`guard kept it while B was live, crash at wake:ready → still kept (settled)`、`second interruption during restore → claim still found, restore completes (F3)`、`invalid sidecar → kept and logged`、`implementer-only batch keeps spec 30 behaviour`、`another live run's proposal is kept`、`claims listers skip .proposals.json`、情境 E 的 `sweep` 與 `crashTwice` | +260 | `npx vitest run test/solo-review-guard.test.ts test/guard-proposals.test.ts test/guard-concurrent-runs.test.ts test/message-store.test.ts test/integration.test.ts test/solo-review-sweep.test.ts` | cli-reviewer；**security** + **risk** |
| 8a | CLI 與 status：`--reviewer`、參數拒絕 exit 1、shared 拒絕（`cli.ts:347` 拿鎖之前）、兩人 preflight（含 `:438` resume）、同 runtime warn、`status.ts` 的 `review`、`web/src/types.ts` | `src/cli.ts`、`src/status.ts`、`web/src/types.ts`、`test/solo-cli.test.ts`、`test/status.test.ts`（只加 case） | `web/src/client/**` | `--reviewer without --agent/same/stranger → exit 1, no run dir`、`shared folder → exit 1`、`same runtime → warn line, review runs`、`status --json with reviewer has review.state`、`status text line shows review: <name> (<state>)`、`CLI resume of a saved reviewer outcome prints the result without another wake` | +150 | `npx vitest run test/solo-cli.test.ts test/status.test.ts test/status-watch.test.ts test/solo-review-bytes.test.ts && cd web && pnpm typecheck` | cli-reviewer |
| 8b | web 顯示一行審查狀態 | `web/src/client/view.ts`（`reviewLine`）、`web/src/client/ProjectView.tsx`、`test/web-review-line.test.ts`（新） | 其他 | `review line shown only when review present`、`each state renders its label` | +40 | `npx vitest run test/web-review-line.test.ts && cd web && pnpm typecheck` | frontend → frontend-reviewer |
| 9 | 文件 | `docs/specs/31-solo-reviewer.md`（狀態改已實作、移除 §31.9 待重做）、`docs/specs/README.md`、`docs/commands.md`/`docs/commands.zh-TW.md`、`docs/how-it-works*.md`、`README.md`/`README.zh-TW.md` | 程式碼 | — | — | `pnpm check:docs` | docs-writer → docs-reviewer |

### 7.1 覆蓋對照

| 項目 | Slice | 測試（檔:名稱） |
|---|---|---|
| D-01 | 1, 8a | `solo-review.test.ts: args …`；`solo-cli.test.ts: --reviewer without --agent…` |
| D-02 | 2, 6 | `solo-review-state.test.ts: v5 loads…`；`solo-review-sweep: resume after cancel…` |
| D-03 | 3 | `solo-review-mailbox.test.ts: reviewer may only mail…`、`gate rejects…` |
| D-04 | 4 | `solo-review-run: verify rejected → not sent`、`mixed runtime with reviewer…` |
| D-05 | 4 | `partial/blocked/failed done not sent` |
| D-06 | 4 | `checkout run: reviewer has its own worktree…`（快照含未提交變更） |
| D-07 | 4 | `pass: two wakes…` |
| D-08 | 5 | `cr once then pass…` |
| D-09 | 5, 6 | `3rd cr → partial…`；sweep C |
| D-10 | 4, 6 | `fail → partial…`；sweep D |
| D-11 | 5, 6 | `no verdict ×3…`、`agent_failed mid-review…`；sweep B |
| D-12 | 4, 8a | `mixed runtime with reviewer…`；`same runtime → warn` |
| D-13 | 5 | `max_rounds mid-review…` |
| D-14 | 1, 8a | `shared refused…`；`shared folder → exit 1` |
| D-15 | 7 | `solo-review-guard.test.ts` 全部 |
| D-16 | 2, 4, 6 | `reopen resets counts…`；`Reviewed-by`；`reopen: counts reset…` |
| D-17 | 5 | `cr once then pass: implementer resumes its session` |
| §31.6-1 | 4 | `pass: two wakes, one run, exit 0, reviews 1` |
| §31.6-2 | 5 | `cr once then pass…` |
| §31.6-3 | 5, 6 | `3rd cr`、`fail`、`no verdict ×3`；sweep B/C/D |
| §31.6-4 | 4 | `partial/blocked/failed done not sent` |
| §31.6-5 | 4, 7 | `reviewer edits reverted`；guard 測試 |
| §31.6-6 | 6 | `resume after cancel while reviewing…`＋sweep |
| §31.6-7 | 6 | `reopen: counts reset, earlier pass not reused` |
| §31.6-8 | 2, 3, 8a | 回歸（§8） |
| 任務 §6-1 崩潰掃描 | 6 | `solo-review-sweep.test.ts` A～D |
| 任務 §6-2 嘗試隔離 | 4、6 | `attempt 1 writes pass then fails…`、`late a1 pass after a2 park is rejected before a2 fail`、`stale reply after dispatcher crash…` |
| 任務 §6-3 message id | 3 | `same name+content+mtime…`、`same file without review…` |
| 任務 §6-4 提案回滾 | 7 | `crash before guard → resume restores…`、`implementer-only batch…` |
| 任務 §6-5 回歸 | 每個 slice | §8 |
| 任務 §6-6 §31.6 各一測試 | 0、2～8a | 上面 §31.6-1～8 列 |

---

## 8. 回歸防護（不改斷言）

- `test/solo-run.test.ts`、`test/solo-cli.test.ts`：沒有 reviewer 的 solo run 的 inbox、solo prompt、exit code。Slice 3、4 必跑兩檔；Slice 6、8a 必跑 CLI 檔。
- `test/review-gate-run.test.ts`：沒有 `solo_review` 時 `crossRuntimeBlock` 照舊（含混合 runtime 被退回後 `partial`）。Slice 4 必跑。
- `test/status.test.ts` 的 `status --json shape`（`:289` 起）與 `test/status-watch.test.ts`：沒有 reviewer 時 JSON 不多鍵。Slice 8a 必跑。
- `test/message-store.test.ts`、`test/redo.test.ts`、`test/verify.test.ts`、`test/integration.test.ts`：既有 seam 與恢復；新 seam 只在有 `solo_review` 的 run 觸發（教訓 `fault-seams-gate-to-feature`）。Slice 6、7 必跑 `test/integration.test.ts`。
- `test/checkout-state.test.ts`、`test/instances-store.test.ts`：版本。Slice 2。
- `test/guard-proposals.test.ts`、`test/guard-concurrent-runs.test.ts`：spec 30 與跨 run 規則。Slice 7。
- Slice 0 先固定 `test/solo-review-bytes.test.ts` 的普通 solo inbox 與 system/user prompts、普通 team inbox 與 status team row、非審查 call stdout/result/inbox、無 reviewer 的完整 status JSON 及原 delivery id。對固定的時間、路徑與種子替換後比完整字串、檔名／檔案數與 bytes；不得只比鍵或更新 snapshot。Slice 2～4、8a 重跑。

---

## 9. Dimension coverage

| 面向 | 處理 |
|---|---|
| 相容與格式 | §2：v5 只給帶 reviewer 的 run；沒有 reviewer 的 state、inbox、prompt、`status --json` 逐位元組不變；舊版拒讀 v5（`src/run-store.ts:22-26`）；`:623` 不降版。新檔 `<claim>.proposals.json` 帶 `version: 1` |
| 檔案與行程安全 | reviewer 寫入：OS 沙箱（`readOnlyPolicy`）＋事後還原（`revertReadOnly`、guard D-15、崩潰後用基準檔）。mailbox 過濾只放行一封合格 reply，不寄 failure。提案還原沿用 `insideRoot`，逐層 lstat 並保留遇到 symlink 的路徑。所有新寫入用 `atomicWrite` 或既有 rename |
| 並發與復原 | §4 每次寫入一個 seam，§6 逐點掃描。另一個 live run 的提案照既有規則保留。崩潰、Ctrl-C、`max_rounds`、`agent_failed` 都由 `pending_source` 與 `recover()` 接續 |
| 平台與可維運 | macOS/Linux 同一套 fs 呼叫；Windows 只給既有平台警告，無群組保證。不新增依賴。Claude／Codex 用各自的 OS 寫入限制，Cursor 另有 tool Write deny；`revertReadOnly`／guard 是事後補救（§4.6、§5.3–4）。只在 active review 取 inbox／claims，journal 索引僅掃一次或建易失索引；無審查 wake 不增加群組探測 |
| 可測與可維護 | 階段判斷全是純函式（Slice 1 表格測試）；`run-session.ts` 只組快照、做寫入。假 invoker，不碰真的 `~/agent-lyceum-config`、`claude`、`codex`、`agent` |
| 可觀測與可診斷 | log：`review-outbox-parked`、`review-stuck`（附來源、claim、phase 摘要）、`review-baseline-missing`、`review-sent`、`review-judged`（verdict、key）、`review-nudge`；`status` 顯示 review 狀態；`violations/` 保留被還原的提案。設定沒有新欄位，doctor 既有檢查不變；CLI preflight 驗兩個 runtime，sidecar 問題在 resume 具名顯示 |
| 安全（加開） | reviewer 不能寄 done／ask、不能改 AGENT.md、不能寫提案；跨 attempt 舊回信由 P-2 和 claim 綁定拒收；群組等待及 proposal rollback 並非同 UID 的隔離邊界（§4.6、§5.3） |

---

## 10. 分工

- **node-engineer**：Slice 0～7、8a。
- **frontend**：Slice 8b。
- **docs-writer**：Slice 9（spec 31 狀態、命令、how-it-works、兩份 README）。
- **qa**：最後跑 DoD（依序 `pnpm typecheck`、`pnpm test`、`pnpm lint`、`pnpm check:docs`；web 另 `cd web && pnpm typecheck`），並在一個暫存 `AGENT_LYCEUM_HOME` 用假 invoker 重跑 sweep。
- **security**：Slice 3、4、7。**risk**：Slice 2、6、7。

## 11. 捨棄的作法

| 作法 | 為什麼不用 |
|---|---|
| 第一次嘗試的 wake record ＋每次喚醒的 outbox 目錄 | 狀態散在多次寫入，5 輪審查仍有新缺口；本計畫用既有 attempt／claim／journal |
| `pending-done.md` 暫存報告 | done 檔移到 `outbox/<impl>/read/` 後仍可用 `sourceIdOf` 找到；報告已在 `result.md`/`done-<n>.md` |
| 讓 done 留在 outbox 直到結束 | 每次 settle 都會再路由它；records 預算檢查（`src/mailbox.ts:415-421`）可能在審查中途把它拒掉，`pending_source` 變成孤兒 |
| 退回時另寄一封 dispatcher 信 | reply 已在實作者 inbox，多一封同內容的信與一個崩潰邊界 |
| 對所有 run 在 `beginAttempt` 後 park | 改變非審查 run 的行為（逐位元組要求） |
| 提案基準只存 sha256 | 無法還原被改或被刪的提案（G-1） |


### 11.1 Crash 邊界覆核

- **送審。** W-1 的三個 seam 重建報告，已存 verify 重用；W-2 和 W-3 先補 exact done retire，再由第 4 列補 W-4。W-4 的 intent／written 仍由第 4 列重播，delivered／sent 走第 5 列。缺來源一律第 1a 列。W-3 每移動一個額外 done 可在 `review:extra-done-moved` 中斷，resume 重新掃描未搬的檔，再走第 4 列。
- **喚醒與輸出。** W-5a／W-5b（含 `park:moved`／`park:before-finish`）與 W-5c 的 attempt-ready-only 都經 W-R1／W-R2 後重做未讀輸入。claim-ready／settled／wake:ready 路由之前綁回同 claim。W-R1 的逐路徑 seam 仍在原 claim，W-R2 完成才退役。W-5b 的第二次 park 後若有舊 writer，P-2 拒收其標記。Reviewer reply 的 intent／written／delivered／source-done／moved 重播靠 §5.5 journal；rejected 的 moved 已留下原 claim 的成功證據，零合格輸出仍提醒。
- **消費與判定。** W-C1／2 補搬原 input 並補 attempt commit。第 3 列看到落盤 reply，無 reply 的第 7／8 列從同一成功 claim 推導。W-6 的 judged 走第 1 列，W-7 的 judged 與 W-8 走第 2 列。W-10 的 counted 與 W-11 的未完成 journal 走第 4a 列，完成則第 5 列。W-10′ 走第 2 列並跳過 W-8。
- **終局。** W-9 重建確定內容，W-9a 由 Git trailer 重入，W-9b 由 CLI 讀已存結果。帶 `open_pr` 時 W-9b 的首個 ended save 先於網路動作，依 §5.13 沿用現有 CLI 語意。
- **D-17。** 成功修正的 session 保留規則按 §5.7；`review:correction-consumed` 之後由 W-1 的原始修正 done 或 W-2 的已接受來源繼續，已讀的退回信不再喚醒。在 implementer claim 已成功、輸入已退休之後清旗標；W-6 的送回信才設，兩者用不同 claim 證據。測試 `cr once then pass: implementer resumes its session` 與 sweep A 包含這一界線。

## 12. 審查回覆（第 1 輪）

| Finding | Class | 修訂 | 處理 | 指定測試 |
|---|---|---|---|---|
| F1 | verdict-lost-at-delivery | §4.1、§4.4、§5.5、§7 Slice 3–4 | reviewer-only 投遞與 replay 保留 verdict，judge 從磁碟讀，和 counted 同次落盤，不增 record id | `verdict is written to the inbox file only for the reviewer route`；`pass: two wakes, one run, exit 0, reviews 1, Reviewed-by; inbox reply has verdict: pass` |
| F2 | attempt-provenance | §4.2–4.6、§5.1、§5.5、§7 Slice 3–6 | 等可見群組退出，超限停止重試；依 P-2 擋群組外舊稿。只用 settling claim 的 ready attempt，補齊 claimed／committed 兩側復原 | `group writer is dead before invoke resolves`；`late a1 pass after a2 park is rejected before a2 fail`；`recover commits the reviewer attempt` |
| F3 | stale-shared-restore | §4.2 W-5d/W-R1–2、§5.1–5.4、§7 Slice 7 | G-1 保留原 bytes，記原批次交疊與處置。恢復須完成才 retire claim，任何不明歸屬保留 | `guard kept it while B was live, crash at wake:ready → still kept (settled)`；`second interruption during restore → claim still found, restore completes` |
| F4 | phase-before-claim-retirement | §3.2、§4.2 W-C1–2/W-10–11、§5.1、§7 Slice 6 | 扣掉 settling claim 已處理的 unread id；零輸出與只拒收也補提醒，提醒 journal 未完成則先重播 | `crash at wake:ready with zero output → nudge 1 after resume`；`ready claim with only rejected output still nudges after resume` |
| F5 | review-rejection-side-channel | §3.2、§4.4、§5.5、§7 Slice 3–4 | reviewer 路徑先分流、無 failure、缺標題按本計畫 advisory；既有 journal intent 排除同 attempt 第二封；claim 與 policy 只取審查 task／提醒 | `second reply in the same attempt rejected, also after a crash at route:moved`；`stray mail to the reviewer is not claimed and the wake stays read-only` |
| F6 | pending-source-dispatched-too-late | §3.2、§4.2 W-1–4、§5.12、§7 Slice 6 | 路由前移走已核准的精確 done；隔離額外 done、缺檔具名結束。相同來源及樹的成功 verify 重用 | `W-2 resume retires exact source before over-budget routing with an extra done`；`resume before W-2 reuses passed verify for same source and tree; reruns on changed tree` |
| F7 | non-idempotent-finalization | §4.2 W-9a/b、§5.13、§7 Slice 4、6 | Git closing commit 同時寫入本段 marker，在 patch／ended state 之前即可重辨，worktree 與 checkout 各測 | `finalization crash after lead commit (worktree lead) → same head, one closing commit`；`finalization crash after checkout commit → same head` |
| F8 | sweep-oracle | §6、§7 Slice 6、8a | 保留每個資料夾的信件數、全文、邏輯 id、thread、reply_to 及 outcome note；比對中斷快照供診斷，終局走 CLI renderer 並另跑實際 CLI | `solo-review-sweep.test.ts` A–E；`CLI resume of a saved reviewer outcome prints the result without another wake` |
| F9 | slice-dependency-gap | §7–8 | Slice 2 擁有初始化，Slice 3 擁有 wire 契約，Slice 4 擁有 phase 呼叫點與收尾邊界，Slice 5 才驗 D-17，涉及 resume 的案例移到 Slice 6；守門整合測試入 Slice 6／7 | 各 slice 的 Vitest 清單，含 `test/integration.test.ts`、`test/guard-concurrent-runs.test.ts` |
| F10 | acceptance-contract-drift | §5.11、§7–10 | 每 commit 與終局保留指定 pnpm 指令；Slice 0 固定完整 byte fixtures（含 call）；第一次送審等待，terminal cap 優先，web 單測具名 | `test/solo-review-bytes.test.ts`；`status: waiting before first send; nudge-cap wins over earlier verdict`；`test/web-review-line.test.ts` |

### 決定與風險

- **P-2（F2，lead 審查，預設保留）。** 用既有 `reply_to` 攜帶 attempt id，排除只靠時間、park 或群組輪詢。模型漏填進提醒流程；同 UID 的蓄意偽造與在群組外執行其他副作用超過目前共享 outbox 的隔離能力。QA 須分開驗證 runner quiescence 與 late-output 拒收。
- **F3（lead 審查，預設保留疑似他人提案）。** 繼承原批次交疊與 call 前綴。資料被清掉、同 UID 路徑並行更換依現有可觀察證據判斷，無全域跨 run 交易。捨棄只看現行鎖、先 retire 後 restore、僅存雜湊。reviewer 提案處置使用原有 violations/log，不新增通知信；否則會在 replay 造成額外 inbox 或打斷審查。診斷副本容許重複。
- **F5（lead 審查，預設維持 advisory）。** 缺標題仍接收有合格 verdict 的回信並標 warning，沿用 redo 計畫的政策；捨棄一般 router 的二次退回與 failure side channel。審查郵件的 thread 由 dispatcher 根據本次 task 固定，捨棄以 reviewer 自報關聯判定。
- **F6（node-engineer、qa，預設用已有 verify 證據）。** 相同來源及樹重用成功記錄，命令名稱／順序不同或 hash 不可得時重跑。既有 VerifyRecord 無命令內容簽章，保留現有格式；同名設定變更或 untracked/ignored fixture 的副作用，應依 §5.12 的已提交證據判定。未落盤的成功依現有重跑語意。
- **F7（lead 審查，預設本段 trailer）。** 以關閉 commit 的 trailer 作原子證據，捨棄摘要相等、獨立收尾紀錄、二次空 commit。若 closing HEAD 之後人工更改工作樹，保持本段待收尾，提示先復原分支或工作樹。PR 網路操作沿用既有 ended-first 邊界。
- **F8/F10（qa，預設保留完整 oracle）。** 正規化非決策時間與識別值，保留結果內容與關聯，捨棄將 mail 壓成集合或直接以 runner resume 已完成 run。cap 已計數便顯示 `no_verdict`，首次送審前顯示 `waiting`。真 macOS/Linux runner 和三種 CLI 尚待實作驗證。
