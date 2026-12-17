# 36 Solo Playbook Pipeline

狀態：已實作，真實 runtime smoke 尚未驗證。基準：main `530dd75`（0.71.0）。實作計畫：[plan](../plans/2026-12-17-36-solo-playbook-pipeline.md)。這份文件取代的是 solo pipeline 的「assemble」階段設計；`review submit`／`review gate`（[spec 35](35-independent-review-gate.md)）的流程不變，但 ledger 的欄位格式要改，見 D-12。

## 36.1 問題與範圍

現行 solo pipeline（`solo.pipeline.enabled`）是 assemble、implement、review、fix 四步。與期望的流程相比有三個缺口：

1. 沒有「依 playbook 分任務種類」這一步。`playbook` 目前只存在於 team 模式，由 lead 設在寄給成員的 task 上。
2. assemble 是不呼叫模型的關鍵字／glob 打分，最多選一個 persona；memory 靠檢索；skill 只能由 task 或 persona 手動列名；runtime setting 不由它決定。
3. review 的 finding 沒有嚴重度，也沒有「是否在任務驗收條件內」的標記，所以「不吹毛求疵」無法被機制檢查，也無法事後統計。

期望流程：

1. 任務進來（新功能、bug…）。
2. 依 playbook 判斷任務種類。
3. common agent 依 playbook 的**準則**組出 persona、memory、runtime setting、skill。
4. 執行任務，每次 wake 依該決定載入。
5. reviewer 獨立驗證，只擋 blocking 且在任務 AC 內的問題，最多 2 輪。
6. 兩輪後仍有 `changes_requested`，退回人工審查。

**這份規格的另一個目標是 eval**：整個流程每一個決定都要留下記錄，事後可以統計。評估方式定為「只記錄、事後統計」。

不做（列第二階段，見 36.7）：執行中由 agent 主動要求載入、執行中調整 runtime setting、人工標註指令、固定基準任務集、改動 team 模式。

## 36.2 現況查證（main `530dd75`）

