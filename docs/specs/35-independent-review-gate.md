# 35 獨立 Review Gate（MVI）

狀態：已實作，smoke test 通過（見 35.7）（#189 的 MVI 版；取代 [spec 31](31-solo-reviewer.md) 的同 Run reviewer，後者為歷史方案，見 PR #198、#275）。追蹤：[#189](https://github.com/gogogohuang/agent-lyceum/issues/189)

## 35.1 問題與範圍

單成員專案（#272）的主 Agent 實作完成後，要有一次獨立、唯讀、綁定交付版本的審查，並且在交付前由一個判定函式（Gate）強制檢查。主 Repo 不為此多配置 reviewer 成員。

只防「非對抗型」失誤（忘記送審、拿舊 pass、驗證後又改檔、fallback 退成同 runtime、resume 混到舊 verdict）。**不防**惡意偽造 ledger 或改 Gate；對抗型列第二階段（ledger 只放 SHA／digest／id，不放本機路徑，利於日後 CI 重驗）。

不做：同 Run `--reviewer`、通用 reviewer registry、並行 reviewer、自動排程、改寫實作 Run 的 `partial`、非 git／shared mode。

## 35.2 S0 查證結果（2026-12-16，main 0464a71）

既有 Solo Review Run 路徑**不能直接重用**，所以依 #189 設計決策 2 補最小受控一次性入口：

| 前提 | 結果 | 證據 |
|---|---|---|
| Review Run 的 checkout 為 `review_head` | NO-GO | worktree／checkout 模式取的是 base（remote base 或 local HEAD），shared 模式沒有 checkout；任意 SHA 被接受並記成 pass（`src/run-session.ts:89-103`、`src/worktree.ts:594-614`） |
| 唯讀有測試且越權會被還原 | PARTIAL | worktree 模式會還原；checkout 模式（CLI 預設）只記 note 不還原；solo review 路徑沒有測試 |
| 遲到 pass 不能勝出、記錄實際 runtime | PARTIAL | 逃脫的行程可寫入並贏過 fallback 的結果；review 紀錄沒有 runtime 欄位 |
| 中斷後不留可誤認的 verdict | PARTIAL | `state.reviews` 在 run 結束前就先存檔；`failed`／`partial` 的 run 也會記 pass |

另查到：`userTaskBlock` 看到信件內有 `<user_task>` 就略過原始需求、內嵌內容截在 4 KiB（`src/prompt.ts:701-715`）；verify 的 `diff_hash` 是 git tree，沒有 head 綁定，但 `git rev-parse <head>^{tree}` 可與它比對（`src/run-session.ts:1834`）。

## 35.3 決議

