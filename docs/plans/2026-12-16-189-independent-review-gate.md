# 獨立 Review Gate（MVI）實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 單成員專案的主 Agent 實作後，能以一次獨立、唯讀、綁定已提交 head 的審查加上確定性 Gate 判定交付，不新增 reviewer 成員、不改寫實作 Run。

**Architecture:** 新增一個專案層 append-only ledger、一個純函式 Gate、與一個「一次性 review 入口」（拋棄式 detached worktree＋唯讀＋以該次呼叫的結構化輸出回傳 verdict，建立在既有 `callAgent` 上）。兩個 CLI 子命令：`review submit`、`review gate`。不碰 run-session 的狀態機。

**Tech Stack:** TypeScript ESM、Node `fs`、Commander、zod、Vitest（既有 fake invoker）、Biome、pnpm。不新增依賴。

**Spec:** [docs/specs/35-independent-review-gate.md](../specs/35-independent-review-gate.md)（決議 G-01～G-12）。issue：#189（MVI 版）。取代 PR #275（同 Run reviewer，歷史方案）。

## Global Constraints

- Node >=20，macOS 與 Linux；不新增依賴；套件管理用 pnpm。
- 不改實作 Run 的 `state.json`、`partial` 結果、`state.reviews`；不新增 run-session 的 phase 或狀態。不帶這些新命令時所有既有行為、輸出、測試不變，既有測試不改斷言。
- `verify.cross_runtime: true` 的既有 `partial` 防線不得關閉。
- 只支援有 commit 的 git repo；shared／非 git：拒絕並說明。
- ledger 只含 SHA、digest、id、runtime 名稱，不含本機路徑。
- 威脅模型只防非對抗型失誤（spec 35.1）。
- 每個 Task 一個 commit（修正輪另計）；每個 commit 只跑 `npm run typecheck` 與該 Task 點名的測試；完整 `npm test && npm run lint && npm run check:docs` 只在 Task 7。不 push、不發版。
- commit 結尾：`Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`。

## Review Focus

對 PR #275 的審查（request changes）指出、本設計必須在測試裡逐點鎖住的失誤。每一條在擁有它的 Task 有測試。

1. 單成員專案、reviewer 不是專案成員、實作 Run 維持 `partial`：Gate 通過但 `state.json` 沒變。（Task 5、6）
2. `cross_runtime: true` 且 reviewer fallback 後實際 runtime 與實作者相同：Gate 拒絕（`runtime-policy`），不能因設定值不同而放行。（Task 3、5）
3. verify 指令在驗證當下改檔、或驗證後才改檔：送審拒絕（`verify-stale`）；送審內容、verify 證據、交付都是同一個已提交 head。（Task 5）
4. `pass` 之後 branch 又前進（或工作樹被改、digest 變了）：`review gate` 拒絕，不沿用舊 pass。（Task 3、6）
5. 實作者 `done` 文字或任務文字帶有 `<user_task>` 標記、需求超過 4 KiB：reviewer prompt 仍原文帶入需求包；超過上限則拒絕送審，不截斷。（Task 2、5）

---

## 檔案結構

| 檔案 | 責任 |
|---|---|
| `src/review-ledger.ts`（新） | `LedgerEntry` zod schema、`appendEntry`、`readLedger`、`attemptsFor` |
| `src/review-input.ts`（新） | 需求包蒐集、`inputDigest`、reviewer prompt 組裝 |
| `src/delivery-gate.ts`（新） | 純函式 `evaluateReviewGate`；不碰 fs、git、時間 |
| `src/review-facts.ts`（新） | 蒐集實作 Run 的事實（head、tree、verify、runtime、branch tip）給 Gate 與 submit 共用 |
| `src/review-submit.ts`（新） | 一次性 review：前置檢查、拋棄式 worktree、呼叫、解析 verdict、事後檢查、寫 ledger |
| `src/call.ts` | `callAgent` 加 `readOnly`、回報實際 runtime／model |
| `src/cli.ts` | `review submit`、`review gate` |
| `docs/…`、spec README | 說明（中英） |

---

### Task 1: ledger schema 與存取

**Files:** Create `src/review-ledger.ts`；Test: `test/review-ledger.test.ts`（新）。

