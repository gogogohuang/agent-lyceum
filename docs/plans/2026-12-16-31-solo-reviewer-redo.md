# solo run 內接 reviewer 重做實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `run --agent <impl> --reviewer <name>` 讓實作、審查、退回修正留在同一個 run，不喚醒 lead。這是 [#189](https://github.com/gogogohuang/agent-lyceum/issues/189) 的重做；第一次嘗試是 draft PR #198（`wip/solo-reviewer-attempt-1`，不合併）。

**Architecture:** 審查狀態只存在 `state.solo_review.stage` 一筆紀錄裡，每次轉移一次原子寫入，`resume` 只讀它。reviewer 的每一次喚醒（每個 attempt）有自己的 outbox 目錄；dispatcher 自己從「該 claim 唯一成功的 attempt」的目錄讀 verdict，reviewer 的信從不經過一般 `routeOutboxes`。每個轉移的副作用（寄信、搬檔、寫 `result.md`）都用確定性 id 或存在檢查，可以重做。

**Tech Stack:** TypeScript ESM、Node `fs`、Commander、Vitest（假 invoker 與 `setFaultHook`，同 `test/solo-run.test.ts`）、Biome。不新增依賴。

**Spec:** [docs/specs/31-solo-reviewer.md](../specs/31-solo-reviewer.md)（D-01～D-17 與 31.9 的七條重做要求）。舊計畫 [2026-11-28-31-solo-reviewer.md](2026-11-28-31-solo-reviewer.md) 的「本計畫採用的答案」表、`rejectSoloReviewArgs` 句子表、`reviewerWorkspaceBlock` 句子、同 runtime warn 句子、流程圖仍然有效，本計畫只取代它的 `SoloReviewState`、Task 3～8 的作法。Task 1 完成時在舊計畫開頭加一行「狀態機部分已由 2026-12-16 重做計畫取代」。

## Global Constraints

- Node >=20，macOS 與 Linux；不新增依賴。
- 不帶 `--reviewer` 的 solo run、team run、`call`：inbox 檔案、solo prompt、team 列、`status --json` 逐位元組不變。`test/solo-run.test.ts`、`test/solo-cli.test.ts`、`test/review-gate-run.test.ts` 不改斷言。
- 第一版只有 `--reviewer`。不做 `project.yaml` 預設、多位 reviewer、`call` 接 reviewer、`resume --reviewer`。
- 退回上限固定 2（`MAX_REVIEW_SEND_BACKS`），沒給 verdict 的提醒上限固定 2（`MAX_REVIEW_NUDGES`），超過都是 `partial`，exit `2`。
- 帶 reviewer 的新 run 寫 `schema_version: 5`；`CHECKOUT_SCHEMA_VERSION` 維持 4；沒帶 reviewer 的 run 仍寫現在的版本。舊版讀到 5 會拒絕（刻意）。v5 沒有發行過，所以不需要讀 #198 的中間格式；stage 紀錄自帶 `v: 1`，不認得的版本拒絕載入。
- `plan.mode === "shared"` 拒絕 `--reviewer`（D-14）。
- 每個 Task 一個 commit。每個 commit 只跑 `npm run typecheck` 與該 Task 點名的測試；完整 `npm test && npm run lint && npm run check:docs` 只在 Task 9。發版不在本計畫內。

## Review Focus

這些是 spec 沒逐條寫、但最可能出事的輸入；每一條在擁有它的 Task 有測試。

1. 失敗 attempt 的行程在被 park 之後才寫 `pass`（遲到的寫入）：不能影響下一次 attempt 的 verdict。（Task 3、5）
2. reviewer 在 `judged` 存檔之後又改了 reply 檔：verdict 以存進 stage 的內容為準。（Task 5）
3. 退回後實作者送出與上一封位元組完全相同的 `done`：要再審一次，不能被去重吃掉。（Task 6）
4. reviewer 的喚醒被 Ctrl-C 取消：stage 留在 `review`，`resume` 重送同一封審查信，不重跑實作。（Task 7）
5. reviewer 用 fallback 模型成功、第一個模型的行程仍在寫檔：只有成功的那次 attempt 的目錄算數。（Task 3）

---

## 設計：一筆紀錄，三個核心規則

