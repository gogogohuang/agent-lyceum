# Solo Playbook Pipeline 實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** solo pipeline 在實作前先依 playbook 自動分類，由 common agent 依 playbook 準則組出 persona、skill、memory 提示與 runtime setting，每個決定與審查結果都留下記錄，事後可用 `eval solo` 統計；reviewer 的 finding 分 blocking／nit 並限定在任務 AC 內，最多 2 輪，之後退回人工。

**Architecture:** 在現有 assemble 之前加一個 `classify` 階段，結果寫成不可變的 `runs/<id>/plan.json`；assemble 套用 plan，但 task 與 follow-up 的 `persona:`／`skills:` 指令優先。確定性的現有 assemble 保留，當備援與 baseline。review 端新增 finding 解析與 verdict 一致性檢查、審查回覆落檔、ledger v2、`state.json` 的 `review_reason`。eval 端新增唯讀的 `eval solo`。

**Tech Stack:** TypeScript ESM、Node `fs`、Commander、zod、Vitest、Biome、pnpm／npm scripts。不新增依賴。

**Spec:** [docs/specs/36-solo-playbook-pipeline.md](../specs/36-solo-playbook-pipeline.md)（決議 D-01～D-12）。沒有 issue 編號。基準：main `530dd75`。

## Global Constraints

- Node >=20，macOS 與 Linux；不新增依賴。
- `solo.pipeline` 關閉、或沒有設 `solo.pipeline.common_agent` 時，既有行為、輸出、測試不變，既有測試不改斷言。**計畫的假設（請確認）：** 沒設 `common_agent` 的專案不呼叫模型，`plan.json` 以確定性路徑產生，`playbook` 為 `unclassified`。規格沒寫這一點。
- 先讓讀取端相容，再讓寫入端寫新格式：Task 1 合併前，不得有任何程式寫 ledger `v: 2` 或 `state.json` 的 `review_reason`。
- `plan.json` 寫入後不再修改；`resume` 只讀它。
- ledger 只含 SHA、digest、id、runtime 名稱，不含本機路徑。
- 唯讀 wake 與 tidy 維持現狀：不 assemble、沒有 manifest。
- 每個 Task 一個 commit（修正輪另計）；每個 commit 只跑 `npm run typecheck` 與該 Task 點名的測試；完整 `npm test && npm run lint && npm run check:docs` 只在 Task 8。不發版。
- commit 結尾：`Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`。
- 真實 runtime 的 smoke test 不在 `/private/tmp/claude-<uid>` 底下做（會讀不到專案的 `CLAUDE.md`／`AGENTS.md`，見 `docs/evaluations/2026-12-16-282-s2-followup/README.md`）。

## Review Focus

兩次獨立審查（codex 的 `code-explorer-reviewer`、claude-code 的 `architect-reviewer`）找出並已修進規格的 13 條。每一條在擁有它的 Task 有測試，審查實作時逐點對照。

| # | 失誤 | Task |
|---|---|---|
| 1 | ledger `v: z.literal(1)` 且 `.strict()`：寫 v2 會讓 `review gate` 拒絕交付、`eval tasks` 報 unknown | 1 |
| 2 | `changes_requested` 沒有可解析 finding 卻被當成 blocking | 2 |
| 3 | `pass` 帶 blocking 且 in-scope 的 finding 直接放行 | 2 |
| 4 | fix 階段收到 nit 與 out-of-scope 意見 | 3 |
| 5 | `resume` 後 `findings` 是空字串，fix 白白用掉一輪 | 3 |
| 6 | 退回確定性路徑時沒有 playbook | 4、5 |
| 7 | `plan_id` 的雜湊含 `reused`，`resume` 後變動 | 4、6 |
| 8 | 分類失敗或審查被拒絕的用量遺失 | 5、7 |
| 9 | 只有 pipeline 寫入 wake 才有 manifest；寫入失敗只留 `manifest_error` | 6 |
| 10 | eval 的 playbook 篩選規則是「第一封帶非空 playbook 的信」 | 7 |
| 11 | task／follow-up 的 `persona:`、`skills:` 與 plan 衝突 | 6 |
| 12 | memory：plan 存固定 id，但每個 wake 重新檢索 | 5、6 |
| 13 | 審查被作廢的原因 eval 讀不到 | 3、7 |

---

## 檔案結構

