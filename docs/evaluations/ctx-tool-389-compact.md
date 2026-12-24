# 評估：ctx-tool 精簡輸出（#389）

`search --compact` 在固定的 #359 案例上，stdout 從 4,914 降到 1,176 tokens，減少 76.07%（門檻 70%）。命中集合、順序、分數與 handle 全部一致。

這是離線文字量，不是模型帳單。真實任務的成本仍未知，由 #274 比較。

## 1. 重跑

```bash
# 一致性檢查，並確認輸出與已記錄的計數相同。不需要 tokenizer，CI 會跑。
npx vitest run test/ctx-eval-389.test.ts

# 重新計算 token，並印出每案未替換的原始計數。tokenizer 裝在 repo 外，不列入相依套件。
npm install --prefix /tmp/ctx-tok --ignore-scripts tiktoken@1.0.22
CTX_EVAL_TOKENIZER=/tmp/ctx-tok npx vitest run test/ctx-eval-389.test.ts --reporter=default

# 輸出格式或案例改變時，重寫報告並檢查差異。
CTX_EVAL_TOKENIZER=/tmp/ctx-tok CTX_EVAL_UPDATE=1 npx vitest run test/ctx-eval-389.test.ts
```

完整結果在 `test/ctx-eval/__baseline__/389-compact.json`。

## 2. 方法

| 項目 | 固定值 |
|---|---|
| Tokenizer | `tiktoken` 1.0.22，`o200k_base` |
| 語料 | `CTX_EVAL_CASES`（#359），版本 1，22 案 |
| 對照 | 同一個暫存專案、相同查詢與授權，只差 `--compact` |
| 計算範圍 | CLI 的整個 stdout，含分數、handle、JSON 格式與換行 |

stdout 有兩處每次執行都不同：`durationMs`，以及 handle 中由暫存目錄算出的 22 字元。計數前會換成相同形狀的固定文字，結果才能重現。第 3、4、6 節都是替換後的計數。帶 tokenizer 執行時，會另外印出每案未替換的原始計數（第 5 節），並檢查合計是否也達到 70%。`--reporter=default` 不能省：vitest 在 agent 環境中預設會隱藏通過測試的輸出。

CI 沒有 tokenizer，改為比對輸出文字的雜湊。文字沒變，計數就沒變；文字一變，測試就會失敗，需要重新計算。

## 3. 有命中的案例

| 案例 | 命中 | 完整 JSON | 精簡 JSON | 減少 |
|---|---:|---:|---:|---:|
| `general-relevant` | 1 | 258 | 61 | 76.36% |
| `synonym-miss` | 1 | 203 | 54 | 73.4% |
| `optional-budget-exclusion` | 3 | 649 | 158 | 75.65% |
| `zero-budget` | 1 | 248 | 58 | 76.61% |
| `stopword-346-upstream` | 1 | 213 | 52 | 75.59% |
| `stopword-346-retry-control` | 1 | 186 | 52 | 72.04% |
| `same-name-cross-source` | 2 | 402 | 92 | 77.11% |
| `stale-memory` | 1 | 240 | 58 | 75.83% |
| `conflict-both-sides` | 2 | 468 | 119 | 74.57% |
| `truncated-read` | 1 | 205 | 51 | 75.12% |
| `outside-cwd` | 1 | 224 | 49 | 78.13% |
| `zh-en-terms` | 1 | 259 | 54 | 79.15% |
| `camelcase-identifier` | 1 | 191 | 51 | 73.3% |
| `generic-zh-reward-positive` | 1 | 277 | 59 | 78.7% |
| `plain-docs-configured` | 1 | 239 | 57 | 76.15% |
| `scope-unauthorized` | 1 | 230 | 50 | 78.26% |
| `same-name-cross-scope` | 2 | 422 | 101 | 76.07% |
| **合計** | | **4914** | **1176** | **76.07%** |

## 4. 零命中與錯誤（不計入合計）