```ts
// src/solo-review.ts
export const MAX_REVIEW_SEND_BACKS = 2;
export const MAX_REVIEW_NUDGES = 2;

export type ReviewVerdict = "pass" | "changes_requested" | "fail";

/** 一筆持久紀錄。resume 只讀它。每次轉移 = 一次 saveState()。 */
export interface SoloReviewState {
  v: 1;
  reviewer: string;
  /** 本段（run 或一次 reopen）已退回幾次、已提醒幾次。reopen 時兩者歸零（D-16）。 */
  send_backs: number;
  nudges: number;
  /** 本段起點的 ISO 時間；reviewsInSegment 用它。 */
  segment_start: string;
  /** 下一次實作者喚醒要帶原 session（D-17）。該次 result.ok 之後才刪。 */
  keep_session?: true;
  stage: ReviewStage;
}

/** done 的完整內容與結束時要用的 meta。送審後不再讀 outbox 那個檔，所以結束 run 需要的一切都在這裡。 */
export interface ReviewReport {
  subject: string;
  body: string;
  from: string;
  head?: string;
  open_pr?: true;
  dispatcher_verification?: { passed: boolean; text: string };
  /** verify 區塊（已排版的 Markdown），結束時原樣接進 result.md。 */
  verification_section?: string;
}

export type ReviewStage =
  | { kind: "implementing" }
  /** done 已通過契約與 verify，等 reviewer。report 是 done 的完整內容，之後不再讀 outbox 那個檔。 */
  | { kind: "review"; source: string; n: number; report: ReviewReport }
  /** 已從勝出的 attempt 目錄讀到 verdict，內容存在這裡；套用是純函式，可重做。 */
  | { kind: "judged"; source: string; n: number; attempt: string; verdict: ReviewVerdict; reply: { subject: string; body: string } }
  /** 沒有 verdict。nudge=true 表示提醒還沒寄完；false 表示已用盡、要以 partial 收尾。 */
  | { kind: "silent"; source: string; n: number; attempt: string; exhausted: boolean; report: ReviewReport }
  /** 已套用完。run 的結束原因由 endReason/outcome 另存；這裡只防止 resume 再判一次。 */
  | { kind: "closed"; source: string; n: number; verdict: ReviewVerdict | "no-verdict" };
```

`source` 是 `sourceIdOf(from, file)`；`n` 是 `send_backs + nudges` 在送審當下的總和，兩者合起來是「這一輪審查」的身分。**所有**確定性 id 與 `deliverOnce` 的 sourceKey 都由 `review:${source}:${n}:<用途>[:${attempt}]` 組成，所以位元組相同的 `done` 在退回後再送，得到新的 key。

三個規則（對應 31.9 的七條）：

1. **來源綁在 attempt。** reviewer 的 outbox 路徑是 `attemptOutboxDir(runDir, attemptId)`（prompt、可寫路徑、sandbox 都用它）。dispatcher 讀 verdict 只認「這個 claim 唯一 `status ∈ {output_ready, committed}` 的 attempt」的目錄（`finishAttempt` 已保證失敗與中斷的 attempt 是 `failed`）。reply 寄給實作者的 id 含 attempt id。（31.9 第 1、4 條）
2. **每個轉移一次寫入，副作用可重做。** 轉移順序固定為：存 stage → 副作用。副作用都是 `deliverOnce`（journal 去重）、`atomicWrite`、或「來源不存在就略過」的 rename。resume 對任何 stage 都從頭重做它的副作用。（31.9 第 2、3 條）
3. **回滾的基準是檔案，不是記憶體。** 喚醒 reviewer 之前把提案區存成 `<runDir>/guard/proposals-baseline/`（含一個完成標記）；`recover()` 在喚醒任何人之前，若標記存在就還原提案區並刪掉基準。reviewer 唯讀喚醒之後，除了自己這次 attempt 的目錄之外，run 底下所有 `mail/attempts/*/outbox` 與 reviewer 的舊 outbox 的新增或修改都刪除／還原。（31.9 第 5、6 條）

升級相容（31.9 第 3、7 條）：沒有 `solo_review` 的 state 載入後行為不變；v2～v4 的 state 照舊載入；`solo_review.v` 不是 1 時拒絕並說明要升級。

## File Structure