| 項目 | 結果 | 證據 |
|---|---|---|
| playbook 的值與作用 | 四個值：`investigate`、`fix`、`feature`、`refactor`。`investigate` 等於唯讀；`feature` 多一個 `Shape` 標題。只認 lead 寄的 task | `src/playbook.ts` |
| assemble 是否呼叫模型 | **否**，註解寫明 deterministic：用 `scorePersonas`／`selectPersona` 選至多一個 persona | `src/assemble.ts:67` |
| 每次 wake 的記錄 | **只有 pipeline 的寫入 wake 才有**：唯讀 wake 與 tidy 不走 assemble（`pipelineAssemble` 為 `!readOnly` 且非 tidy）；manifest 寫不進去時只在 `stage-end` 事件留下 `manifest_error`，run 照跑。有的 wake 其 `context-manifest.json`（`schema_version: 2`）每個項目有 `kind`、`reason`、`shown`（`true`／`false`／`null`），`score` 只有 memory 項目有，另有 `persona_candidates`、`dropped`、`context_sha256` | `src/context-manifest.ts`、`src/run-session.ts:1060-1066,1125-1147` |
| review 迴圈 | `nextReviewStep` 只依 ledger；結果 `pass`／`exhausted`／`fail`／`skipped`，非 `pass` 即 `needs_human_review` | `src/solo-pipeline.ts` |
| verdict 的值 | 只有 `pass`、`changes_requested`、`fail`，沒有 finding 層級的欄位 | `src/review-submit.ts:36-44` |
| ledger 一筆 | 有 `verdict`、`attempt_no`、`impl_runtime`、`reviewer_runtime`、`usage`；沒有 finding 數量或嚴重度 | spec 35 的 35.4 |
| eval 的 playbook 篩選 | playbook 取自 run 裡 lead 寄出的信中**第一封帶非空 `playbook` 的**（不是字面上的第一個 task）。solo run 沒有 lead 寄出帶 playbook 的信，依程式推得全部會是 `unknown`（未用 solo 實跑驗證） | `src/eval-metrics.ts:58-65`、`docs/commands.md` 的 eval 段 |
| runtime setting 怎麼傳到 adapter（S1，已查，只讀程式、未實跑） | `claude` 用 `--model`、`--effort`，`codex` 用 `-m` 與 `-c model_reasoning_effort=…`，`cursor` 只有 `--model`、**沒有 effort**，值都取自傳進去的 agent 物件。每個 wake 的 model 已有逐 wake 機制：[spec 24](24-model-tiers.md) 的 `candidatesFor(agent, tierModel)` 依 lead 在 task 上標的 `tier` 選階梯上不超過 `model` 上限的模型。**但 `tier` 只認 lead 寄出的 task，solo run 沒有 lead 信，所以現在 solo 永遠用上限。** `effort` 沒有逐 wake 的路徑（spec 24 把每個 tier 各自的 effort 列為非目標），要改要動 `Candidate` 與 adapter 的輸入 | `src/adapters/claude.ts:94-95`、`src/adapters/codex.ts:141`、`src/adapters/cursor.ts:146`、`src/fallback.ts:5-15,24`、`src/run-session.ts:1202-1212` |
| solo run 的唯讀判定（S1，已查，只讀程式） | `readOnly = coordinate \|\| (solo 且 review_target) \|\| (agent 不是 lead 且信件帶 playbook／read_only)`。solo agent 本身就是 lead，所以第三項對它不成立：**沒有任何機制會因 playbook 讓 solo run 變唯讀**，D-07 的「分類不改變唯讀」與現狀一致 | `src/run-session.ts:1000` |
| `state.json` 對未知欄位（S1，已查） | schema 結尾是 `.passthrough()`，舊版 binary 讀到 `review_reason` 不會拒絕、也會保留；只有 `schema_version` 比它懂的新才會丟錯。**ledger 不同**：`LedgerEntrySchema` 是 `.strict()` 加 `v: z.literal(1)`，舊版 binary 讀到 v2 一定判損壞 | `src/run-store.ts:346`、`src/review-ledger.ts:12-29` |

## 36.3 決議