| 檔案 | 責任 |
|---|---|
| `src/review-ledger.ts` | schema 接受 v1 與 v2（Task 1）；v2 欄位（Task 2） |
| `src/delivery-gate.ts`、`src/eval-tasks.ts` | 兩種版本都讀（Task 1） |
| `src/review-findings.ts`（新） | 解析 `FINDING:` 行、D-09 一致性檢查 |
| `src/review-submit.ts` | 套用一致性檢查、落檔審查回覆、寫 v2 |
| `src/review-input.ts` | reviewer prompt 要求 `FINDING:` 格式 |
| `src/solo-pipeline.ts`、`src/solo-pipeline-run.ts` | fix 只收 blocking in-scope、從檔案讀 finding、`review_reason` |
| `src/run-store.ts` | `state.json` 的 optional `review_reason` |
| `src/plan.ts`（新） | `plan.json` schema、`plan_id`、讀寫 |
| `src/playbook-guideline.ts`（新） | 解析 `playbooks/<name>/PLAYBOOK.md`（專案層優先） |
| `src/classify.ts`（新） | common agent 呼叫、輸出驗證、退回確定性路徑 |
| `src/config.ts` | `solo.pipeline.common_agent` |
| `src/assemble-wake.ts`、`src/assemble.ts`、`src/context-manifest.ts`、`src/run-session.ts` | 套用 plan、指令優先、`origin`、`plan_id`、memory hint |
| `src/eval-solo.ts`（新）、`src/eval-metrics.ts`、`src/cli.ts` | `eval solo`、playbook 篩選讀 `plan.json` |
| `docs/…`（中英） | 說明與升級順序 |

---

### Task 0: Spike S1——runtime setting 與唯讀路徑（不寫程式）

**Files:** 只讀 `src/adapters/*.ts`、`src/call.ts`、`src/run-session.ts`、`docs/specs/24-model-tiers.md`；改 `docs/specs/36-solo-playbook-pipeline.md` 的 36.2、36.8。

- [x] **Step 1:** 查 model、effort 如何傳到 `claude`／`codex`／`cursor` adapter、能否逐 run 指定；與 spec 24 的 `model` 上限怎麼交互。結論寫進 36.8「runtime setting 能改到什麼範圍」，含證據（file:line）。
- [x] **Step 2:** 查 solo run 的唯讀判定路徑（D-07 標為未驗證）：`classify` 判成 `investigate` 時是否有任何機制會讓 run 被擋寫入。結論寫進 36.2。
- [x] **Step 3:** 查 `state.json` 的 zod schema 對未知欄位的處理（D-11 標為未驗證），決定升級順序的寫法。
- [x] **Step 4: Commit** `docs: record the S1 spike results for spec 36`。三個結論若與規格決議衝突，停下來問使用者，不自行改決議。**已完成（e5090c0）：** 三個結論見 spec 36.2；與暫定決議衝突的只有 runtime setting，使用者已決定第一版只選 `tier`。

### Task 1: 讀取端相容 ledger v2 與 `review_reason`（D-12）

**Files:** Modify `src/review-ledger.ts`、`src/delivery-gate.ts`、`src/eval-tasks.ts`、`src/run-store.ts`；Test: `test/review-ledger.test.ts`、`test/delivery-gate.test.ts`、`test/eval-tasks.test.ts`、`test/run-store.test.ts`。

- [ ] **Step 1（先寫失敗的測試）：** ledger 同時有 v1 與 v2 的行時，`readLedger` 不判損壞；`evaluateReviewGate` 與 `eval tasks` 的結果與只有 v1 時相同；`state.json` 帶 `review_reason` 能讀、不帶也能讀。預期現在失敗（`v: z.literal(1)`、`.strict()`）。
- [ ] **Step 2:** `LedgerEntrySchema` 改成 v1／v2 的 discriminated union，v2 的新欄位全部 optional（`findings`、`verdict_adjusted`、`raw_verdict`、`reply_sha256`）。`delivery-gate`、`eval-tasks` 只用兩版共有的欄位。`state.json` 加 optional `review_reason`。**這一步不寫任何 v2。**
- [ ] **Step 3:** 跑 `npm run typecheck` 與上面四個測試檔，通過。
- [ ] **Step 4: Commit** `feat(review): read ledger v2 and review_reason without writing them`

### Task 2: finding 解析與 verdict 一致性（D-08、D-09）

**Files:** Create `src/review-findings.ts`；Modify `src/review-submit.ts`、`src/review-input.ts`、`src/review-ledger.ts`；Test: `test/review-findings.test.ts`（新）、`test/review-submit.test.ts`、`test/review-input.test.ts`。