| 檔案 | 責任 |
|---|---|
| `src/solo-review.ts`（新） | 參數檢查、shared 拒絕、`SoloReviewState`/`ReviewStage` 型別、`reviewsInSegment`、`classifyReviewerMail` |
| `src/solo-review-stage.ts`（新） | 純函式：`afterVerdict`、`afterSilence`、`reopened`；沒有 fs、沒有時間 |
| `src/solo-review-io.ts`（新） | `readVerdict(runDir, claimId, implementer)`、`reviewKey()`、`parkDone()`、提案基準的存與還原 |
| `src/solo.ts`、`src/config.ts`、`src/prompt.ts` | `soloReviewProject`、`ResolvedProject.reviewer`、reviewer 提示 |
| `src/policy.ts`、`src/sandbox-invocation.ts`、`src/prompt.ts` | `outboxDir(project, agent, attemptId?)` |
| `src/run-store.ts` | `solo_review` 欄位與 schema |
| `src/run-session.ts` | settle 裡的送審／判定／套用；wake 裡的 reviewer attempt 目錄；`recover()` |
| `src/cli.ts`、`src/status.ts`、`web/…`、docs | 旗標、顯示、說明 |

`src/mailbox.ts` 與 `src/review-gate.ts` 不改（reviewer 的信不進 `routeOutboxes`）。

## 測試裡的兩個人

`makeEnv()` 有 `fe-member`（實作）與 `qa-member`（reviewer）。會跑完整 run 的測試先 `initGitRepo(env.repo)`，否則 `planWorkspace` 是 shared。reply 本文用 `withSections("reply", subject)`，`done` 用 `FULL_DONE`。假 invoker 要能：指定每次喚醒要寫哪個檔（含寫進**別的** attempt 目錄、含在回傳後才寫）。若 `test/fixtures/runtime/fake-claude.mjs` 做不到就擴充它，不要在測試裡 mock 路徑。崩潰測試一律用 `setFaultHook`，名稱見下表。

| seam（`fault()` 名稱） | 位置 |
|---|---|
| `review:staged` | stage=`review` 已存，審查信還沒寄 |
| `review:sent` | 審查信已寄，done 還在 outbox |
| `review:parked` | done 已搬走 |
| `wake:ready`（既有） | reviewer 喚醒結束、claim 為 output_ready |
| `review:judged` | stage=`judged` 已存，還沒套用 |
| `review:applied` | 套用的副作用做完，stage 還不是 `closed` |

---

### Task 1：參數、shared 拒絕、狀態型別與 schema

**Files:**
- Create: `src/solo-review.ts`
- Modify: `src/run-store.ts`（`STATE_SCHEMA_VERSION`→5、`CHECKOUT_SCHEMA_VERSION` 字面 4、`solo_review` 欄位與 zod）、`test/instances-store.test.ts`、`test/checkout-state.test.ts`（只改 schema 常數斷言）、`docs/plans/2026-11-28-31-solo-reviewer.md`（開頭加一行取代說明）
- Test: `test/solo-review.test.ts`（新）

**Interfaces:**
- Consumes: 無
- Produces: 上面「設計」區的型別與常數；`rejectSoloReviewArgs(input): string | undefined`、`reviewerWorkspaceBlock(mode): string | undefined`、`reviewsInSegment<T extends { at: string }>(reviews: readonly T[], segmentStart: string): T[]`。簽名與句子用舊計畫 Interfaces 的表，逐字。

- [ ] **Step 1: 寫會失敗的測試。** `test/solo-review.test.ts` 照舊計畫 Task 1 Step 1 的測試（四種拒絕句子、shared 拒絕／worktree 與 checkout 通過、`reviewsInSegment` 的空字串與篩選），再加：`STATE_SCHEMA_VERSION === 5`、`CHECKOUT_SCHEMA_VERSION === 4`；`loadState` 讀 `solo_review.v === 2` 的檔案丟錯，訊息含 `Upgrade agent-lyceum`；沒有 `solo_review` 的 v2 state 讀進來 `state.solo_review === undefined`。
- [ ] **Step 2: 跑 `npx vitest run test/solo-review.test.ts`，預期 FAIL（檔案不存在）。**
- [ ] **Step 3: 實作。** zod：`stage` 用 `z.discriminatedUnion("kind", …)`，`v: z.literal(1)`；`send_backs`、`nudges` 為 `int().min(0)`。`newRunState` 不變；升到 5 在 Task 6 的建立 run 處（有 reviewer 才寫 5）。
- [ ] **Step 4: 跑 `npm run typecheck && npx vitest run test/solo-review.test.ts test/run-store.test.ts test/instances-store.test.ts test/checkout-state.test.ts`，預期 PASS。**
- [ ] **Step 5: Commit** `feat: check solo reviewer arguments and add the review state`