**Interfaces:**
- Consumes: `atomicWrite`／`appendJsonLine`（`src/fs-util.ts`）、`projectPaths`（`src/paths.ts`）、既有的鎖（`takeLock`／`src/project-lock.ts` 的模式，由實作者選最貼近的）
- Produces:
  - `LedgerEntry`（zod 推導）：欄位與 spec 35.4 完全一致（`v: 1`、`impl_run_id`、`review_id`、`base`、`head`、`input_digest`、`verify_head: string | null`、`impl_runtime`、`reviewer_runtime`、`reviewer_model: string | null`、`verdict`、`attempt_no`、`at`、`usage?`）；`base`／`head` 為完整小寫 commit id（既有 `isCommitId`）。
  - `ledgerPath(home: string, project: string): string` = `<project root>/review-ledger.jsonl`。
  - `appendEntry(path: string, entry: LedgerEntry): void`：獨占鎖＋單次 append；`review_id` 已存在於檔內時丟錯 `replayed`。
  - `readLedger(path: string): { entries: LedgerEntry[]; corrupt: boolean }`：檔案不存在回空；任一行解析失敗 `corrupt: true`（entries 仍回能解析的行）。
  - `attemptsFor(entries: readonly LedgerEntry[], implRunId: string): { total: number; changesRequested: number }`。

- [ ] **Step 1: 寫會失敗的測試。** 往返一筆；`review_id` 重複丟 `replayed`；半截損壞行 → `corrupt: true` 且前面的行仍讀到；不存在的檔案 → `{entries: [], corrupt: false}`；`attemptsFor` 的計數；非 40/64 位十六進位的 head 被 schema 拒絕；兩個並行的 `appendEntry`（以兩個子行程或鎖的單元測試證明）不互相覆蓋。
- [ ] **Step 2: 跑 `npx vitest run test/review-ledger.test.ts`，預期 FAIL。**
- [ ] **Step 3: 實作。**
- [ ] **Step 4: 跑 `npm run typecheck && npx vitest run test/review-ledger.test.ts`，預期 PASS。**
- [ ] **Step 5: Commit** `feat: add the review ledger`

---

### Task 2: 需求包與 input_digest

**Files:** Create `src/review-input.ts`；Test: `test/review-input.test.ts`（新）。

**Interfaces:**
- Consumes: 實作 Run 目錄（`task.md`、`followups/*.md`，路徑慣例見 `src/run-store.ts`、`src/task.ts`）、`git show <head>:<file>`
- Produces:
  - `collectRequirements(runDir: string, repoDir: string, head: string): { parts: { label: string; bytes: Buffer }[]; totalBytes: number }`：順序固定：`task`、`followup:<檔名>`（依檔名排序）、`repo:AGENTS.md`、`repo:CLAUDE.md`（head 上有才算）。總量超過 `REQUIREMENTS_LIMIT = 256 * 1024` 丟 `RequirementsTooLarge`。
  - `inputDigest(parts): string`：sha256 hex；各部分以 `label`、位元組長度、位元組依序串接（長度前綴避免邊界混淆）。
  - `buildReviewPrompt(input: { parts; base: string; head: string; diffStat: string; diff: string | undefined; digest: string }): { system: string; user: string }`：需求包每一部分原文放進分隔清楚的區塊（區塊標記由 harness 產生，內容本身含 `<user_task>` 之類字串也只是內容）；`diff` 為 `undefined` 時 user prompt 說明只給 stat，請用 `git diff <base> <head>` 自己讀；最後要求以 `REVIEW_VERDICT: pass|changes_requested|fail` 單獨一行結尾；說明唯讀。

- [ ] **Step 1: 寫會失敗的測試。** digest 對同樣輸入穩定、改一個位元組就變、`["ab","c"]` 與 `["a","bc"]` 不同（長度前綴）；`followups` 依檔名排序；head 上沒有 `AGENTS.md` 就不算；任務文字含 `<user_task>`、含 6 KiB 內容時，`buildReviewPrompt` 的輸出仍逐位元組含完整任務文字（Review Focus 5）；超過上限丟 `RequirementsTooLarge`；prompt 含 base、head、digest 與 `REVIEW_VERDICT` 說明；diff 為 `undefined` 時含 `git diff` 指示。
- [ ] **Step 2: 跑 `npx vitest run test/review-input.test.ts`，預期 FAIL。**
- [ ] **Step 3: 實作。** 不要 import `src/prompt.ts` 的 `userTaskBlock`（它有 4 KiB 截斷與標記略過）。
- [ ] **Step 4: 跑 `npm run typecheck && npx vitest run test/review-input.test.ts`，預期 PASS。**
- [ ] **Step 5: Commit** `feat: build the review input from the original requirements`