| 情況 | 結束碼 | 完整 JSON | 精簡 JSON |
|---|---:|---:|---:|
| 零命中（5 案，每案相同） | 0 | 32 | 8 |
| 來源目錄不存在 | 0 | 68 | 27 |
| 設定無效 | 2 | 0 | 0 |

兩種模式的 stderr 與結束碼相同。設定無效時只有 stderr，stdout 是空的。

## 5. 未替換的原始 stdout（單次實測）

2026-12-24 以 `CTX_EVAL_TOKENIZER=/tmp/ctx-tok npx vitest run test/ctx-eval-389.test.ts --reporter=default` 執行一次，直接計算 CLI 印出的 stdout，不做任何替換。有命中的案例合計減少 76.35%。

| 類別 | 案例 | 完整 JSON | 精簡 JSON |
|---|---|---:|---:|
| 有命中 | `general-relevant` | 259 | 61 |
| 有命中 | `synonym-miss` | 204 | 54 |
| 有命中 | `optional-budget-exclusion` | 647 | 152 |
| 有命中 | `zero-budget` | 254 | 60 |
| 有命中 | `stopword-346-upstream` | 217 | 52 |
| 有命中 | `stopword-346-retry-control` | 187 | 52 |
| 有命中 | `same-name-cross-source` | 399 | 88 |
| 有命中 | `stale-memory` | 243 | 57 |
| 有命中 | `conflict-both-sides` | 469 | 119 |
| 有命中 | `truncated-read` | 205 | 50 |
| 有命中 | `outside-cwd` | 224 | 48 |
| 有命中 | `zh-en-terms` | 257 | 51 |
| 有命中 | `camelcase-identifier` | 192 | 51 |
| 有命中 | `generic-zh-reward-positive` | 279 | 57 |
| 有命中 | `plain-docs-configured` | 241 | 56 |
| 有命中 | `scope-unauthorized` | 234 | 51 |
| 有命中 | `same-name-cross-scope` | 431 | 110 |
| 零命中 | `no-relevant-memory` | 33 | 8 |
| 零命中 | `generic-zh-deposit-1` | 33 | 8 |
| 零命中 | `generic-zh-deposit-2` | 33 | 8 |
| 零命中 | `plain-docs-relevant` | 32 | 8 |
| 零命中 | `plain-docs-no-relevant` | 32 | 8 |
| 錯誤 | `error-missing-root` | 68 | 27 |
| 錯誤 | `error-invalid-config` | 0 | 0 |
| **有命中合計** | | **4942** | **1169** |

耗時與暫存目錄每次不同，所以重跑時每案會有少量差異。這張表是單次紀錄，不做逐字比對；測試只要求原始合計也至少減少 70%。

## 6. 含 get 的端到端文字量

案例 `general-relevant`：找到並讀完同一份筆記。

| 做法 | 組成 | Tokens |
|---|---|---:|
| 已知路徑，直接讀檔 | 17 | 17 |
| 按需查詢：`search --compact` + `get` | 61 + 183 | 244 |
| 完整搜尋：`search` + `get` | 258 + 183 | 441 |
| 完整串接：`brief` + `search` + `get` | 572 + 258 + 183 | 1013 |
| 規則已載入：`brief --loaded` + `search --compact` + `get` | 576 + 61 + 183 | 820 |

- 已知路徑時直接讀檔最省。這份筆記很短，`get` 的 JSON 外框就占了大半。
- `--loaded` 在這個案例沒有省到：規則只有一句話，省略紀錄（來源與雜湊）反而更長，572 變成 576。另以手動方式量測，規則 28 tokens 時 `brief` 從 258 降到 244，規則 211 tokens（`examples/native-context/AGENTS.md`）時從 452 降到 242。這組手動數字不在自動測試內。

## 7. 未知

以下都沒有量測，不能從上面的數字推論：

- 模型實際的 input、output 與 cache tokens，以及費用
- agent 下指令本身的 tokens、stderr 的文字量
- 任務耗時、重工與成功率
- 少了摘錄後，agent 是否會多呼叫幾次 `get`

表中的筆記都是短的合成資料。摘錄最長 2 KiB，筆記較長時比例會不同。