---

### Task 2：衍生專案與 reviewer 提示

**Files:** Modify `src/solo.ts`、`src/config.ts`（`ResolvedProject.reviewer?: string`）、`src/prompt.ts`。Test: `test/solo-review.test.ts`。

**Interfaces:**
- Consumes: `soloProject(project, implementer)`
- Produces: `soloReviewProject(project, implementer, reviewer): ResolvedProject`（實作者 `canMessage: []`；reviewer `canMessage: [implementer]`、`canAskUser: false`、`canEditAgentMd: false`；`project.reviewer = reviewer`）；`buildReviewerSystemPrompt(project, agent, outbox: string): string`。`buildSystemPrompt` 在 `agent.name === project.reviewer` 時走它，其餘 solo 照舊。

- [ ] **Step 1: 寫會失敗的測試。** 沿用舊計畫 Task 2 的兩個案例（權限形狀；reviewer 提示含 `reviewing **fe-member**`、三個 verdict、`## Open items`、不含 `type: done`；實作者提示含 `working alone` 與 `send \`type: done\` again`）。再加：`buildReviewerSystemPrompt(…, "/x/attempts/a1/outbox")` 的輸出含該路徑，且不含 `outboxDir(project, "qa-member")` 的路徑。
- [ ] **Step 2: 跑 `npx vitest run test/solo-review.test.ts -t "reviewer"`，預期 FAIL。**
- [ ] **Step 3: 實作。** 提示內容照舊計畫 Task 2 Step 3 的五點；唯一改變是 outbox 路徑由參數傳入。
- [ ] **Step 4: 跑 `npm run typecheck && npx vitest run test/solo-review.test.ts test/solo.test.ts`，預期 PASS（`test/solo.test.ts` 的 solo 提示不變）。**
- [ ] **Step 5: Commit** `feat: give a solo run's reviewer its own prompt`

---

### Task 3：reviewer 的輸出位置以 attempt 為單位

**Files:** Modify `src/policy.ts`（`outboxDir` 與 `readOnlyPolicy` 的可寫路徑）、`src/sandbox-invocation.ts`、`src/prompt.ts`、`src/run-session.ts`（`wake()` 內，`beginAttempt` 之後）、`src/solo-review-io.ts`（新）。Test: `test/solo-review-attempt.test.ts`（新）。

**Interfaces:**
- Consumes: `beginAttempt`、`attemptOutboxDir`、`finishAttempt`、`parkOutbox`、`listAttempts`（`src/message-store.ts`）
- Produces:
  - `outboxDir(project: ResolvedProject, agent: string, attemptId?: string): string`：有 `attemptId` 且 `project.reviewer === agent` 時回 `attemptOutboxDir(project.run.dir, attemptId)`；否則與現在完全相同。
  - `winningAttempt(runDir: string, claimId: string): AttemptRecord | undefined`：該 claim 底下 `status` 為 `output_ready` 或 `committed` 的 attempt；多於一個時丟錯（不變量被破壞）。
  - `revertStaleReviewerDirs(runDir: string, keep: string, before: Map<string, string>): string[]`：除了 `keep` 這個 attempt 目錄之外，`mail/attempts/*/outbox` 底下與 `before`（路徑→sha256，喚醒前拍的）不同的檔案，新增的刪、改過的還原；回傳被動到的路徑。