**Interfaces:**
- Produces: `parseFindings(text): Finding[]`，`Finding = { severity: "blocking" | "nit"; scope: "in-scope" | "out-of-scope"; text: string }`，解析 `FINDING: <blocking|nit> <in-scope|out-of-scope> | <文字>`；`checkVerdict(verdict, findings): { ok: true; verdict; adjusted?: { raw: Verdict } } | { ok: false; reason: "no-findings" | "inconsistent-verdict" }`。

- [ ] **Step 1（先寫失敗的測試）：** 五種情況（對應規格 36.6 第 2 點）：只有 nit→`pass` 且記 `adjusted`；有 blocking in-scope→`changes_requested`；`changes_requested` 無可解析 finding→`no-findings`；`pass` 有 blocking in-scope→`inconsistent-verdict`；`fail` 照常。再加：reviewer prompt 含 `FINDING:` 格式說明，並寫明 nit 與 out-of-scope 不得作為 `changes_requested` 的理由。
- [ ] **Step 2:** 實作 `review-findings.ts`；`submitReview` 在 `parseVerdict` 之後套用 `checkVerdict`，作廢時不寫 ledger、回傳帶 `reason` 的失敗（同 `no-verdict` 的路徑）。
- [ ] **Step 3:** 寫 ledger v2：`findings` 計數、`verdict_adjusted`、`raw_verdict`、`reply_sha256`。審查回覆存 `runs/<impl-run-id>/reviews/<review_id>.md`；ledger 不放路徑。**Task 1 必須已合併。**
- [ ] **範圍：** Step 2、3 只在 `SubmitOptions.structured`（預設 false）為 true 時生效，只有 `runPipelineReview` 會設；手動 `review submit` 的 prompt、`parseVerdict`、`v: 1` ledger 與 stdout 都不變，不存回覆檔。
- [ ] **Step 4:** 跑 `npm run typecheck` 與上面三個測試檔，通過；既有的 `review-submit` 測試不改斷言。
- [ ] **Step 5: Commit** `feat(review): structured findings, verdict consistency and reply files`

### Task 3: fix 階段只收 blocking in-scope，`resume` 可接續，記 `review_reason`（D-10、D-11）

**Files:** Modify `src/solo-pipeline.ts`、`src/solo-pipeline-run.ts`、`src/run-store.ts`；Test: `test/solo-pipeline.test.ts`、`test/solo-pipeline-run.test.ts`。

- [ ] **Step 1（先寫失敗的測試）：** (a) blocking 加 out-of-scope nit：fix 回呼的輸入只含前者；(b) 審查寫進 ledger 後以新的 `driveReviewLoop` 重新進入（模擬 `resume`），fix 輸入從 `reviews/<review_id>.md` 讀出，不是空字串；(c) 審查被作廢（`no-findings`、`inconsistent-verdict`、`not-committed`、`fix-no-change`、`loop-guard`）時 `state.json` 的 `review_reason` 是對應代碼，`review` 為 `skipped`。
- [ ] **範圍：** 手動審查（`v: 1`）沒有回覆檔；安裝時進行中的 run 若已有 v1 `changes_requested`，fix 階段以 `skipped` 與 `reply-missing` 結束，交給人審查。`review_reason` 另有 `reply-missing`、`fix-failed`。
- [ ] **Step 2:** `driveReviewLoop` 不再用局部變數 `findings`；`fix` 步驟從最新那筆 ledger 對應的回覆檔重新解析。`runPipelineReview` 把原因寫進 `state.review_reason`。
- [ ] **Step 3:** 跑 `npm run typecheck` 與兩個測試檔，通過。
- [ ] **Step 4: Commit** `fix(solo): feed only in-scope blockers to the fix round and survive resume`

### Task 4: `plan.json` 與 playbook 準則（D-03、D-06）

**Files:** Create `src/plan.ts`、`src/playbook-guideline.ts`；Test: `test/plan.test.ts`（新）、`test/playbook-guideline.test.ts`（新）。

**Interfaces:**
- Produces: `PlanSchema`（欄位見規格 36.4，`choice.memory = { hint, scopes }`，沒有 `reused`）；`planId(plan)` = `playbook`、`source`、`choice`、`baseline` 正規化 JSON 的 sha256；`writePlan`（寫入後不可覆寫，已存在則丟錯）、`readPlan`；`resolveGuideline(project, name)`：專案層 `projects/<name>/playbooks/<playbook>/PLAYBOOK.md` 優先，其次 `<home>/playbooks/`，缺檔回 `missing`。