---

### Task 3: 純函式 Gate

**Files:** Create `src/delivery-gate.ts`；Test: `test/delivery-gate.test.ts`（新，fixture 表）。

**Interfaces:**
- Consumes: Task 1 的 `LedgerEntry`、`attemptsFor`
- Produces:

```ts
export type GateReason =
  | "no-run" | "not-committed" | "head-moved" | "no-entry" | "ledger-corrupt" | "replayed"
  | "wrong-version" | "stale-input" | "verify-missing" | "verify-stale" | "runtime-missing"
  | "runtime-policy" | "retry-limit" | "verdict-changes_requested" | "verdict-fail";

export interface GateFacts {
  /** 找不到實作 Run 時為 undefined。 */
  run?: {
    id: string;
    base?: string;
    /** result_branch.head；沒有 commit 時 undefined。 */
    head?: string;
    /** 該 branch 現在的 tip；找不到 undefined。 */
    branchTip?: string;
    /** git rev-parse <head>^{tree}。 */
    headTree?: string;
    /** 最後一筆 verify：是否通過與它的 diff_hash。 */
    verify?: { passed: boolean; diffHash?: string };
    implRuntime?: string;
  };
  inputDigest?: string;           // 現在重新計算的
  verifyRequired: boolean;
  crossRuntimeRequired: boolean;
  ledger: { entries: readonly LedgerEntry[]; corrupt: boolean };
}
export type GateResult = { ok: true; entry: LedgerEntry } | { ok: false; reason: GateReason; detail: string };
export function evaluateReviewGate(facts: GateFacts): GateResult;
```

判定順序固定（第一個不成立的就是 reason）：`no-run` → `not-committed` → `head-moved`（`branchTip !== head`）→ `ledger-corrupt` → 挑出 `impl_run_id` 相同的紀錄 → 有重複 `review_id` 即 `replayed` → 沒有 `head` 相同的紀錄：該 run 有其他 head 的紀錄回 `wrong-version`，完全沒有回 `no-entry` → 取該 head 最新一筆（以檔內順序為準）→ `verdict` 不是 pass：若該 run 的 `changesRequested >= 2` 先回 `retry-limit`（第 3 次送審本來就被拒絕，所以到此為止不會再有新紀錄），否則 `verdict-<v>` → `base` 不同 `wrong-version` → `input_digest` 不同 `stale-input` → `verifyRequired`：`verify` 缺或沒通過 `verify-missing`，`verify_head !== head` 或 `diffHash !== headTree` 為 `verify-stale` → `reviewer_runtime` 空 `runtime-missing` → `crossRuntimeRequired` 且 `reviewer_runtime === impl_runtime` 為 `runtime-policy`。

- [ ] **Step 1: 寫會失敗的 fixture 測試。** 一個「全部合法」的基準 `facts` 回 `ok`；對每個 reason 各改基準的一個欄位得到那個 reason（15 個案例）；同 head 先 pass 後來又有 `fail` → `verdict-fail`；同 head 先 `fail` 後 `pass` → `ok`；Review Focus 2：`crossRuntimeRequired: true` 且 reviewer_runtime 與 impl_runtime 相同 → `runtime-policy`，不同 → `ok`；Review Focus 4：`branchTip` 改成別的 commit → `head-moved`；`verifyRequired: false` 且 `verify_head: null` → `ok`；函式不改動輸入（輸入深度凍結後呼叫不丟錯）。
- [ ] **Step 2: 跑 `npx vitest run test/delivery-gate.test.ts`，預期 FAIL。**
- [ ] **Step 3: 實作。** 純函式：不 import `node:fs`、`node:child_process`、不呼叫 `Date`。
- [ ] **Step 4: 跑 `npm run typecheck && npx vitest run test/delivery-gate.test.ts`，預期 PASS。**
- [ ] **Step 5: Commit** `feat: add the pure review gate`