- [ ] **Step 1: 寫會失敗的測試**（`test/solo-review-attempt.test.ts`）：
  - `outbox of a reviewer attempt is its own directory`：`outboxDir(p, "qa-member", "c1-a2")` 以 `attempts/c1-a2/outbox` 結尾；`outboxDir(p, "fe-member", "c1-a2")` 與不帶第三參數的結果相同。
  - `only the successful attempt wins`：同一個 claim 有 a1（failed）、a2（output_ready）→ `winningAttempt` 回 a2；兩個都 output_ready → 丟錯。
  - `a late write by a failed attempt cannot become the verdict`（Review Focus 1、5）：跑完整 run，第一個 reviewer attempt 回傳失敗，retry 成功寫 `fail`；失敗 attempt 的行程在 a2 結束之後才把 `pass` 寫進 a1 的目錄。斷言：run 以 `partial` 結束，`attempts/…-a1/outbox` 底下被 `revertStaleReviewerDirs` 清掉，`state.reviews` 沒有 `pass`。
  - `policy allows writing only this attempt's outbox`：`readOnlyPolicy(project, reviewer, { attemptId })` 的可寫路徑含該目錄，不含 `outboxDir(project, "qa-member")`。
- [ ] **Step 2: 跑 `npx vitest run test/solo-review-attempt.test.ts`，預期 FAIL。**
- [ ] **Step 3: 實作。** `wake()` 在 reviewer 的每個 attempt 開始前拍 `mail/attempts/*/outbox` 的 hash，並把 `att.id` 傳進 prompt、policy、sandbox 的 outbox 參數；成功的 attempt 結束後不要 `parkOutbox`（它就是勝出目錄）；失敗的 attempt 照現有流程 park（對 reviewer，park 來源是它自己的 attempt 目錄，不是共用 outbox）。喚醒結束後呼叫 `revertStaleReviewerDirs`，有動到時 `this.note(...)`。不要改非 reviewer 的任何呼叫。
- [ ] **Step 4: 跑 `npm run typecheck && npx vitest run test/solo-review-attempt.test.ts test/policy.test.ts test/message-store.test.ts`，預期 PASS。**
- [ ] **Step 5: Commit** `feat: give each reviewer attempt its own output directory`

---

### Task 4：讀 verdict、確定性 id

**Files:** Modify `src/solo-review.ts`（`classifyReviewerMail`）、`src/solo-review-io.ts`。Test: `test/solo-review-mail.test.ts`（新）。

**Interfaces:**
- Consumes: Task 3 的 `winningAttempt`、`attemptOutboxDir`
- Produces:
  - `classifyReviewerMail(input: { type: string; to?: string; verdict?: string; body: string; implementer: string }): { kind: "verdict"; verdict: ReviewVerdict } | { kind: "no-verdict" }`（條件同舊計畫 Task 3：`reply`、寄給實作者、三種 verdict 之一、`missingSections("reply", body)` 為空）。
  - `readVerdict(runDir: string, claimId: string, implementer: string): { kind: "verdict"; verdict: ReviewVerdict; reply: { subject: string; body: string } } | { kind: "none" }`：只讀 `winningAttempt(...)` 的目錄；目錄裡多於一封合格 reply 時取檔名排序最前的一封（確定性）；沒有勝出 attempt 回 `none`。
  - `reviewKey(stage: { source: string; n: number }, purpose: "task" | "reply" | "nudge" | "changes", attempt?: string): string` = `review:${source}:${n}:${purpose}`，有 `attempt` 時再接 `:${attempt}`。

- [ ] **Step 1: 寫會失敗的測試。** 四種不合格（沒有 verdict、`type: done`、`to: lead`、`verdict: ship`）與缺 `## Open items` 都得 `no-verdict`；合格得 `verdict`；`readVerdict` 在兩封合格時取排序最前；`readVerdict` 不讀別的 attempt 目錄（在 a1 放 `pass`、a2 勝出且空 → `none`）；`reviewKey({source:"s",n:1},"reply","c1-a2") === "review:s:1:reply:c1-a2"`，`n` 不同或 attempt 不同則 key 不同。
- [ ] **Step 2: 跑 `npx vitest run test/solo-review-mail.test.ts`，預期 FAIL。**
- [ ] **Step 3: 實作。** 檔案解析用 `src/format.ts` 現有的 frontmatter 解析，不另寫。
- [ ] **Step 4: 跑 `npm run typecheck && npx vitest run test/solo-review-mail.test.ts`，預期 PASS。**
- [ ] **Step 5: Commit** `feat: read a solo review verdict from the winning attempt only`

---

### Task 5：純狀態機 `afterVerdict` / `afterSilence`