| # | 內容 |
|---|---|
| D-01 | **新增 `classify` 階段，每個 run 一次，在第一次 assemble 之前。** 一律自動判斷：不論 task file 有沒有寫 `playbook:`，都由 common agent 判斷。`resume` 沿用該 run 已有的 `plan.json`，不重判；「沿用」只記在 `log.jsonl` 的 `classify` 事件（`reused: true`），**不寫回 `plan.json`**。`plan.json` 寫入後不再修改。 |
| D-02 | **task file 的 `playbook:` 不參與決定，只記錄為 `declared`。** 這是為了給 eval 一小組免費的「正確答案」。 |
| D-03 | **playbook 是挑選 context 的準則，不是固定的 context 組合。** 準則放在 `playbooks/<name>/PLAYBOOK.md`：專案層 `projects/<name>/playbooks/` 優先，其次 `<home>/playbooks/`（與 skill 同一種解析規則）。內容是自然語言，說明這類任務該優先什麼 persona、memory、skill，以及 runtime setting 的取向。四個內建名稱沿用 `PLAYBOOKS`。檔案缺失時退回 D-06 的確定性路徑，並記 `playbook_guideline: missing`。 |
| D-04 | **common agent 是一次唯讀的模型呼叫。** 輸入：task 全文、四個 playbook 的準則、候選清單（persona 名稱與 `persona.yaml` 摘要、skill 名稱與 SKILL.md 首段、memory 檢索命中的 id 與摘要、該 agent 可用的 tier（`agent.tiers`，見 spec 24；沒有階梯或不足兩階時不提供）。task file 與 follow-up 裡的 `persona:`、`skills:` 指令當作**固定限制**一併給它，它只能在指令之外補選。輸出是一段結構化 JSON：`playbook`、`persona`、`skills[]`、`memory`（`{ hint, scopes }`：一段附加到每個 wake 檢索查詢的關鍵字，以及要搜的記憶範圍；**不是固定的 id 清單**）、`tier`（`low`／`mid`／`high`，沒有可用階梯時為 `null`）、`reasons`（每個選擇一句）、`confidence`（0 到 1）。模型與 effort 由新設定 `solo.pipeline.common_agent` 指定。 |
| D-05 | **harness 驗證輸出，不信任它。** persona、skill、memory id 必須在候選清單內；`tier` 必須是該 agent 可用的 tier（階梯至少兩階且 `model` 在階梯上；沒有可用階梯時只能是 `null`），所以選到的 model 永遠不超過 `model` 上限；JSON 壞掉、逾時、呼叫失敗：整個決定退回 D-06，記 `fallback_reason`。現有 assemble 只產生 persona、skill、memory，**不產生 playbook**（`src/assemble-wake.ts`），所以退回時 `plan.json` 的 `playbook` 記為 `unclassified`（不是 `PLAYBOOKS` 的值，eval 單獨一列）。已經呼叫過模型時，`common_agent` 區塊（含 `usage`）照樣保留。common agent 不能讀寫 repo。 |
| D-06 | **確定性路徑保留，當作備援與基準。** 現有的 `assemble`（打分選 persona、檢索 memory、task／persona 的 skill）原樣保留。每個 run 不管 common agent 成不成功，都另外算出「確定性選擇」並記進 `plan.json` 的 `baseline`，不花模型呼叫。eval 用它比較 common agent 的選擇有沒有不同。 |
| D-07 | **每次 pipeline 寫入 wake 依該 run 的決定載入。** assemble 階段套用 `plan.json`：載入選定的 persona 與 skill、套用 `tier`（該 wake 沒有 lead 信帶 `tier` 時以 plan 的 `tier` 取代，經 spec 24 的 `candidatesFor(agent, modelForTier(...))` 選模型；冷卻與降級順序照 spec 24，現行 `src/run-session.ts:1211` 只讀 lead 信的 `tier`，solo 永遠用上限，所以這裡要加 plan 為來源），並把 `memory.hint` 附加到該 wake 的記憶檢索查詢。唯讀 wake 與 tidy 維持現狀，不 assemble、沒有 manifest。**指令優先於 plan：** task file 與每個 `resume --task-file` follow-up 的 `persona:`／`skills:` 仍照現行行為每個 wake 重新讀取（`src/run-session.ts:1075-1089`）並蓋過 plan 的選擇，plan 凍結後才加的指令照常生效，且不改 `plan.json`。manifest 每個項目多記 `origin`（`plan` 或 `directive`）與 `plan_id`；eval 比較「選擇 vs baseline」時只算 `origin: plan` 的項目。**memory 每個 wake 仍依當下未讀信件檢索**（現行行為，`src/run-session.ts:1068`），所以各 wake 載入的 id 不要求相同，實際載入的 id 只記在該 wake 的 manifest。**分類結果不改變 run 是否唯讀**：common agent 把一個要改碼的 task 判成 `investigate`，不會讓它被擋寫入（唯讀仍只看 task 的 `read_only: true`；S1 已讀程式確認 solo run 沒有因 playbook 變唯讀的機制，見 36.2）。**一個 run 一個決定，不在 wake 之間改。** |
| D-08 | **reviewer 的 finding 有結構。** reviewer 最終回覆的每條意見一行：`FINDING: blocking\|nit in-scope\|out-of-scope \| <文字>`。`in-scope` 指在 task 的驗收條件內。reviewer 的 prompt 明示：nit 與 out-of-scope 的意見只記錄，不能作為 `changes_requested` 的理由。 **只適用於 solo pipeline 的審查；手動 `review submit`（spec 35）不變：** 同樣的 reviewer prompt、不做一致性檢查、ledger 仍是 `v: 1`、不存回覆檔。 |
| D-09 | **harness 檢查 verdict 與 finding 是否一致，兩個方向都檢查。** `changes_requested` 必須至少有一條 `blocking` 且 `in-scope` 的 finding。只有 nit 或 out-of-scope 時，verdict 視為 `pass`，ledger 記 `verdict_adjusted: true` 與 `raw_verdict`。`changes_requested` 卻沒有任何可解析的 `FINDING` 行時，**整次審查作廢**，同現有的 `no-verdict`：不寫 ledger，pipeline 以 `skipped` 結束並 `needs_human_review: true`，原因 `no-findings`；不當成 blocking，也不自動重送。**反方向：** `pass` 卻列了 `blocking` 且 `in-scope` 的 finding 時同樣整次作廢，原因 `inconsistent-verdict`，不放行（現行 `parseVerdict` 只看最後一行 `REVIEW_VERDICT`，不然這種 `pass` 會直接通過 `review gate`）。`fail` 照常。**只適用於 solo pipeline 的審查；手動 `review submit` 不做這個檢查。** |
| D-10 | **最多 2 輪，之後退回人工。** 沿用 `max_review_rounds`（1 或 2，預設 2）與 `exhausted`／`needs_human_review`。run 仍顯示 `completed`，要看 `review`；這點不改，見 36.8。**fix 階段的輸入只含 `blocking` 且 `in-scope` 的 finding**；nit 與 out-of-scope 只留在記錄，不交給實作者（現行 `src/solo-pipeline-run.ts` 把整段回覆交給 fix，要改）。**finding 要存在 `resume` 後還讀得到的地方：** 每個被記錄的審查，完整回覆存為 `runs/<id>/reviews/<review_id>.md`（只放 run 資料夾；ledger 不放路徑，只記 `reply_sha256`），fix 階段從該檔重新解析。`resume` 一個已 `done`、pipeline 已開啟但 `state.review` 尚未記錄的 solo run，會重新進入審查迴圈（不再印「already finished」），從 ledger 與回覆檔接續。現行的 `findings` 是 `driveReviewLoop` 內的局部變數（`src/solo-pipeline.ts:46`），審查寫進 ledger 後行程被殺、再 `resume` 時為空字串，fix 會收到空內容，以 `fix-no-change` 結束並白白用掉一輪。**回覆檔與 ledger v2 只由 solo pipeline 的審查寫入；手動 `review submit` 不寫。** 安裝時進行中的 run 若已有 v1 的 `changes_requested` 審查，就沒有回覆檔：fix 階段以 `skipped` 與 `reply-missing` 結束，交給人審查。 |
| D-11 | **記錄是 eval 的唯一資料來源。** 新增 `runs/<id>/plan.json`（36.4）、`runs/<id>/reviews/<review_id>.md`（D-10），ledger 增加 v2 欄位（36.4），`log.jsonl` 增加 `stage-start`／`stage-end` 的 `classify` 事件（含 `reused`）。**`state.json` 新增 optional 的 `review_reason`**：`review` 為 `skipped` 時的原因代碼（`not-committed`、`no-verdict`、`no-findings`、`inconsistent-verdict`、`fix-no-change`、`loop-guard`、`reply-missing`、`fix-failed`，其餘沿用 `submitReview` 的原因代碼）；現行原因只在會輪替的 `log.jsonl` 的 `pipeline` 事件裡，eval 讀不到。S1 已確認 `state.json` 是 `.passthrough()`，舊版 binary 不會拒絕這個欄位；只有 ledger v2 會讓舊版判損壞，升級順序只需針對 ledger。eval 子命令只讀，不寫 `runs/`。 |
| D-12 | **ledger v2 要先讓現有的讀寫都相容。** `LedgerEntrySchema` 現在是 `v: z.literal(1)` 且 `.strict()`（`src/review-ledger.ts`）：寫入會拒絕 v2，讀到 v2 會把整個專案的 ledger 判成損壞，`review gate`（`src/delivery-gate.ts`）因此拒絕交付，`eval tasks` 把 review 報成 unknown。實作必須同時：schema 接受 v1 與 v2、`submitReview` 寫 v2、`delivery-gate` 與 `eval-tasks` 兩種都讀，並先於任何會寫 v2 的程式合併。舊版 binary 讀到含 v2 的 ledger 會視為損壞，升級說明要寫明先升級 CLI（順序同 `solo.pipeline` 鍵）。 |

