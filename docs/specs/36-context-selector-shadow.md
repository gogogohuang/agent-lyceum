# 36. Context 選擇器（第一期：影子模式）

狀態：設計草稿，未實作。對應 issue #290（設計全文與已定案決策以該 issue 為準）。來源行號以 main@811f9aa 的 `src/` 為準，實作前需重新核對。
範圍：只做 #290 的第一期。第二期（manifest 決定載入）、第三期（多 persona）、第四期（proposal 自動生效）不在本文。

## 36.1 問題

- 一次 wake 的 context 不依任務挑選：records 照有效（未被 `supersedes`）的 active 條目依預算放入，memory 只固定放 `MEMORY.md` 索引，選用的 `memory_retrieval` 只靠關鍵字且不含 records（`src/prompt.ts:799-805`、`src/records.ts:151-210`、`src/run-session.ts:1048-1060`）。
- 要不要做「依任務挑 context」的模型選擇器，目前沒有資料。直接讓它決定 prompt 風險高（誤選會漏掉必要規範、被任務文字誤導），所以第一期只**記錄它會怎麼選**，並和現有組法與固定標註比較。

## 36.2 目標與非目標

**目標：**
1. 新增選用設定 `dispatcher.context_selector`。啟用時，每個任務段落用便宜模型產生一份「選擇結果」，寫進 run 的 manifest，**不改變任何 prompt、權限、喚醒流程**。
2. 提供可重複的評估方式：人工標註的固定任務集，分開計算漏選與多選；並記錄成本與延遲。
3. 失敗時對 run 沒有任何影響（只留紀錄）。

**非目標：**
- 不改 prompt（逐位元相同）、不改寫入權限、不改 `AGENT.md` 載入。
- 不做多 persona 切換、不做 proposal、不做自動審查（第三、四期）。
- 不讓選擇器決定 playbook 的執行語意；它只輸出「建議的 playbook」，不影響 `investigate` 唯讀等行為。
- 不新增 CLI 子命令；不動 `tidy`、`proposals`、`review`。
- 不處理 team run。只在 Solo run（`project.solo === "run"`）執行。

## 36.3 決議總表

| # | 決議 | 理由 |
|---|---|---|
| D-01 | 設定鍵為 `dispatcher.context_selector: { enabled, runtime?, model?, timeout_sec?, max_catalog_bytes? }`。未設定或 `enabled: false` 時，整段程式不執行 | 相容原則：未啟用逐位元相同 |
| D-02 | 預設 `runtime: claude-code`、`model: claude-haiku-5-5`、`timeout_sec: 60`；逾時、輸出不合法、模型錯誤都不重試，只記錄原因 | #290 決議 |
| D-03 | 只在 Solo run 執行；team run、`call`、`tidy`、`review submit` 都不執行 | #290 適用範圍 |
| D-04 | 影子模式下選擇器與 wake **並行**，wake 不等它。run 結束時最多再等該次呼叫剩餘的逾時時間，之後放棄並記 `timeout` | 影子模式不能拖慢任務 |
| D-05 | 每個「任務段落」（初始任務，以及每次 follow-up 重開）至多一次選擇；同段落內 resume 不重選。段落以 `state.reopened?.length ?? 0` 編號 | follow-up 會重開原 run；選擇對象是任務，不是 wake |
| D-06 | 選擇器只拿 catalog 的標題與摘要，**不拿全文**；任務文字與 catalog 摘要都視為不可信資料，放在轉義過的標籤內；輸出只接受白名單 id，不接受路徑 | codex 審查（注入、#286） |
| D-07 | 選擇器呼叫為獨立、唯讀、無寫入的一次性呼叫（沿用 `review submit` 的 `readOnly: true` invoker 路徑，`src/review-submit.ts:153-154`），不給 agent 的 memory／outbox 權限 | 不算 solo agent 的 instance，不派工 |
| D-08 | 選擇結果只寫入 `runs/<run>/context-manifest.jsonl`，由 dispatcher 在 run lock 下追加；agent 看不到、也不能寫 | 避免 agent 改動紀錄；guard 範圍不變 |
| D-09 | 必要內容（協定、`COMMON.md`、任務限制）不在 catalog 內，永遠不參與選擇 | 必要規範零漏載 |
| D-10 | 評估用「注入差異」與「固定標註」兩種，**不**以 agent 實際讀了哪些檔當判定依據（各 runtime 的 transcript 不一，缺值記 `n/a`） | 可量測性；人工標註才是依據 |