**Files:** Create `src/solo-review-stage.ts`。Test: `test/solo-review-stage.test.ts`（新，表格式）。

**Interfaces:**
- Consumes: Task 1 型別
- Produces（全部純函式，輸入不被改動，回傳新的 `SoloReviewState` 與動作）：
  - `afterVerdict(s: SoloReviewState & { stage: { kind: "judged" } }): { next: SoloReviewState; action: "finish" | "send_back" | "finish_partial"; note?: string }`
  - `afterSilence(s: SoloReviewState & { stage: { kind: "silent" } }): { next: SoloReviewState; action: "nudge" | "finish_partial"; note?: string }`
  - `reopened(s: SoloReviewState, at: string): SoloReviewState`：`send_backs`、`nudges` 歸零、`segment_start = at`、`stage = implementing`、`keep_session` 刪除。

- [ ] **Step 1: 寫會失敗的表格測試**（D-07～D-11、D-16）：`pass`→`finish`、`next.stage.kind==="closed"`；`changes_requested` 且 `send_backs=0/1`→`send_back`、`send_backs` +1、`keep_session: true`、stage `implementing`；`send_backs=2`→`finish_partial`、note 含 `send-back limit`；`fail`→`finish_partial`；`silent` 且 `nudges=0/1`→`nudge`、`nudges` +1；`nudges=2`→`finish_partial`、note 含 `verdict`；`reopened` 後兩個計數為 0 且上一段的 `closed` 不保留；所有函式對同一輸入呼叫兩次結果深度相等（可重做）。
- [ ] **Step 2: 跑 `npx vitest run test/solo-review-stage.test.ts`，預期 FAIL。**
- [ ] **Step 3: 實作。** 無 fs、無 `Date`、無隨機；時間由呼叫端傳入。
- [ ] **Step 4: 跑 `npm run typecheck && npx vitest run test/solo-review-stage.test.ts`，預期 PASS。**
- [ ] **Step 5: Commit** `feat: model the solo review stages as pure transitions`

---

### Task 6：送審、判定、pass／退回／fail／沒有 verdict

**Files:** Modify `src/run-session.ts`（`settle()` 在 verify 之後、既有 `if (route.done)` 之前；`wake()` 的實作者 session 保留；`run()` 的建立流程寫 schema 5）、`src/solo-review-io.ts`（`parkDone`、`sendReviewTask`）、`src/prompt.ts`（審查信本文）。Test: `test/solo-review-run.test.ts`（新）。

**Interfaces:**
- Consumes: Task 3～5 全部；既有 `deliverOnce`、`sourceIdOf`、`this.journal()`、`resolveDoneOutcome`
- Produces（`RunSession` 的私有方法）：
  - `private startReview(done: NonNullable<RouteResult["done"]>): void`：存 stage `review`（含 `report`）→ `fault("review:staged")` → `deliverOnce(project, journal, reviewKey(stage,"task"), { from:"dispatcher", to: reviewer, type:"task", read_only: true, … })` → `fault("review:sent")` → `parkDone`（done 檔搬到 `<runDir>/mail/parked-done/`，來源不存在就略過）→ `fault("review:parked")`。
  - `private judgeReview(): void`：stage 為 `review` 且 reviewer claim 已 `output_ready` 時，`readVerdict`；有 → 存 `judged`（內容存進 stage）→ `fault("review:judged")`；無 → 存 `silent`（`exhausted` 由 `nudges >= MAX_REVIEW_NUDGES` 決定）。
  - `private applyReview(): void`：對 `judged`／`silent` 呼叫 Task 5 的函式，做動作（`finish`：照現有 done 結束路徑，`state.reviews` 寫一筆、`Reviewed-by` 用 `reviewsInSegment`；`send_back`：`deliverOnce(reviewKey(stage,"changes",attempt), …)` 把 reply 本文寄實作者、done 保持已 park、下一次喚醒帶原 session；`finish_partial`：`endReason="done"`、`doneOutcome="partial"`、未解決的 reply 本文寫進 `result.md`；`nudge`：`deliverOnce(reviewKey(stage,"nudge"), … read_only task)`）→ `fault("review:applied")` → stage 存成 `closed`（`finish`／`finish_partial`）或 `implementing`／`review`（`send_back`／`nudge`）。