## 36.4 記錄格式

`runs/<id>/plan.json`：

```json
{ "v": 1, "plan_id": "<sha256 of {playbook, source, choice, baseline}>", "run": "<id>", "at": "<ISO>",
  "declared_playbook": "fix|null", "playbook": "fix|unclassified", "source": "common-agent|deterministic",
  "fallback_reason": null, "playbook_guideline": { "fix": "<sha256>|missing" },
  "choice": { "persona": "frontend|null", "skills": ["a"], "memory": { "hint": "…", "scopes": ["project"] },
              "tier": "mid" },
  "reasons": { "playbook": "…", "persona": "…", "skills": "…", "memory": "…", "tier": "…" },
  "confidence": 0.72,
  "baseline": { "persona": "frontend|null", "skills": ["a"], "persona_candidates": [] },
  "common_agent": { "runtime": "codex", "model": "…", "usage": {}, "output_sha256": "<sha256>" } }
```

`plan.json` 寫入後不再修改。`plan_id` 是 `playbook`、`source`、`choice`、`baseline` 的正規化 JSON 的雜湊，不含 `at`、`reasons`、`confidence`、`common_agent`。`source` 為 `deterministic` 時 `choice` 等於 `baseline`，`playbook` 為 `unclassified`；只要呼叫過模型，`common_agent` 區塊（含失敗那次的 `usage`）就保留，沒呼叫過才省略。`output_sha256` 是模型原始輸出的雜湊，原文放在 `plan.raw.txt`。

