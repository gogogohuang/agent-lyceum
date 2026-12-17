# Solo pipeline 設計

日期：2026-12-17　狀態：待審閱　範圍：重新設計 solo mode（`run --agent` 與單成員專案的預設 solo）

## 1. 目標與非目標

**目標**

1. solo run 改成固定階段的流水線，每個階段是全新的 agent instance：
   `assemble → impl → verify → review → (fix → verify → review) → finalize`。
2. 審查由 config 指定的 reviewer（跨 runtime、唯讀）自動執行，審查最多 2 輪。
3. persona、memory、skill 依任務自動載入，不再每次 wake 固定載入自己的 MEMORY.md 索引。
4. 每個階段的輸入、輸出、context 組成與 verdict 都留下結構化紀錄，供 eval 使用，也能匯出。
5. 修正 solo 看不見的問題：待審 run 在 monitor 消失、patch 的 base 在 merge master 後失真、指標彼此不一致。

**非目標**

- 不做外部系統的對接（只保證磁碟格式穩定與 `export`）。
- 不改 team run 的流程。
- 不查 web 前端為何不顯示該 run（獨立待辦）。
- 不引入 LLM 來挑 persona。

## 2. 現況與問題（事實）

| 問題 | 證據 |
|---|---|
| solo 審查關卡讓 run 停在 partial | `src/review-gate.ts:77`：solo 回傳 `SOLO_EXTERNAL_PENDING`；verify 只在 `completed` 才跑，所以「要審查才能 completed，要 completed 才跑 verify」。run `20261208T150939222Z-…`（LT-29210）log 有 4 次 done-rejected，結果 partial，`review=unknown`，review run 為 0 |
| memory 載入與任務無關 | solo agent 每次 wake 載入自己的 MEMORY.md 索引；`src/memory-retrieval.ts` 的 `memoryRetrievalRoots` 只搜該 agent 自己的根目錄 |
| patch 看起來有 64 個檔案 | 分支 merge 了 origin/master，patch 卻對舊 base 比；實際只改 2 與 6 個檔 |
| monitor 看不到待審 run | `src/status.ts:397` `isFinishedRun` 把 completed 與 partial 排除 |
| 指標看似不一致 | 核對後：`eval tasks` 的 `doneRejections` 是**目前 segment** 的計數（`run-session.ts:437` 在 reopen 時歸零，文件亦如此定義），log 的 4 次是總數，屬定義不同而非 bug；`dispatcher_failure` 是 wake 的**觸發原因**（由 dispatcher 的 failure 信件觸發，`wake-metrics.ts:173`），不代表該 wake 失敗，`failed=0` 合理。**疑似真問題只有**：wake-metrics 只涵蓋 10 輪中的 6 輪，原因未查 |

現有可重用的部分：`review-submit.ts`、delivery gate、`instances.ts`（instance 2 以上對 role 的 memory 唯讀）、`memory-retrieval`、`log.jsonl`、`solo.ts` 的 `soloProject`（已停用 native sub-agents）。

## 3. 流水線

```
task
 └─ assemble   確定性，無 LLM：產生 context-manifest.json
     └─ impl      instance 1：讀 context + task，改程式
         └─ verify    project 的 verify 指令（在審查之前）
             └─ review   instance 2：config reviewer，唯讀，全新
                 ├─ pass → finalize
                 └─ changes_requested（第 1 輪）→ fix（instance 1）→ verify → review（第 2 輪）→ finalize
```

- **instance 1**：common agent，帶專案的 AGENTS.md / CLAUDE.md，加 assemble 選出的 persona / memory / skill。
- **instance 2**：`reviewers.*` 中依現有規則解析出的 reviewer（`review submit` 已有此解析，#281）。只看 context、task、diff 與 verify 結果，**不看 instance 1 的對話**。全新 instance，唯讀。
- **fix**：重用 instance 1 的 run 與 worktree，輸入是 reviewer 的 findings。fix 後重跑 assemble 的 persona 評分（檔案範圍可能已變）與 verify。
- **審查上限**：2 輪。每輪的 verdict、reviewer、被審查的 head 都記錄。
- **verify 失敗**：沿用現有規則（回到 impl/fix，受現有重試上限限制），不計入審查輪數。

