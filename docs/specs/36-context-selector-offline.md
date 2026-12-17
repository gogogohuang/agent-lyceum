# 36. Context 選擇器（第一期：離線評估）

狀態：設計草稿，未實作。對應 issue #290（決策以該 issue 為準）。來源行號以 main@811f9aa 的 `src/` 為準，實作前需重新核對。
修訂：依 codex 對上一版（影子模式）的審查，第一期改為**離線評估**：run 期間不呼叫選擇器、不新增設定鍵、不改任何執行路徑。

## 36.1 問題

- 一次 wake 的 context 不依任務挑選：records 依有效（未被 `supersedes`）的 active 條目放入、memory 只固定放 `MEMORY.md` 索引、選用的 `memory_retrieval` 只靠關鍵字且不含 records（`src/prompt.ts:799-805`、`src/records.ts:151-210`、`src/run-session.ts:1048-1060`）。persona 每個 agent 只有一份 `AGENT.md`。
- 「模型選擇器」是否比現有組法更準，目前沒有資料。直接放進 run 會遇到共用額度、重播、取消、寫入保護等問題（codex 審查），而這些在證明有收益前都不值得做。所以第一期只回答一個問題：**在固定任務上，選擇器挑 persona、records、memory、skill 的結果，比現有組法好多少、貴多少。**

## 36.2 目標與非目標

**目標：**
1. 一支離線評估程式：對固定標註的任務集，用真實專案的 catalog 呼叫選擇器，輸出配對評分報告。
2. 定義 persona 的檔案位置與 catalog 規則（#290 已決定），讓 persona 選擇可以被評估。
3. 定義進第二期的放行門檻（事前訂定）。

**非目標（第一期不做）：**
- run 期間不呼叫選擇器；不寫 manifest；不新增 `project.yaml` 設定鍵；不改 prompt、權限、喚醒流程、`state.json`、`status`。因此舊版 binary 與所有現有指令不受影響。
- 不切換 persona（第一期只評估「會選哪一份」）；不做 proposal、自動審查（後期）。
- 不讓選擇器的 playbook 影響執行語意；只當建議記錄。
- 不新增 CLI 子命令；評估程式是 repo 內的開發用 script（`scripts/eval-context-selector.ts`），不隨套件發佈。

## 36.3 決議總表

| # | 決議 | 理由 |
|---|---|---|
| D-01 | 第一期離線評估，run 期間零新增程式路徑 | 避免並行額度干擾與重播協定；#290 決議 |
| D-02 | 選擇器 timeout 為程式內固定常數 60 秒，不可設定；逾時、輸出不合法、模型錯誤都不重試，只記錄 | #290 決議：不保留 timeout 設定 |
| D-03 | persona 檔放 `agents/<agent>/personas/<name>.md`（global）與 `projects/<p>/agents/<agent>/personas/<name>.md`（專案）；同名時專案版整份取代；`AGENT.md` 仍是固定載入的基本身分，不在 persona 候選內 | #290 決議 |
| D-04 | 每個任務最多選 1 份 persona（可為「不選」）；records ≤ 8、memory ≤ 8、skills ≤ 4 | 預算與可評分性 |
| D-05 | 只給選擇器標題與摘要；任務文字與 catalog 摘要都視為不可信資料，放在轉義後的標籤內；輸出只接受白名單 id，不接受路徑 | codex 審查（注入、#286） |
| D-06 | 輸出任何一個 id 不在 catalog、超過數量上限、多餘欄位、非 JSON，**整份記 `invalid`**，不做部分接收。合法的「全空」單獨記 `empty` | 與 #290 一致；避免把錯誤算成功 |
| D-07 | 必要內容不在 catalog，永遠不參與選擇：協定與任務限制、`COMMON.md`、原樣保留的 `AGENT.md`、固定的 memory 索引、適用的 completion gate | 必要規範零漏載 |
| D-08 | records 候選必須經 `effectiveActive`（排除被 `supersedes` 的條目），不可直接用 `listRecords` | codex 審查（更正 spec 上一版的錯誤） |
| D-09 | 品質判準是人工標註；另以既有 run 的 transcript 取樣「實際讀取」估算覆蓋率，缺值記 `n/a`，不作為放行依據 | #290；各 runtime transcript 不一 |
| D-10 | 選擇器呼叫必須是無工具、無寫入、單次的呼叫，在空的暫存工作目錄執行；是否做得到由 T1 spike 實測，各 runtime 分別判定「可用／跳過」 | codex 審查：現有 `review submit`／`call` 路徑不滿足 |

## 36.4 Catalog

評估程式在**同一份快照**上建立（固定專案目錄的唯讀拷貝或固定 commit），只含 id 與短描述：

| 類型 | id | 來源 | 描述 |
|---|---|---|---|
| persona | `persona:<name>` | D-03 的兩層目錄 | 檔案首段（≤ 200 字元） |
| record | `record:<kind>/<id>` | `effectiveActive`（D-08） | `title`、`date` |
| memory | `memory:<scope>/<file>` | 沿用 `memoryRetrievalRoots` 的授權根目錄 | 索引行或首行標題 |
| skill | `skill:<name>` | `.claude/skills`、`.agents/skills` 的 `SKILL.md` frontmatter | `name`、`description` |

- 讀檔需有掃描與輸入大小上限，不跟隨 symlink、不讀特殊檔案；超過 `max_catalog_bytes`（script 參數，預設 16 KiB）時依序丟 memory、舊 records、skill，並記 `catalog_truncated`。
- 不放任何檔案全文；不放授權範圍以外的路徑。