---

### Task 4: `callAgent` 加唯讀與實際 runtime

**Files:** Modify `src/call.ts`（`CallOptions.readOnly?: boolean`、`CallResult.used?: { runtime: string; model?: string }`、`CallResult.usage?`）；必要時 `src/policy.ts`、`src/prompt.ts`。Test: `test/call-readonly.test.ts`（新）。

**Interfaces:**
- Consumes: 既有 `callAgent`、`runWithFallback`、`readOnlyPolicy`（`src/policy.ts`）
- Produces: `CallOptions.readOnly` 為真時，被呼叫的 agent 在 `dir` 下不可寫（用既有 `readOnlyPolicy` 的概念；不寫記憶、提案、信箱）；`CallResult.used` 為**成功的那一次 attempt** 實際使用的 runtime 與 model（有 fallback chain 時是 fallback 之後的）；沒有 `readOnly` 時行為、prompt、policy 逐位元組不變。

- [ ] **Step 1: 寫會失敗的測試（fake invoker）。** 沒有 fallback：`used.runtime` 是設定的 runtime；有 chain 且第一個失敗、第二個成功：`used` 是第二個的 runtime／model，`tried` 有第一個；`readOnly: true` 時 invoker 收到的 policy 的可寫路徑不含 `dir`；`readOnly` 未設：invoker 收到的輸入與修改前相同（以修改前的快照比對）；既有 `test/call*.test.ts` 不改斷言。
- [ ] **Step 2: 跑 `npx vitest run test/call-readonly.test.ts`，預期 FAIL。**
- [ ] **Step 3: 實作。** `readOnly` 的 policy 在 sandbox 不可用（cursor、無 OS sandbox）時照既有 `sandboxOff` 的處理並在結果中回報 `sandbox: "off"`（Task 5 用事後檢查補強）。
- [ ] **Step 4: 跑 `npm run typecheck && npx vitest run test/call-readonly.test.ts` 與既有 call 測試檔，預期 PASS。**
- [ ] **Step 5: Commit** `feat: let a call run read-only and report the runtime it actually used`

---

### Task 5: 一次性 review 入口 `submitReview`

**Files:** Create `src/review-facts.ts`、`src/review-submit.ts`；Test: `test/review-facts.test.ts`、`test/review-submit.test.ts`（新）。

**Interfaces:**
- Consumes: Task 1～4
- Produces:
  - `collectFacts(input: { home: string; project: string; implRunId: string }): { facts: GateFacts; head?: string; base?: string; verifyHead: string | null; projectDir: string; implRuntime?: string; policy: { verifyRequired: boolean; crossRuntimeRequired: boolean }; runDir: string }`：讀實作 Run 的 `state.json`（`result_branch`、最後一筆 `verify`、`last_wake`／agent 設定的 runtime）、`git rev-parse refs/heads/<branch>`、`git rev-parse <head>^{tree}`、重算 `inputDigest`、專案政策（`verify.commands.length > 0`；`verify.cross_runtime === true` 或 `require_solo_review`）。**只讀**。
  - `submitReview(o: { home: string; project: string; implRunId: string; reviewer: string; invoker?: Invoker; signal?: AbortSignal; say?: (s: string) => void; idGen?: () => string }): Promise<{ ok: true; entry: LedgerEntry } | { ok: false; reason: SubmitRefusal | "call-failed" | "no-verdict" | "voided" | "cancelled"; detail: string }>`
  - `SubmitRefusal` = `GateReason` 中屬於送審前置的子集（`no-run`、`not-committed`、`head-moved`、`verify-missing`、`verify-stale`、`retry-limit`、`runtime-policy`）加 `"not-git"`、`"requirements-too-large"`、`"reviewer-unknown"`。
  - 流程：`collectFacts` → 前置檢查（G-02、G-03、G-08 設定值預檢、G-09）→ 建拋棄式 `git worktree add --detach` 到 head（路徑在 run 的 scratch 目錄下，不寫入 ledger）→ 組 prompt → `callAgent({ readOnly: true, dir: worktree, … })` → 事後檢查（G-05：worktree HEAD、`git status --porcelain` 空、專案 repo 的 `git for-each-ref` 前後相同）→ 解析 `REVIEW_VERDICT`（G-06）→ `appendEntry` → 移除 worktree（`finally`，包含失敗與取消）。`attempt_no` 來自 ledger。