## 36.4 設定

```yaml
dispatcher:
  context_selector:
    enabled: true
    # 以下皆為選用
    runtime: claude-code        # 預設
    model: claude-haiku-5-5     # 預設
    timeout_sec: 60             # 預設；1–300
    max_catalog_bytes: 16384    # 預設；catalog 超過時依 36.5 截斷
```

- Zod schema 為 strict（`src/schema.ts` 的 `dispatcher` 區塊，已有 `context_providers`、`memory_retrieval` 同類鍵）；新鍵要加進 schema 與 `doctor --resolved`。
- 舊版 binary 會因 strict schema 拒絕載入含新鍵的 `project.yaml`（既有行為，與 `memory_retrieval` 相同），文件需註明。
- `doctor` 新增一行：啟用時顯示「選擇器為影子模式，不影響 prompt」。

## 36.5 Catalog

每個任務段落開始時由 dispatcher 在本地組出，只含 id 與短描述：

| 類型 | id | 來源 | 描述 |
|---|---|---|---|
| record | `record:<kind>/<id>` | `listRecords`（有效的 active） | `title`、`date`、`kind` |
| memory | `memory:<scope>/<file>` | 授權的 memory 根目錄（沿用 `memoryRetrievalRoots`）的條目檔 | 索引行或首行標題 |
| skill | `skill:<name>` | repo 內 `.claude/skills`、`.agents/skills` 的 `SKILL.md` frontmatter | `name`、`description` |
| persona | `persona:<name>` | 第一期只有現行 `AGENT.md`（`persona:default`）；`personas/` 目錄屬第三期 | 一行說明 |

- 超過 `max_catalog_bytes` 時，先丟 memory，再丟舊的 records，最後截斷 skill；在 manifest 記錄 `catalog_truncated`。
- 不放任何檔案內容；不放 scope 以外的路徑。

## 36.6 選擇器呼叫與輸出

輸入：任務文字（初始任務或 follow-up）、catalog、固定的指示文字。輸出必須是單一 JSON：

```json
{
  "playbook": "investigate|fix|feature|refactor|null",
  "persona": "persona:default",
  "records": ["record:decisions/..."],
  "memory": ["memory:project/..."],
  "skills": ["skill:..."],
  "reasons": { "<id>": "一行理由" }
}
```

驗證（程式端，不信任模型）：
1. 非 JSON、多餘欄位、超長字串 → `invalid`。
2. 每個 id 必須在 catalog 內；不在的丟掉並計入 `unknown_ids`；全部不在 → `invalid`。
3. 數量上限（預設 records ≤ 8、memory ≤ 8、skills ≤ 4），超過截斷並記錄。
4. `reasons` 只存 manifest（最長 200 字元），不進任何 prompt。

## 36.7 Manifest

`runs/<run>/context-manifest.jsonl`，每個任務段落一行（追加）：

| 欄位 | 說明 |
|---|---|
| `v` | 格式版本，1 |
| `segment` | 任務段落編號 |
| `task_digest` | 任務文字 sha256 前 16 字元 |
| `catalog_digest`、`catalog_ids`、`catalog_truncated` | catalog 的雜湊與 id 清單 |
| `selection` | 驗證後的選擇結果（含 `unknown_ids` 計數） |
| `injected` | 這段落現行機制實際注入的 records／memory id（供比較） |
| `status` | `ok` \| `timeout` \| `invalid` \| `error` \| `skipped` |
| `latency_ms`、`usage` | 延遲與 token（取不到記 `n/a`） |
| `model`、`runtime` | 實際使用的模型 |