### 結果語意

| 情況 | outcome | `review` | `needs_human_review` |
|---|---|---|---|
| 任一輪 pass | completed | `pass` | false |
| 兩輪皆未通過 | completed | `exhausted` | true |
| verify 失敗且超過重試 | 沿用現有 | `skipped` | — |
| 流水線被中斷 | interrupted（可 `resume`） | 依進度 | — |

**注意**：`completed` 不再等於「已審查通過」。所有消費者（`status`、`eval`、`tidy` 的決策提升、`open_pr`、delivery gate）必須同時檢查 `review` 欄位。`tidy` 只提升 `review: pass` 的 run，`exhausted` 的 run 需人工確認。

`review-gate.ts` 的 solo 分支（`SOLO_EXTERNAL_PENDING`）在 pipeline 模式下移除；非 pipeline 的 solo 行為不變。

## 4. 組裝 context（assemble）

輸出 `context-manifest.json`，由確定性程式產生，無 LLM 呼叫。

**固定載入**：專案的 AGENTS.md / CLAUDE.md（common 的 instructions）。

**依任務載入**（三類）：persona（AGENT.md）、memory、skill。

### 4.1 persona 自動選取

候選：專案可用的 agent 定義，**排除** `*-reviewer`（reviewer 由 config 決定）。persona 只作唯讀 context 來源。

打分訊號，由強到弱：

1. **scope**：task 提到的路徑或預期會動的路徑，對上 persona 宣告的 glob。
2. **keywords**：task 文字對上 persona 宣告的關鍵字。
3. **memory 命中**：對每個候選的 memory 根目錄跑現有 `memory_retrieval`，取命中分數。

決策：取最高分，必須超過門檻且領先第二名一定差距；預設最多 1 個 persona；不達標就不載（只帶 common 與專案 instructions）。門檻與差距是 `solo.pipeline.persona` 的設定，預設值待 eval 資料校準，初版採保守值（寧可不載）。

覆寫：task 檔 `persona: <name>` 強制指定；`persona: none` 關閉自動判斷。

### 4.2 metadata 的位置

現有 `AGENT.md` 是純 markdown，沒有 frontmatter，且其全文會注入 prompt，所以**不**把 metadata 寫進 AGENT.md。改放同目錄的可選 sidecar：

```
agents/<name>/AGENT.md
agents/<name>/persona.yaml     # 可選
agents/<name>/memory/
```

```yaml
# persona.yaml
scope: ["src/components/**", "**/*.tsx"]
keywords: ["rsuite", "lint", "frontend"]
```

沒有 `persona.yaml` 的 persona 只能靠訊號 3（memory 命中）參與評分。

### 4.3 memory 與 skill

- memory 搜尋範圍 = common 的根目錄 + 被選中 persona 的根目錄。**不再**固定載入 agent 自己的 MEMORY.md 索引。
- common 只寫自己的 memory；persona 的 memory 對 instance 唯讀（沿用 `instances.ts` 的規則）。
- 這與 `docs/commands.md:429` 的「never another agent's memory」衝突，該段文件須改寫為：pipeline 模式下只搜 common 與被選中的 persona。
- skill：沿用 task 檔的指定與 persona 目錄內的 skill；初版不做 skill 的自動挑選（YAGNI，待有需求再加）。

### 4.4 manifest 內容

```json
{
  "schema_version": 1,
  "stage": "assemble",
  "items": [
    {"kind": "instructions", "source": "CLAUDE.md", "sha256": "…", "reason": "fixed"},
    {"kind": "persona", "source": "agents/frontend/AGENT.md", "sha256": "…", "reason": "scope+keywords"},
    {"kind": "memory", "source": "agents/frontend/memory/x.md", "sha256": "…", "scope": "project", "score": 0.71}
  ],
  "persona_candidates": [{"name": "frontend", "scope": 0.8, "keywords": 0.6, "memory": 0.7, "total": 0.74}],
  "persona_selected": "frontend",
  "persona_override": null,
  "context_sha256": "…"
}
```

