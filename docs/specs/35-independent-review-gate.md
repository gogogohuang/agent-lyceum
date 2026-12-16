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
| G-01 | **一次送審 = 一個新的 review id = 一個 attempt。** 不 resume、不重用舊 verdict。入口：`agent-lyceum review submit <impl-run-id> --reviewer <global agent>`。reviewer 必須明確指定，取自 global agent library（同 `call`），不要求是專案成員。 |
| G-02 | **只審已提交的 head。** 實作 Run 必須有已提交的 `result_branch`（不檢查 Run 是否已結束）；`base`＝`result_branch.base`、`head`＝`result_branch.head`。沒有 commit、head 不存在、head 不是該 branch 目前的 tip：拒絕送審。 |
| G-03 | **verify 綁定同一個 head。** 專案有 verify 指令時：實作 Run 的最後一筆 verify 必須 `passed`，且 `git rev-parse <head>^{tree}` 等於它的 `diff_hash`（verify 開始時的工作樹）；不等於（驗證後或驗證中又改檔）、缺證據：拒絕送審；通過時 `verify_head = head`。專案沒有 verify 指令時 `verify_head` 為 `null`，Gate 也不要求。 |
| G-04 | **Review 輸入由 harness 提供。** 「需求包」＝實作 Run 的 `task.md` 全文＋依序的 `followups/*.md`＋head 上的 repo 指引檔（`AGENTS.md`、`CLAUDE.md`，有才算）。直接嵌入原檔，不截斷（總量超過 256 KiB 就拒絕送審，不靜默截斷）；`input_digest`＝sha256(各部分以「標籤＋長度＋位元組」串接)。審查 prompt 另含 base、head、`git diff --stat` 與 diff（超過 256 KiB 只給 stat 並要求 reviewer 用 git 讀）。信件或實作者的 `done` 本文不進 prompt，也不能取代需求包。 |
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