- [ ] **Step 1（先寫失敗的測試）：** `plan_id` 對 `at`、`reasons`、`confidence`、`common_agent` 不敏感；對 `choice` 敏感；`writePlan` 第二次丟錯；專案層蓋過全域層；缺檔回 `missing`；`playbook: "unclassified"` 合法。
- [ ] **Step 2:** 實作；`baseline` 只含 persona、skills、`persona_candidates`（不含 memory id）。
- [ ] **Step 3:** 跑 `npm run typecheck` 與兩個測試檔。
- [ ] **Step 4: Commit** `feat(solo): plan.json and playbook guideline resolution`

### Task 5: `classify` 階段與 common agent（D-01、D-04、D-05）

**Files:** Create `src/classify.ts`；Modify `src/config.ts`（`solo.pipeline.common_agent: { runtime?, model?, effort? }`，optional）、`src/run-session.ts`（在第一次 assemble 前呼叫）；Test: `test/classify.test.ts`（新）、`test/solo-pipeline-config.test.ts`。

- [ ] **Step 1（先寫失敗的測試）：** (a) 候選外的 persona／skill 名稱、不可用的 tier、壞 JSON、逾時、呼叫失敗：都退回確定性路徑，`playbook: "unclassified"`、`source: "deterministic"`、有 `fallback_reason`；(b) 已呼叫過模型時 `common_agent.usage` 仍保留；(c) task 的 `persona:`／`skills:` 指令出現在 common agent 的輸入作為固定限制，輸出若與指令衝突以指令為準；(d) task 寫了 `playbook:` 只記成 `declared_playbook`，不影響 `playbook`；(e) 沒設 `common_agent`：不呼叫模型，走確定性路徑；(f) `resume` 不呼叫模型、不重寫 `plan.json`，`log.jsonl` 有 `classify` 事件的 `reused: true`。
- [ ] **Step 2:** 實作 `classify`；模型呼叫沿用 `review-submit` 使用的唯讀 `callAgent` 路徑（實作前先確認該路徑可用），不給寫入權限；原始輸出存 `plan.raw.txt`。runtime setting 第一版只有 `tier`（使用者決定，見 Task 0）：輸出的 `tier` 必須在 `agent.tiers` 內，沒有可用階梯時只能是 `null`；effort 與 sandbox 不動。
- [ ] **Step 3:** `stage-start`／`stage-end` 寫 `classify` 事件。
- [ ] **Step 4:** 跑 `npm run typecheck` 與兩個測試檔。
- [ ] **Step 5: Commit** `feat(solo): classify stage with a validated common agent and deterministic fallback`

### Task 6: assemble 套用 plan（D-07）

**Files:** Modify `src/assemble-wake.ts`、`src/assemble.ts`、`src/context-manifest.ts`、`src/run-session.ts`；Test: `test/assemble-wake.test.ts`、`test/assemble.test.ts`、`test/context-manifest.test.ts`。

- [ ] **Step 1（先寫失敗的測試）：** (a) 沒有 plan（舊 run、功能未啟用）時 manifest 逐位元組不變；(b) 有 plan：載入 plan 選的 persona 與 skill，manifest 每個項目有 `origin`（`plan`／`directive`）與 `plan_id`；(c) task 寫 `persona: none` 或 `persona: X`：指令贏，項目 `origin: directive`；(d) plan 凍結後 `resume --task-file` 加 `skills:`：照常載入且 `plan.json` 位元組不變；(e) `memory.hint` 附加到該 wake 的檢索查詢，各 wake 載入的 id 可以不同，只記在該 wake 的 manifest；(f) 唯讀 wake 與 tidy：不 assemble、沒有 manifest；(g) manifest 寫入失敗：只有 `stage-end` 的 `manifest_error`，run 照跑；(h) `tier`：沒有 lead 信帶 `tier` 時以 plan 的 `tier` 選模型，不超過 `model` 上限；agent 沒有階梯或 plan 的 `tier` 為 `null` 時行為與現在完全相同；lead 信帶 `tier` 時（team 模式）仍以它為準。
- [ ] **Step 2:** 實作；`run-session` 讀 `plan.json` 並傳入 `assembleWake`；既有的指令累積邏輯（`taskDirectives`）不動；`src/run-session.ts:1211` 的 `wakeTier` 在 solo pipeline 下改以 plan 的 `tier` 為來源（沒有 lead 信 `tier` 時）。
- [ ] **Step 3:** 跑 `npm run typecheck` 與三個測試檔；既有測試不改斷言。
- [ ] **Step 4: Commit** `feat(solo): assemble applies the plan, directives still win`