ledger 一筆在 spec 35 的 v1 之上多 v2 欄位，缺值整個省略：

```json
{ "v": 2, "…": "…", "findings": { "blocking": 1, "nit": 3, "in_scope": 3, "out_of_scope": 1 },
  "verdict_adjusted": false, "raw_verdict": "changes_requested", "reply_sha256": "<sha256>" }
```

讀 ledger 的程式必須接受 `v: 1` 與 `v: 2` 並存。

## 36.5 eval 要回答什麼（只記錄、事後統計）

新增 `eval solo [-p name] [--playbook type] [--window n] [--run id] [--json]`，只讀。`--playbook` 對 solo run 改讀 `plan.json` 的 `playbook`，不再是 `unknown`。樣本少於 5 時顯示 `樣本不足`，與現有 eval 一致。`playbook` 為 `unclassified` 的 run 單獨一列，不併入任何 playbook 的比率。

| 問題 | 代理指標（因為沒有人工的正確答案） |
|---|---|
| 分類準確度 | (a) 有 `declared_playbook` 的 run：`declared` 等於 `playbook` 的比例（唯一接近真值的指標，樣本可能很少）。(b) common agent 與 `baseline` 在 persona／skill 上不同的比例。(c) `confidence` 分布。 |
| 配置有沒有幫助 | 按 `playbook` 與「選擇是否不同於 baseline」分組，比較乾淨完成率、輪數、`sentBack`、token。**是相關，不是因果**；任務難度不同，沿用 `eval changes` 的限制說明。 |
| reviewer 品質 | nit 佔全部 finding 的比例、out-of-scope 的比例、`verdict_adjusted` 的比例、`skipped` 之中各 `review_reason` 的分布（取自 `state.json`，含 `no-findings`、`inconsistent-verdict`）、`exhausted` 的比例、第一輪 `changes_requested` 後下一輪 `pass` 的比例。 |
| 成本與效率 | 按階段（classify、implement、review、fix）拆 token 與時間；classify 的用量取自 `plan.json`（含退回確定性路徑的那次呼叫），review 取自 ledger 的 `usage`。被拒絕、失敗或沒有 verdict 的審查呼叫不寫 ledger（`src/review-submit.ts`），所以 review 成本是**部分**數字，`eval tasks` 已用 `reviewCost: partial` 標示同一個限制。 |
| 載入了什麼 | 彙整各 wake 的 manifest：每種 `kind` 的項目數與位元組數、`shown: false`（被 selector 丟掉）的數量、`persona_selected` 的分布、`missing_skills`。 |