- 舊 run 沒有此檔：所有讀取端視為「未啟用」。
- 寫入失敗只記 log，不影響 run（同 wake metrics 的 best-effort 做法，`src/run-session.ts` 的 `emitWakeMetricBestEffort` 路徑可沿用）。

## 36.8 評估

1. **固定任務集（回歸）**：`test/fixtures/context-selector/` 放 20–30 個任務與標註（應選與不可缺的 id），搭配合成的 catalog。測試用 fake invoker 驗證：驗證邏輯、截斷、unknown id、注入字串、無命中。
2. **真實模型（手動）**：用同一組任務對真實 `claude-haiku-5-5` 跑，分開計算：
   - 漏選（標註為必要卻沒選）——較嚴重，單獨報告；
   - 多選（選了標註外的）；
   - 與現有組法比較：`injected` 與 `selection` 的差異（id 與 bytes）。
   - 成本與 P95 延遲。
3. **基準線**：同一組任務也用現有 `context_providers`、`memory_retrieval`（關鍵字）與 records 預算算出一份「現有組法的選擇」，作為比較基準。

## 36.9 失敗與相容

- 選擇器失敗（逾時、模型錯誤、格式錯誤、額度不足）：manifest 記對應 `status`，wake 與 run 結果不變。
- `enabled: false` 或未設定：不建 catalog、不呼叫模型、不寫 manifest，prompt 與權限與現在逐位元相同。
- 不改 `state.json` schema；不新增 `EndReason`；不改 `status --json` 既有欄位。
- 啟用時 `doctor` 要提示額外的模型呼叫與成本。

## 36.10 測試

- 單元：catalog 組裝與截斷、輸出驗證、注入字串被當資料、逾時、unknown id。
- 整合（fake invoker）：啟用前後同一任務的 prompt 位元組完全相同（含 `wake-metrics` 以外的所有輸出）；選擇器拋例外、逾時時 run 結果相同；follow-up 重選、同段落 resume 不重選。
- Schema：新鍵載入、非法值報錯並指出鍵名。
- 手動：36.8 第 2 點。

## 36.11 進入第二期的條件

- 必要規範零漏載（D-09 的測試通過）。
- 影子模式證明不改 prompt 與權限（36.10 的位元組比對）。
- 未啟用時既有 CLI 的行為與輸出相同。
- 在固定任務集上，選擇器相較 36.8 第 3 點的基準線有明確收益（漏選不高於基準線，且多選或成本更好），並有實測的延遲與成本數字。
- 沒達到就停在第一期，不擴充。

## 36.12 開放事項

- 選擇器呼叫要如何確保「無工具」：`readOnly` 路徑只限制寫入；各 runtime 是否能完全關閉工具需實測（Claude Code 的 `--disallowedTools`、Codex 的設定）。不能時，改用空的暫存工作目錄加唯讀 sandbox，並在文件註明限制。
- Skill 的 catalog 是否涵蓋兩種 runtime 的 discovery 差異（`.claude/skills` 與 `.agents/skills`，見 #217、#221），第一期只列出名稱與描述。
- manifest 是否納入 `eval` 指令的顯示，留到第二期。

## 36.13 不採用的做法

| 做法 | 為什麼不採用 |
|---|---|
| 第一期就讓選擇結果進 prompt | 無法證明收益前，誤選會漏掉必要資訊，且與「相容現有行為」衝突 |
| 讓選擇器判定的 playbook 生效 | 會改變 `investigate` 唯讀與 `feature` 的 `Shape` 驗證語意 |
| 讓 agent 自己查 catalog | 該查未查的風險，且無法離線評估 |
| 把 manifest 放在 agent 可寫的目錄 | agent 可竄改紀錄，破壞評估 |