- [ ] **Step 1: 寫會失敗的測試**（`test/review-submit.test.ts`，用臨時 git repo＋假的實作 Run 目錄＋fake invoker；`test/review-facts.test.ts` 測 `collectFacts` 的每個欄位）：
  1. `pass`：回 `ok`，ledger 一行，`head`、`base`、`input_digest`、`verify_head`、`reviewer_runtime` 正確；實作 Run 的 `state.json` 逐位元組不變；專案**沒有**把 reviewer 加成成員（單成員專案）。（Review Focus 1）
  2. `changes_requested` → 在 branch 上新增 commit（模擬修正與重新驗證，更新 verify 記錄與 `result_branch.head`）→ 再送審 → `pass`：兩筆紀錄、`attempt_no` 為 1、2、head 不同；`review_id` 不同。
  3. 已有 2 次 `changes_requested`：第 3 次送審前回 `retry-limit`，不呼叫 invoker。
  4. verify 的 `diff_hash` 不等於 `head` 的 tree（驗證中／後改檔）→ `verify-stale`，不呼叫 invoker。（Review Focus 3）
  5. 沒有 `result_branch`、head 不是 branch tip → 各自的拒絕。
  6. reviewer 在 worktree 改檔、commit、或建立 branch → `voided`，ledger 無新行，worktree 已移除。
  7. invoker 失敗、逾時（`AbortSignal`）、回覆沒有 `REVIEW_VERDICT` 行、格式錯 → 對應結果，ledger 無新行，worktree 已移除。
  8. reviewer 有 fallback chain：第一個失敗、第二個成功，`reviewer_runtime` 是第二個；`cross_runtime: true` 時第二個與實作者同 runtime → 寫入 ledger（紀錄事實），之後 Task 6 的 Gate 回 `runtime-policy`；設定值同 runtime 時送審前就拒絕。（Review Focus 2）
  9. 需求超過 256 KiB → `requirements-too-large`；prompt 逐位元組含完整任務文字（任務含 `<user_task>`、含 6 KiB 內容）。（Review Focus 5）
  10. `reviewer` 不在 global library → `reviewer-unknown`。
  11. 中斷（在 `callAgent` 回傳之前丟錯）→ ledger 沒有新行、worktree 被清掉（`git worktree list` 只剩主 worktree）。
- [ ] **Step 2: 跑 `npx vitest run test/review-facts.test.ts test/review-submit.test.ts`，預期 FAIL。**
- [ ] **Step 3: 實作。** 蒐集事實的函式同時供 Task 6 使用，不要複製。拒絕訊息用人話並帶下一步。
- [ ] **Step 4: 跑 `npm run typecheck && npx vitest run test/review-facts.test.ts test/review-submit.test.ts`，預期 PASS。**
- [ ] **Step 5: Commit** `feat: submit one independent read-only review`

---

### Task 6: CLI `review submit` 與 `review gate`

**Files:** Modify `src/cli.ts`；Test: `test/review-cli.test.ts`（新）。

**Interfaces:**
- Consumes: `submitReview`、`collectFacts`、`readLedger`、`evaluateReviewGate`
- Produces:
  - `agent-lyceum review submit <impl-run-id> --reviewer <agent> [-p <project>]`：成功印 verdict、review_id、實際 runtime，exit `0`（不論 verdict 是 pass 或 changes_requested；放行與否看 Gate）；拒絕／失敗 exit `1` 並印原因；取消沿用 `run` 的取消慣例。
  - `agent-lyceum review gate <impl-run-id> [-p <project>] [--json]`：Gate 通過 exit `0`；拒絕 exit `1`，stdout 有一行 `reject <reason>: <detail>`；`--json` 輸出 `{ ok, reason?, detail?, entry? }`。`review gate` 只讀，不取任何寫入鎖。