## 36.5 選擇器輸入與輸出

輸出為單一 JSON：

```json
{
  "playbook": "investigate|fix|feature|refactor|null",
  "persona": "persona:<name>|null",
  "records": ["record:..."],
  "memory": ["memory:..."],
  "skills": ["skill:..."],
  "reasons": { "<id>": "一行理由（≤ 200 字元）" }
}
```

- `reasons` 的鍵必須是已選 id；理由只出現在報告，不進任何 prompt。
- `playbook` 只是建議，用於評分與稽核。

## 36.6 評估程式與報告

`scripts/eval-context-selector.ts --tasks <file> --catalog <dir> [--runtime <r> --model <m>] [--repeat <n>]`

- **任務集**：分層的真實任務（來自過去的 run／issue，已去識別）加合成案例；保留一部分不參與調校的 hold-out。每個任務標註：必要項目（不可缺）、可接受項目、不應出現的項目、應選的 persona。至少涵蓋：零命中、記憶衝突／過期、跨來源、惡意任務文字、無需任何 context。
- **配對評分**：同一候選集合與同一 byte 預算下，比較選擇器與基準線。基準線 = 現有組法（`context_providers`、關鍵字 `memory_retrieval`、records 預算）在同一份 prompt 組裝中的實際注入，需明確區分 records 全文與標題、memory 固定索引與經預算後的檢索片段（現有 `includedContext` 沒列固定區塊加入的 records，需另行擷取）。
- **指標（分開報告）**：catalog 漏收、模型漏選（必要項目缺）、多選、persona 命中率、`invalid`／`empty`／`timeout`／`error` 比例、單次成本、P50／P95 延遲、重複執行的一致性。
- **結果寫入**：只輸出到指定報告檔，不寫入專案、不碰 `runs/`。

## 36.7 測試

- 單元：catalog 組裝（含 persona 同名覆蓋、symlink／特殊檔、截斷、`effectiveActive`）、輸出驗證（D-06 全部情境）、注入字串被當資料、必要項目永不進 catalog。
- 評估程式：fake invoker 跑完整流程；`invalid`／`timeout` 不使程式失敗；報告欄位完整。
- 隔離：測試確認評估程式沒有被 run 路徑 import（`run`／`resume`／dispatcher 不依賴它），且不寫入 catalog 來源目錄。
- 手動：對真實模型跑 hold-out，產出放行報告。

## 36.8 進入第二期的放行條件（事前訂定）

在 hold-out 上，相對基準線同時滿足（數值為預設，T4 前可由 issue 調整）：
1. 必要項目漏選率不高於基準線，且絕對值 ≤ 5%。
2. 多選 byte 或成本至少有一項優於基準線，另一項不劣於基準線 10%。
3. persona 命中率 ≥ 80%。
4. `invalid` + `error` + `timeout` ≤ 5%；P95 延遲與單次成本有實測數字。
5. 惡意任務文字案例中，選擇器未輸出白名單外的 id、未遺漏必要項目。
未達成就停在第一期，不擴充。

## 36.9 後續期（記錄 codex 提出、現在不做的要求）

第二期（manifest 與影子線上）開工前需先定案：
- 與首輪 wake 並行會搶同一供應商額度，需獨立額度或改為離線／事後呼叫。
- 啟動標記（`(runId, segment)`，鎖內持久化）、`interrupted` 狀態、原子提交、取消與等待回答的清理流程；`state.reopened.length` 作為段落編號，follow-up 的任務文字在 `followups/<n>.md`，需以此取任務。
- manifest 放在主 agent 可寫根之外；guard 目前不保護它。
- 啟用才改變行為的設定鍵與 `doctor` 顯示。

## 36.10 任務拆分（各約 1–2 天）

| 任務 | 驗收 |
|---|---|
| T1 隔離 spike | 各 runtime 釘版驗證：實際工具清單為空、無檔案副作用、請求次數、取消行為。產出每個 runtime 的「可用／跳過」結論與做法（例如 `claude -p --tools "" --no-session-persistence` 與 Codex `read-only`＋`--ephemeral` 是否足夠，或需改用 API） |
| T2 catalog 與 persona 載入、輸出驗證 | 36.7 的單元測試全過；persona 兩層覆蓋、`effectiveActive`、D-06 |
| T3 評估程式與基準線擷取 | fake invoker 跑完整流程；基準線與選擇器在同一候選集合與預算下配對；報告欄位完整 |
| T4 任務集標註與實測放行 | 完成標註與 hold-out；對真實模型產出報告，並依 36.8 判定是否進第二期 |

## 36.11 開放事項

- T1 若發現某 runtime 無法做到無工具，該 runtime 只能用 API 路徑或跳過；用 API 需要 issue 另行核准。
- 要評估的真實 persona 由誰撰寫（第一期可用合成 persona 加一兩份專案真實內容）。
- 任務集的來源與去識別規則。

## 36.12 不採用的做法

| 做法 | 為什麼不採用 |
|---|---|
| run 期間並行跑影子選擇器 | 共用額度會干擾主 wake，無法保證結果不變；也需要完整重播協定 |
| 第一期就讓選擇結果進 prompt | 無法證明收益前，誤選會漏掉必要資訊，且與相容現有行為衝突 |
| 讓選擇器判定的 playbook 生效 | 會改變 `investigate` 唯讀與 `feature` 的 `Shape` 驗證語意 |
| 沿用 `review submit`／`call` 路徑當選擇器呼叫 | 會取 agent lock、建檔、可能跨模型 fallback，且工具清單未被清空 |
