# #274 任務觀測對帳

2026-12-17，agent-lyceum 0.71.1 加上本分支變更，基底 #299 `1a11b02`，Node 22.23.4。先跑離線 fixture，再唯讀查詢既有資料。沒有喚醒模型或改寫 run。

## 真實樣本

[#282 的歷史驗收](../2026-12-16-282-s2-followup/README.md) 保留選錄逐字稿。指定的暫存 home 已不在本機，無法從逐字稿還原完整 state、ledger 或 gate。以下是另一筆本機 Solo run，**#282 新流程對帳仍待原始資料**。

用 `node --import tsx src/cli.ts eval tasks -p <project> --run <id> --json` 和相同參數的 `eval solo` 取得 [tasks.json](tasks.json) 和 [solo.json](solo.json)。移除名稱、時間戳和期間。run 代號取原始 ID 的 SHA-256 前 12 碼，head 與 review 依首次出現順序代換。兩次查詢前後，run 目錄所有一般檔案的雜湊清單一致。

| run-3786933dfb1e | 來源與對帳 |
|---|---|
| 任務 | 1 個 partial，重開 2 次，5 個 wake，0 retry、0 fallback。verify 曾失敗 1 次，最後通過。舊資料無 review_fix 標記，明確標記的修正輪次為 0 |
| 實作 | Claude Code claude-sonnet-5-5。5 筆共 1,602,143 ms，output 81,505 |
| head-1，review-1 | 同 runtime 的 pass，output 2,542，首審獨立性不成立。首審分母 0，缺 1 |
| head-2、head-3，review-2、review-3 | Codex gpt-6.2-sol 各退回一次，合計 output 15,459。三筆均為 v1，無 findings |
| 最終 | review changes_requested，查詢時 gate rejected，原因 head-moved。可交付 0/1 |
| 缺值 | 0/5 個 wake 有可辨識的 context manifest。無對照、獨立標註、恢復或學習證據。審查耗時未知，成本 partial |

逐 runtime 比對 `tasks[0].tokens` 和 `groups[0].cost.implement.byRuntime`、`tasks[0].reviewTokens` 和 `groups[0].cost.review.byRuntime`，各欄位與樣本數相等。混合 runtime 的 Solo 階段純量為 null。

## 跨專案分母核對

另以編譯後的 CLI 逐一讀取 8 個本機專案，其中 6 個有實作任務。共 27 筆任務，另有 4 筆 tidy，其中 3 筆帶有 solo_agent。修正後逐專案比對 `eval tasks` 中 mode 為 solo 的 ID 集合及 `eval solo` 的 runs，19 筆完全吻合。另兩筆有 manifest 的 Solo 任務分別為首審通過且 gate 放行，以及兩次退回後 exhausted、gate 因 retry-limit 拒絕。兩者 outcome 都是 completed。這些樣本僅列去識別化彙總。

## 離線 fixture

`node_modules/.bin/vitest run test/eval-tasks.test.ts test/eval-solo.test.ts test/eval-cli.test.ts`。各組為獨立的合成資料。

| 案例 | 預期 |
|---|---|
| fixed、same、stale、skipped、missing、failed、passed | 重複 run 和 ledger 去重後 7 筆。首審通過 1/6，缺 1。修正成功 1/4，same 沒換 head、skipped 缺回覆、stale 被 gate 擋下 |
| fallback 測試 a | 3 次嘗試，前兩次失敗，切換模型 1 次，重試 1 次 |
| before、after、unknown、different、stale | 只有 1 對，樣本不足。4/5 有 manifest。更新後再犯 1/2，另有 1 筆未知。未載入、已提供和未知各 1 筆，1 筆有執行證據 |
| legacy | 無 head 的舊任務可用明示 null 標註，AC 通過 0/1，無 session 恢復成功 1/1 |

## Offline evidence v1

`eval tasks --evidence labels.json --json` accepts an operator-supplied JSON file up to 4 MiB. All fields below the run and head are optional. Use opaque evidence IDs. Keep raw prompts, transcripts and private paths out of this file. The following synthetic row illustrates the format.

```json
{
  "v": 1,
  "tasks": [{
    "run": "after",
    "head": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "attempts": [{"round": 1, "attempt": 0, "head": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}],
    "requiredAC": {"A": true, "B": null},
    "acceptance": {"source": "independent-test", "passed": true},
    "recoveryWithoutSession": true,
    "humanIntervention": false,
    "control": {"task": "case-1", "start": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "model": "m1", "budget": "2 rounds", "arm": "candidate"},
    "learning": [{
      "id": "E1", "trigger": "C1", "kind": "skill", "version": "2",
      "digest": "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
      "proposal": "P1", "adopted": true, "tidy": "T1",
      "phase": "after", "triggered": true, "repeated": false, "executionEvidence": "test-1"
    }]
  }]
}
```

- One label per run. Supply its recorded result head, or null only for a run without a result head. A mismatch suppresses all labels for that task. An attempt head also needs a matching round and attempt where metrics exist. The file is a manual attestation. The CLI does not run tests or verify the supplied controls or evidence references.
- Pair exactly one baseline with one candidate matching task, start commit, model and budget. Use the same target lesson ID, trigger, kind (memory or skill), version and digest for the before and after rows. The digest identifies the update under evaluation. Differences are candidate minus baseline. Each metric reports its own usable sample size. Fewer than five is insufficient.
- Acceptance source can also be human. False release uses independently failing cases with a known gate. False rejection uses independently passing cases with a known gate. Omit recoveryWithoutSession when no recovery label is available. Use null for an observed recovery with unknown result.
- Context coverage counts wake rounds with a matching manifest and a SHA-256 metadata field. #299 retains metadata only. This metric cannot establish content recoverability. A shown item with matching kind and digest counts as provided. Only an execution evidence reference counts as observed adoption. Recurrence includes each after-task once per update when triggered is true and repeated is known, even if the update was not loaded.