- 不帶 `solo_review` 的 run：這三個方法完全不被呼叫。

- [ ] **Step 1: 寫會失敗的測試**（`test/solo-review-run.test.ts`，每個都是完整 run）：
  1. `pass`：兩次喚醒（fe、qa），一個 run，exit `0`，`state.reviews` 一筆 `pass`，commit 含 `Reviewed-by: qa-member`。
  2. `changes_requested` 一次後 `pass`：實作者第二次喚醒用同一個 session id；審查信第二輪的 id 與第一輪不同（Review Focus 3：兩次 `done` 位元組相同）。
  3. 第 3 次 `changes_requested`：`partial`、exit `2`、`result.md` 含最後一封 reply 本文。
  4. `fail`：`partial`、沒有第二次實作者喚醒。
  5. 沒給 verdict：收到 2 次 read-only 提醒後 `partial`；提醒是 `read_only: true` 的 `task`，reviewer inbox 沒有 `type: failure`。
  6. `outcome: partial` 的 `done`、verify 退回的 `done`：不送審（`wake` 次數不變）。
  7. reviewer 在 `judged` 之後改 reply 檔（Review Focus 2）：結果以存下的 verdict 為準。
  8. reopen（`resume` 加新任務）：`send_backs`、`nudges` 為 0，上一段的 `pass` 不讓這一段跳過審查。
  9. 不帶 `--reviewer`：跑 `test/solo-run.test.ts` 的一個案例，比對 inbox 檔與 `status --json` 與修改前位元組相同（用 fixture 檔）。
- [ ] **Step 2: 跑 `npx vitest run test/solo-review-run.test.ts`，預期 FAIL。**
- [ ] **Step 3: 實作** 上面三個方法與 `settle()` 的接線。`state.reviews` 寫入與 `finishLead` 的 `Reviewed-by` 只取本段。`D-13`：送審與修正的喚醒照常計入 `max_rounds`；`max_rounds`／`agent_failed`／`cancelled`／`idle` 時 stage 為 `review` 就把 `report` 寫進 `result.md`，note 含 `review did not finish`。
- [ ] **Step 4: 跑 `npm run typecheck && npx vitest run test/solo-review-run.test.ts test/solo-run.test.ts test/review-gate-run.test.ts`，預期 PASS。**
- [ ] **Step 5: Commit** `feat: review a solo run's done report before it ends`

---

### Task 7：resume 與每個崩潰邊界

**Files:** Modify `src/run-session.ts`（`recover()`、`run()` 的 resume 路徑）、`src/solo-review-io.ts`（提案基準存／還原）、`src/guard.ts`（reviewer 批次時提案區任何改動都還原，D-15）。Test: `test/solo-review-crash.test.ts`（新）、`test/guard-proposals.test.ts`。

**Interfaces:**
- Consumes: Task 6 的三個方法；既有 `recoverRunMail`
- Produces: `saveProposalBaseline(runDir: string, proposalsRoot: string): void`（先寫到暫存目錄，最後 rename，最後寫完成標記）、`restoreProposalBaseline(runDir: string, proposalsRoot: string): boolean`（標記存在才還原，還原後刪基準，回傳是否還原）。`recover()` 在 `recoverRunMail` 之前呼叫後者。resume 的重播規則：stage `review`→重做 `startReview` 的副作用，再看 reviewer claim 狀態決定是等喚醒或 `judgeReview`；`judged`／`silent`→`applyReview`；`closed`→不動；`implementing`→照現有流程。

- [ ] **Step 1: 寫會失敗的測試**（`test/solo-review-crash.test.ts`）：對上面六個 seam 各一個案例，共同斷言：resume 之後只有一封審查信（journal 與 reviewer inbox 各一）、實作者沒有被多喚醒、最終結果與沒崩潰的同一情境相同、exit code 相同。再加：
  - `review:judged` 之後崩潰、reply 檔被刪：resume 仍套用存下的 verdict。
  - 取消（`AbortSignal`）reviewer 喚醒（Review Focus 4）：stage 仍是 `review`，`resume` 重送同一封審查信（同 id），結果正常。
  - `wake:ready` 崩潰且 reviewer 已寫 `pass`：resume **不**再喚醒 reviewer，直接判 `pass`。
  - 提案基準：reviewer 寫了 `proposals/lessons/x.md` 之後、guard 執行之前崩潰；resume 後該檔不存在，實作者的提案保留。
  - v2 state（沒有 `solo_review`）resume：行為與修改前相同。