- [ ] **Step 1: 寫會失敗的測試。** 用既有 CLI 測試的做法（見 `test/solo-cli.test.ts`）：`submit` 後 `gate` exit 0；Review Focus 4：`pass` 之後在 branch 上再加一個 commit（或改 `task.md`）→ `gate` exit 1，reason 分別為 `head-moved`、`stale-input`；沒有 ledger → `no-entry`；`--json` 形狀；`gate` 對實作 Run 的 `state.json`、`result.md` 逐位元組不變；`submit` 缺 `--reviewer` 退出碼 `1`；既有指令的 `--help` 輸出不變。
- [ ] **Step 2: 跑 `npx vitest run test/review-cli.test.ts`，預期 FAIL。**
- [ ] **Step 3: 實作。** 命令群組用既有 `proposals` 群組的寫法。
- [ ] **Step 4: 跑 `npm run typecheck && npx vitest run test/review-cli.test.ts`，預期 PASS。**
- [ ] **Step 5: Commit** `feat: add review submit and review gate`

---

### Task 7: 文件、驗收對照、完整驗證

**Files:** Modify `docs/commands.md`、`docs/how-it-works.md`（含 `.zh-TW.md`）、`docs/specs/README.md`、`docs/specs/35-independent-review-gate.md`（狀態改為已實作）、`docs/specs/31-solo-reviewer.md`（狀態列加一句：由 35 取代為 MVI，同 Run 方案見 #198／#275）。

- [ ] **Step 1:** 文件寫：流程（實作 Run → verify → `review submit` → `review gate`）、兩個命令、ledger 位置與欄位、拒絕原因表、威脅模型（不防惡意）、為什麼實作 Run 仍是 `partial`、reviewer 取自 global library。雙語標題一致，`npm run check:docs` 通過。
- [ ] **Step 2:** 把下面「驗收對照」的每一行對應到實際測試名稱，寫在 PR 描述；沒有測試的列為缺口。
- [ ] **Step 3:** 跑 `npm test && npm run lint && npm run check:docs && npm run typecheck`，預期全部通過；失敗就修，不改斷言遷就。
- [ ] **Step 4: Commit** `docs: describe the independent review gate`
- [ ] **Step 5（人工，不由自動化完成）：** issue S3 要求的真實 runtime smoke test（一次開發、一次修正、一次複審）需要實際的 runtime 與配額；在 PR 描述標為「未驗證」，並附上手動步驟（`run` → `review submit` → 修正 → `review submit` → `review gate`）。

## 驗收對照（#189 MVI Done ＋ 對 #275 的審查）

| 項目 | 測試 |
|---|---|
| 主 Repo 只配置一個實作 Agent，reviewer 取自 global library，經獨立審查後 Gate 放行；實作 Run 仍是 `partial` | Task 5 #1、Task 6 |
| 正確版本的 pass＋verify 才放行；缺審查、fail、過期 pass、錯誤 head、驗證後又變更、必要跨 runtime 不符：拒絕 | Task 3（15 個案例）、Task 5 #4、#8 |
| changes_requested → 修正 → verify → 新 head 複審 → pass；超過兩次退回不繼續；中斷不復用舊 verdict | Task 5 #2、#3、#7、#11 |
| reviewer 缺需求／版本資訊不通過；唯讀與越權寫入有測試 | Task 2、Task 5 #6、#9、Task 4 |
| 不用 `review` 命令時既有行為不變 | Task 4（未設 readOnly 逐位元組不變）、Task 6（`--help`、`state.json`）、Task 7 完整測試 |
| ledger 預留 usage（缺值省略） | Task 1、Task 5 |
| 審查點 P0：單成員、reviewer 非成員、不改寫實作 Run | Task 5 #1、#10 |
| 審查點 P1-2：以實際 runtime 判定 | Task 3、Task 5 #8 |
| 審查點 P1-3：verify／送審／交付綁同一已提交 head | Task 5 #4、Task 3 `verify-stale` |
| 審查點 P1-4：交付時重新核對，不沿用舊 pass | Task 3 `head-moved`、Task 6 |
| 審查點 P1-5：harness 直接提供需求包並綁 digest | Task 2、Task 5 #9、Task 3 `stale-input` |