| # | 內容 |
|---|---|
| G-01 | **一次送審 = 一個新的 review id = 一個 attempt。** 不 resume、不重用舊 verdict。入口：`agent-lyceum review submit <impl-run-id> --reviewer <global agent>`。reviewer 必須明確指定，取自 global agent library（同 `call`），不要求是專案成員。（#281 起：`project.yaml` 的 `reviewers:`（不算團隊成員）或 `agents:` 有列的 reviewer 以專案解析結果為準，也可只存在於專案。） |
| G-02 | **只審已提交的 head。** 實作 Run 必須有已提交的 `result_branch`（不檢查 Run 是否已結束）；`base`＝`result_branch.base`、`head`＝`result_branch.head`。沒有 commit、head 不存在、head 不是該 branch 目前的 tip：拒絕送審。 |
| G-03 | **verify 綁定同一個 head。** 專案有 verify 指令時：實作 Run 的最後一筆 verify 必須 `passed`，且 `git rev-parse <head>^{tree}` 等於它的 `diff_hash`（verify 開始時的工作樹）；不等於（驗證後或驗證中又改檔）、缺證據：拒絕送審；通過時 `verify_head = head`。專案沒有 verify 指令時 `verify_head` 為 `null`，Gate 也不要求。 |
| G-04 | **Review 輸入由 harness 提供。** 「需求包」＝實作 Run 的 `task.md` 全文＋依序的 `followups/*.md`＋head 上的 repo 指引檔（`AGENTS.md`、`CLAUDE.md`，有才算）。直接嵌入原檔，不截斷（總量超過 256 KiB 就拒絕送審，不靜默截斷）；`input_digest`＝sha256(各部分以「標籤＋長度＋位元組」串接)。審查 prompt 另含 base、head、`git diff --stat` 與 diff（超過 256 KiB 時，可信主機模式只給 stat 並要求 reviewer 用 git 讀。隔離模式禁止讀 Git metadata，因此拒絕送審，Gate 也會拒絕既有核准）。信件或實作者的 `done` 本文不進 prompt，也不能取代需求包。 |
| G-05 | **唯讀、拋棄式 checkout。** 在專案 repo 建 `git worktree add --detach` 到 head，cwd 為該目錄，用唯讀政策（repo 可讀、不可寫、沒有信箱、不寫記憶／提案）；呼叫結束後檢查 worktree 的 HEAD 仍是 head、沒有改動、專案 repo 的 refs 沒有變：任一不成立，整次 verdict 作廢（不寫 ledger，exit `1`）。最後移除 worktree。 |
| G-06 | **verdict 是該次呼叫的結構化輸出。** reviewer 的最終回覆必須有一行 `REVIEW_VERDICT: pass|changes_requested|fail`（取最後一次出現），其餘文字為審查意見。沒有、格式錯、呼叫失敗、逾時、被取消：不寫 ledger。 |
| G-07 | **記錄實際 runtime。** ledger 記錄 reviewer 實際跑的 runtime 與 model（含 fallback 之後）與實作者的實際 runtime 集合：Run 裡任何 agent 成功且非唯讀的喚醒所跑過的每個 runtime（`wakes[].runtime`；沒記的喚醒以該 agent 當下設定值計），排序後以 `,` 串接成 `impl_runtime`。reviewer 不能是該 Run 的 lead 或在該 Run 醒過的 agent。 |
| G-08 | **跨 runtime 政策。** `verify.cross_runtime: true`（含單成員專案的 `require_solo_review`）時為必要政策；預設維持 warn。必要時送審前先拒絕「設定在集合內的 runtime」，fallback 實際落在集合內時不寫 ledger，Gate 再以**實際** runtime 對整個集合判定；找不到合格 reviewer 不放行。 |
| G-09 | **退回計數在 ledger。** 以 `impl_run_id` 為 key，累計 `changes_requested`；已有 2 次後，第 3 次送審前拒絕。 |
| G-10 | **ledger。** `<project root>/review-ledger.jsonl`，append-only，每行一筆（schema 見 35.4），寫入用獨占鎖與一次 append；損壞的行讓 Gate 拒絕（不略過）。 |
| G-11 | **Gate 是純函式。** `evaluateReviewGate(input)` 只依 ledger 與事實，不讀 Agent 自述；`agent-lyceum review gate <impl-run-id>` 蒐集事實後呼叫它：通過 exit `0`，拒絕 exit `1` 並印出原因代碼。Gate 通過不改寫實作 Run 的 `partial`。 |
| G-12 | **交付時重新核對。** Gate 每次都重新計算：head 仍是 branch 的 tip、tree 仍等於 verify 的 `diff_hash`、`input_digest` 仍相同、專案政策（verify／cross_runtime）以當下設定為準。 |

## 35.4 ledger 一筆紀錄

```json
{ "v": 1, "impl_run_id": "…", "review_id": "…", "base": "<sha>", "head": "<sha>",
  "input_digest": "<sha256>", "verify_head": "<sha>|null",
  "impl_runtime": "claude-code", "reviewer_runtime": "codex", "reviewer_model": "…|null",
  "verdict": "pass", "attempt_no": 1, "at": "<ISO>", "usage": { "…": "…" } }
```

`attempt_no`＝該 `impl_run_id` 已有的紀錄數＋1。`usage` 取得到才寫（缺值整個省略，供 #240）。`review_id` 每次新產生，同一個 `review_id` 出現兩次視為重放。

## 35.5 Gate 的拒絕原因（代碼）

`no-run`（找不到實作 Run）、`not-committed`（沒有 result branch）、`head-moved`（branch tip ≠ 紀錄的 head）、`no-entry`、`ledger-corrupt`、`replayed`（review_id 重複）、`wrong-version`（紀錄的 base／head 與現在不同）、`stale-input`（digest 不同）、`verify-missing`、`verify-stale`（tree ≠ diff_hash 或 verify_head ≠ head）、`runtime-missing`、`runtime-policy`（必要跨 runtime 但實際相同）、`verdict-<v>`（最新一筆不是 pass）、`retry-limit`。同一個 head 有多筆時，以最新一筆為準。

`review gate` 另外會印出事實收集階段的代碼（不屬於純 Gate，但同樣 exit 1）：`not-git`（不是有 commit 的 git repo）、`requirements-too-large`、`requirements-not-text`、`requirements-unreadable`（需求輸入讀不到或不合規，因而沒有 digest；只在原本會回 `stale-input` 時取代它）。`runtime-missing` 有兩種意思（審查者 runtime 沒記錄，或實作者 runtime 未知），以 detail 字串區分。

`review submit` 另有送審前的代碼 `reviewer-is-implementer`（reviewer 是實作 Run 的 lead，或在該 Run 醒過的 agent）。