## 36.6 驗收

`npm test && npm run lint && npm run check:docs && npm run typecheck`。未設定 `common_agent` 時不呼叫模型，記錄 `unclassified`。

1. 單元測試：`plan.json` 的驗證——候選外的名稱、不可用的 tier、壞 JSON 都退回確定性路徑並記 `fallback_reason`。
2. 單元測試：D-09／D-10 的五種情況：只有 nit（改判 `pass`，記 `verdict_adjusted`）、有 blocking 且 in-scope（`changes_requested`）、`changes_requested` 但無可解析 finding（作廢，`no-findings`）、`pass` 卻有 blocking 且 in-scope（作廢，`inconsistent-verdict`）、blocking 加 out-of-scope nit（fix 的輸入只含前者）。
3. `resume` 不重判：`plan.json` 的位元組與 `plan_id` 不變，`log.jsonl` 有 `classify` 事件的 `reused: true`。
4. ledger 同時有 v1 與 v2 的行時，`review gate`、`delivery gate`、`eval tasks` 的結果與只有 v1 時相同；`submitReview` 寫出 v2。
5. `eval solo --playbook fix` 對 solo run 不再全部落在 `unknown`；不足 5 個樣本時顯示 `樣本不足`。
6. 分類呼叫逾時或回壞 JSON 時：`plan.json` 的 `playbook` 為 `unclassified`、`source` 為 `deterministic`、`common_agent.usage` 仍有值。
7. `resume`：審查寫進 ledger 後行程被殺，`resume` 的 fix 輸入從 `reviews/<review_id>.md` 讀出，不是空字串。
8. 指令：task file 寫 `persona: X` 時，manifest 該項目 `origin: directive`，且 eval 的「選擇 vs baseline」不計入它；plan 凍結後 `resume --task-file` 加的 `skills:` 照常載入，`plan.json` 位元組不變。
9. 真實 runtime 的 smoke test：不在 `/private/tmp/claude-<uid>` 底下做（會讀不到專案的 `CLAUDE.md`／`AGENTS.md`，見 `docs/evaluations/2026-12-16-282-s2-followup/README.md`）。

## 36.7 第二階段

- 執行中由 agent 主動要求載入 memory／skill，以及執行中調整 runtime setting；逐 wake 的 effort（沒有現成路徑，要改 `Candidate` 與 adapter 的輸入，`cursor` 沒有 effort）；sandbox。
- `eval label`：讓人對抽出的樣本標「分類對／錯」「finding 有效／無效」，存回 run 記錄。要真正量準確度必須有這個，或下一項。
- 固定基準任務集：已知答案的任務，每次改流程就重跑比較（形式可參考 `docs/evaluations/`）。

## 36.8 待確認

| 問題 | 負責 | 暫定 |
|---|---|---|
| D-02：`playbook:` 只記錄、不參與決定，是否同意？ | 使用者 | 同意 |
| common agent 用哪個 model／effort？成本上限？ | 使用者 | 用較小的模型、低 effort |
| runtime setting 第一版調什麼？ | 已決定（使用者，2026-12-17） | 只選 `tier`（沿用 spec 24，model 不超過上限）；effort 與 sandbox 不動，列第二階段 |
| `PLAYBOOK.md` 的內容由誰寫、放哪個層級？ | 使用者 | 先寫四份專案層的短文 |
| 兩輪後 run 仍顯示 `completed`，是否改成別的 outcome？ | 使用者 | 不改（會影響 `status`、web、`clear`、`tidy`），靠 `review` 與 `needs_human_review` |
| 其餘 playbook 值是否要加（例如 `docs`、`test`）？ | 使用者 | 沿用四個 |
| `investigate` 分類是否該讓 run 變唯讀？ | 使用者 | 不改（見 D-07），唯讀仍由 task 的 `read_only: true` 決定 |