- [ ] **Step 2: 跑 `npx vitest run test/solo-review-crash.test.ts`，預期 FAIL。**
- [ ] **Step 3: 實作** 上面的重播規則與基準；`fault()` 呼叫點照上表。
- [ ] **Step 4: 跑 `npm run typecheck && npx vitest run test/solo-review-crash.test.ts test/guard-proposals.test.ts test/solo-review-run.test.ts`，預期 PASS。**
- [ ] **Step 5: Commit** `fix: replay every solo review step after an interrupted run`

---

### Task 8：CLI、status、web

**Files:** Modify `src/cli.ts`（`run --reviewer <name>`；`rejectSoloReviewArgs`、`reviewerWorkspaceBlock` 的 exit `1`；preflight 含兩位 agent；同 runtime 的 warn 印 stderr）、`src/status.ts`、`src/attribution.ts`、`web/src/types.ts`、`web/src/client/view.ts`、`web/src/client/ProjectView.tsx`。Test: `test/solo-review-cli.test.ts`（新）、`test/status.test.ts`。

**Interfaces:** Consumes: Task 1、2、6。Produces: `RunOptions.soloReviewer?: string`（`resume` 忽略，改讀 `state.solo_review.reviewer`）。`status` 在 stage 非 `implementing` 時多一行 `review: <stage>` 與 verdict；沒有 `solo_review` 時 `status --json` 的鍵與現在逐位元組相同。

- [ ] **Step 1: 寫會失敗的測試。** 四種拒絕與 shared 拒絕都 exit `1` 且 stderr 是舊計畫表裡的逐字句子；同 runtime 印 warn 且仍開始；`status` 顯示審查中與最後 verdict；沒有 `--reviewer` 的 `status --json` 與 fixture 相同。
- [ ] **Step 2: 跑 `npx vitest run test/solo-review-cli.test.ts test/status.test.ts`，預期 FAIL。**
- [ ] **Step 3: 實作。**
- [ ] **Step 4: 跑 `npm run typecheck && npx vitest run test/solo-review-cli.test.ts test/status.test.ts test/solo-cli.test.ts`，預期 PASS。**
- [ ] **Step 5: Commit** `feat: add run --reviewer`

---

### Task 9：文件與完整驗證

**Files:** Modify `docs/specs/31-solo-reviewer.md`（狀態改為已實作；31.9 末尾加一句指向本計畫）、`docs/specs/README.md`、`docs/commands.md`、`docs/how-it-works.md`、`README.md`（含各自的 `.zh-TW.md`）。

- [ ] **Step 1:** 命令文件寫 `--reviewer` 的條件、退回上限、`partial` 與 exit `2`；how-it-works 寫「審查狀態是一筆紀錄、每次 attempt 有自己的輸出位置」。
- [ ] **Step 2:** 跑 `npm test && npm run lint && npm run check:docs`，預期全部通過；失敗就修，不要改斷言遷就。
- [ ] **Step 3:** 對照 spec 31.6 驗收八條與 31.9 七條，逐條在 PR 描述列出對應的測試名稱。
- [ ] **Step 4: Commit** `docs: describe run --reviewer`

---

## Self-Review 紀錄

- **Spec 覆蓋：** D-01～D-05（Task 1、6、8）；D-06（Task 6 不另 commit）；D-07～D-11（Task 5、6）；D-12（Task 8 warn、Task 6 不呼叫 `crossRuntimeBlock`）；D-13（Task 6）；D-14（Task 1、8）；D-15（Task 3、7）；D-16（Task 5、6）；D-17（Task 6）。31.9：1→Task 3、4；2→Task 7；3、7→Global Constraints 與 Task 1、7；4→Task 4；5→Task 3；6→Task 7。
- **兩處我的決定（請確認）：** (a) reviewer 的信不再經過 `routeOutboxes`，所以 `src/mailbox.ts` 不改，舊計畫的 Task 3 作廢；(b) v5 沒有發行過，不為 #198 的中間格式寫相容。