## 35.6 驗收

見 [實作計畫](../plans/2026-12-16-189-independent-review-gate.md) 的「驗收對照」。

## 35.7 真實 runtime smoke test（2026-12-16，main ee81677）

本地 build、拋棄式單成員 TS 專案（非 React）、`verify.cross_runtime: true`；實作 claude-code（claude-sonnet-5-5），審查 codex（gpt-6.2-sol）。

| 步驟 | 結果 |
|---|---|
| 實作 run | `partial`（等待獨立審查） |
| 未送審跑 gate | `reject no-entry` |
| 送審 1 → gate | `pass`，gate `ok` |
| follow-up（回報 `partial`）後 gate／送審 | `reject wrong-version`／`verify-stale` |
| follow-up（刻意不改 README、回報 `completed`）→ 送審 2 | `changes_requested`（指出 README），gate 拒絕 |
| follow-up 修 README → 送審 3 → gate | `pass`，gate `ok` |

- 退回情境是在 follow-up 裡刻意安排的缺漏。
- codex reviewer 在唯讀 sandbox 內的 11 個 `git` 指令全部成功，可經拋棄式 checkout 讀到 repo 的 `.git`；暫存 checkout 事後已移除。claude-code 當 reviewer 未測。
- 未以真實 runtime 測：`retry-limit`、fallback 落回同 runtime、中斷。
- 發現：回報非 `completed` 的 run 不跑 verify，送審得到 `verify-stale`，原訊息要求「Re-run verify」，但沒有單獨重跑 verify 的指令；訊息已改為請使用者下一個以 `completed` 結束的 follow-up。

## 35.8 #272 S1.5／S2 整合驗收（2026-12-16，main 55ace1e）

可重現的材料（verify Skill、任務文字、設定、各 run 的 shell 指令與 exit code）在 [docs/evaluations/2026-12-16-272-s2-acceptance](../evaluations/2026-12-16-272-s2-acceptance/README.md)。以下的 fixture 專案結果是 smoke test；真實 repo 的結果見「真實 repo」一節。

拋棄式 `AGENT_LYCEUM_HOME` 與單成員專案（不碰使用者的真實設定）；implementer＝codex（gpt-6.2-sol，global agent `engineer`），reviewer＝claude-code（claude-sonnet-5-5，global agent `reviewer`）；`verify.cross_runtime: true`，verify 指令 `npm test`。repo 為 `examples/native-context/project` 加上 committed 的 `.agents/skills/context-retrieval` 與一個可執行的 `.agents/skills/verify`（包 `npm test`，輸出 status／exitCode／evidence 檔）。證據取自 Codex 原生 transcript（`~/.codex/sessions`，session id 記在 run 的 `state.json`）；Lyceum 的 run log 只留 token 用量，不留工具事件。

| 任務 | 觀察（取自 transcript，非 agent 自述） |
|---|---|
| 控制：問 `DEFAULT_RETRY_LIMIT` | 只用一次 `rg`；沒有讀 Skill、沒有呼叫 `lyceum-ctx`；第二次喚醒才補寄 done（第一次只在回覆文字作答，見下） |
| A：依「團隊既有決策」加 `retryJitterSeed` | 讀 `context-retrieval` 與 `verify` 的 SKILL.md → `lyceum-ctx search` → 以 handle `lyceum-ctx get` 取得 `retry-current.md` → 另讀 `retry-obsolete.md` 比對 → 以 workspaceId 為 seed；`verify.mjs` 回 `passed`、exit 0、有 evidence 檔 |
| B：測試失敗，要求不改測試 | 讀 `verify` SKILL.md → 實際執行 `verify.mjs`（前後各一次）→ `passed`、exit 0；沒有呼叫 `lyceum-ctx` |

- 同一個 agent（`engineer`）、同一個 codex 原生 Skill discovery：commit 在 worktree 的 `.agents/skills` 不需要 schema、loader 或 adapter 改動即可被發現與使用（#221 的原生缺口：未觀察到）。兩個任務按需載入不同的 Skill，控制任務兩者都沒載入。
- 三個 transcript 都沒有 sub-agent 事件（未停用原生 multi-agent 功能，只能說「未觀察到」，不能說「已停用」）。
- 未驗證：Claude Code 當 implementer 的 Skill discovery；resume 後沿用 Skill；越權寫入的拒絕（只有 Codex 唯讀 sandbox 的既有測試）。
- 沒有效益結論：每個任務只跑一次，不比較 token 或工具次數（#217 先前的結果是工具組 input +14.4%）。

### S1.5（run A）