### Task 7: `eval solo` 與 playbook 篩選（36.5）

**Files:** Create `src/eval-solo.ts`；Modify `src/eval-metrics.ts`、`src/cli.ts`；Test: `test/eval-solo.test.ts`（新）、`test/eval-metrics.test.ts`、`test/eval-cli.test.ts`。

- [ ] **Step 1（先寫失敗的測試）：** (a) `eval solo --playbook fix` 對 solo run 讀 `plan.json` 的 `playbook`，不再全是 `unknown`；(b) `unclassified` 單獨一列，不併入任何 playbook 的比率；(c) 樣本少於 5 顯示 `樣本不足`；(d) 分類準確度的代理指標（`declared` 一致率、與 baseline 的差異率、`confidence` 分布）、配置比較只算 `origin: plan`、reviewer 指標（nit 比例、out-of-scope 比例、`verdict_adjusted` 比例、`review_reason` 分布、`exhausted` 比例、下一輪 `pass` 比例）、按階段拆成本（review 成本標 `partial`）、各 wake manifest 的載入彙整；(e) 子命令只讀，不寫 `runs/`；(f) team run 的 `eval --playbook` 行為不變（仍取第一封帶非空 `playbook` 的 lead 信）。
- [ ] **Step 2:** 實作；`--json` 輸出與 `eval tasks` 同風格。
- [ ] **Step 3:** 跑 `npm run typecheck` 與三個測試檔。
- [ ] **Step 4: Commit** `feat(eval): eval solo from plan.json, ledger v2 and manifests`

### Task 8: 文件、驗收對照、完整驗證

**Files:** Modify `docs/commands.md`、`docs/configuration.md`、`docs/how-it-works.md`（含各自的 `.zh-TW.md`）、`docs/specs/36-solo-playbook-pipeline.md`（狀態改為已實作）。

- [ ] **Step 1:** 文件寫：新流程、`solo.pipeline.common_agent`、`PLAYBOOK.md` 的位置與寫法、`plan.json`／`reviews/`／`review_reason`、`eval solo`、finding 格式。**升級順序：** 先升級所有跑 agent-lyceum 的地方，再設 `common_agent`（舊版 binary 讀到 ledger v2 會視為損壞；`state.json` 是 `.passthrough()`，不會拒絕 `review_reason`，所以升級順序只針對 ledger，見 spec 36.2）。雙語標題一致。
- [ ] **Step 2:** 把下面「驗收對照」的每一行對應到實際測試名稱，寫在 PR 描述；沒有測試的列為缺口。
- [ ] **Step 3:** 跑 `npm test && npm run lint && npm run check:docs && npm run typecheck`，預期全部通過；失敗就修，不改斷言遷就。
- [ ] **Step 4: Commit** `docs: describe the solo playbook pipeline`
- [ ] **Step 5（人工，不由自動化完成）：** 真實 runtime 的 smoke test（一次分類、一次 `changes_requested`→fix→複審、一次 `resume` 接續、一次 task 帶 `persona:` 指令）需要實際的 runtime 與配額；在 PR 描述標為「未驗證」，並附手動步驟。

## 驗收對照

| 項目 | 測試 |
|---|---|
| 依 playbook 自動分類，一律自動判斷，`playbook:` 只記錄 | Task 5 (d)、Task 4 |
| common agent 輸出經驗證，失敗退回確定性路徑且仍有 playbook 標籤與用量 | Task 5 (a)(b) |
| playbook 是準則：缺檔、專案層優先 | Task 4 |
| 每個 wake 依 plan 載入；指令優先；memory 每個 wake 檢索 | Task 6 (b)–(e) |
| `resume` 不重判、`plan.json` 不變 | Task 5 (f)、Task 6 (d) |
| reviewer finding 分級，兩個方向的 verdict 一致性 | Task 2 |
| fix 只收 blocking in-scope，`resume` 後仍可接續；最多 2 輪後退回人工 | Task 3 |
| 審查作廢原因可由 eval 讀到 | Task 3 (c)、Task 7 (d) |
| ledger v1／v2 並存時 Gate 與 eval 不壞 | Task 1 |
| eval 只讀；solo run 的 playbook 篩選有效；樣本不足、`unclassified` 單獨列 | Task 7 |
| 未設 `common_agent` 或 pipeline 關閉時既有行為不變 | Task 5 (e)、Task 6 (a)、Task 8 完整測試 |