候選與各訊號分數一併記錄，用來事後統計誤選率與校準門檻。

## 5. 紀錄與 eval

- 每階段寫 `runs/<id>/stages/NN-<stage>/`：`meta.json`（runtime、model、token、耗時、exit、session id）、輸入指紋（prompt hash、manifest 參照）、輸出參照（report、diff）。
- 階段事件（`stage_started`、`stage_finished`、`verdict`、`memory_write`）寫進**現有** `log.jsonl`，每筆帶 `schema_version`，不另開平行紀錄。
- verdict 記錄：`{round, reviewer, head, verdict, findings[]}`。
- memory 寫入記成事件（路徑與 sha256）。
- pipeline 的新指標（各階段次數、review 輪數、階段耗時與 token）一律由階段事件推導。既有指標的定義不變（例如 `doneRejections` 仍是目前 segment 的計數），只補上「總數」與「segment」兩種欄位名稱以免混淆。
- wake-metrics 只涵蓋 6/10 輪的原因另行調查，列入計畫的獨立任務，不假設它是 pipeline 的一部分。
- `agent-lyceum export <run>`：輸出該 run 的 JSONL（manifest、階段事件、verdict、memory 寫入）。目的地由使用者自行處理。

## 6. patch base

patch 的 base 固定為 impl 開始時的 commit；之後 merge 進來的提交（例如 origin/master）排除在 patch 之外。這修掉 64 個檔案的假象。

## 7. Monitor

`status` 新增一區，列出 `review` 待處理與 `needs_human_review: true` 的 run。`isFinishedRun` 本身不改，避免影響其他使用處。

## 8. 設定與升級順序

- 新 key：project 的 `solo.pipeline`（`enabled` 預設關閉、`max_review_rounds` 1–2 預設 2、`reviewer` 在 `enabled` 時必填，`validate` 會擋）、task 的 `persona`、agent 目錄的 `persona.yaml`。`reviewer` 可填 project 的 `reviewers` 項目、專案成員或全域 library 的 agent（同 `review submit --reviewer`）。
- 舊版 binary 讀到新 key 會報 `Unrecognized key`。順序：**先發新版 npm，再改 config**；`doctor` 偵測到 `solo.pipeline` 而 binary 過舊時要提示。
- `solo.pipeline` 未開啟的專案，行為完全不變。

## 9. 風險

| 風險 | 緩解 |
|---|---|
| 自動選錯 persona，重現「錯誤的 memory 被載入」 | 門檻、領先差距、寧可不載；manifest 記錄所有候選，用 eval 校準 |
| `completed` 語意變弱 | 所有消費者必須檢查 `review`；`tidy` 只提升 `pass` |
| 流水線成本（每任務至少 2 個 instance，最多 4 次 LLM 階段） | 階段 meta 記錄 token；`review` 唯讀且 context 小 |
| 現有 `run-session.ts`（2254 行）難以插入階段 | 階段狀態機獨立成新模組，`run-session` 只呼叫它 |

## 10. 核對結果與仍待核對

已核對（2026-12-17）：

- **review 階段重用 `review-submit.ts`**：它已有 `callAgent`、review ledger、`attemptsFor` 重試上限、verify-stale 等檢查。pipeline 的 review 階段呼叫它，不重寫審查邏輯。審查輪數上限 2 由 pipeline 控制。
- **`instances.ts` 不用於 reviewer**：它處理 team run 裡同角色的平行 instance，且 solo 時 `instanceCap` 為 1。reviewer 走 `callAgent`，其 memory 唯讀性由 `call` 路徑保證（實作時需驗證）。
- **指標**：見第 2 節，大部分是定義差異。

仍待核對（在計畫中作為各任務的第一步）：

- `config.ts` memory 根目錄解析如何接上「被選中 persona」（`memoryRetrievalRoots` 目前吃 `ResolvedAgent`）。
- `callAgent` 路徑下 reviewer 對 memory 的實際存取範圍。
- wake-metrics 只涵蓋 6/10 輪的原因。
- persona 打分門檻與領先差距的初始值（以 LT-29210 與幾個既有 run 離線試算）。