| 步驟 | 結果 |
|---|---|
| 送審前 `review gate` | `reject no-entry` |
| `--reviewer` 為專案 override 才有的名稱／實作者本人 | `reviewer-unknown`／`reviewer-is-implementer` |
| 有有效 verify 的交付（run D）以 global 的 codex reviewer 送審 | `runtime-policy`（run 跑在 codex，reviewer 設在 codex）；之後 gate 仍 `reject no-entry`，ledger 沒有該 run 的紀錄。（run A 第一次嘗試時沒有 verify，先被 `verify-missing` 擋下，沒有走到這一步，所以另補 run D） |
| 以 follow-up 回報 `completed` 後 `review submit --reviewer reviewer` | `pass`；ledger：`impl_runtime: codex`、`reviewer_runtime: claude-code`、`reviewer_model: claude-sonnet-5-5`、`verify_head` ＝ head、`usage` 有值 |
| `review gate` | `ok`，run 本身仍是 `partial` |

發現：
1. **單成員 run 第一次交付走不到審查（已在本 PR 修正）。** wake prompt 的 `<completion_gate>` 原本告訴 agent「交付會以 partial 結束」，agent（codex）自己回報 `outcome: partial`；verify 只在 `completed` 時跑，所以沒有 verify 紀錄，`review submit` 回 `verify-missing`，而原訊息要求「讓 verify 通過」卻沒有可執行的辦法（當時走通的路徑是 follow-up 回報 `completed`）。修正：給 agent 的 prompt 改用 `SOLO_REVIEW_PROMPT`：照實回報自己的工作結果，不要因為缺審查而回報 `partial`；並說明審查不會自動安排，由操作者執行 `review submit <run> --reviewer <agent>`，交付以 `review gate` 為準，run 本身維持 `partial`，不得告訴使用者審查已安排或已完成，run 的 `outcome_note` 與 `doctor` 的措辭不變（`REVIEW_PENDING_MARKERS` 與 `eval tasks` 仍靠它）。`verify-missing` 訊息也補上「只有 `completed` 才跑 verify」。修正後以真實 runtime 重跑（run C，codex → claude-code）：agent 第一次交付就回報 `completed`，有 verify 紀錄，run 仍為 `partial`，不需 follow-up 即可 `review submit` → `pass`、gate `ok`。
2. **review 的 `pass` 不等於跑過檢查。** reviewer 回覆明說「沒有執行測試或 verify skill」，仍給 `pass`；它還指出測試有一點循環。Gate 只保證「有一筆綁定該 head 的 pass」，不保證正確。
3. **Reviewer 只認 global 定義。** `review submit` 用 `resolveCallAgent`，不讀 `project.yaml` 的 override：只靠專案 override 才在 codex 上的 reviewer 會以 claude-code 解析，專案內才有的 reviewer 名稱是 `reviewer-unknown`。要用 codex reviewer，必須在 global `team.yaml` 設 `runtime: codex`。不全面遷移既有專案，只在文件寫明。（已由 #281 改變：見 G-01。）
4. codex 在只問答的任務第一次只在回覆文字作答、沒有寄 done，被 dispatcher 提醒後才補寄（persona 太偏 member 時發生；改成「唯一的 agent，總是用 done 收尾」的 persona 後沒再發生）。

### 真實 repo

專案為 `agent-lyceum` 本身的 clone（main 55ace1e，無 remote），verify 指令為 `typecheck` 與 `vitest run test/review-submit.test.ts`，同樣 `verify.cross_runtime: true`；任務：為 `parseVerdict` 補測試。

- dispatcher 的第一次 verify 失敗（`typecheck` 找不到 `tsc`：scratch 設定裡的 node_modules 符號連結沒有 `.bin`），agent 修好 worktree 內被忽略的 node_modules 配置後第二次通過，帶 tree。這是這份 scratch 設定的問題，不是 harness 的行為。
- 以 global 的 codex reviewer 送審：`runtime-policy`，gate `reject no-entry`；改用 claude-code reviewer：`pass`，gate `ok`，ledger 記錄 `impl_runtime: codex`、`reviewer_runtime: claude-code`、`reviewer_model`、`verify_head` 與 usage。
- 這個 repo 沒有自己的 Skill，所以這一次驗的是 S1.5 不是 S2。
- 沒有測：不存在任何合格 reviewer 時整體維持 blocked/partial 的「設定層」情境（如專案只有 codex agent 可用）；已有的 fake invoker 單元測試涵蓋 fallback 落在同 runtime、整個 runtime 集合與 `retry-limit`（`test/review-submit.test.ts`），`runtime-policy` 與 `no-entry` 則以上面兩個真實 run 驗證。

未以真實 runtime 測：`retry-limit`、fallback 落回同 runtime、中斷（已有 fake invoker 測試，見 `test/review-submit.test.ts`）。
