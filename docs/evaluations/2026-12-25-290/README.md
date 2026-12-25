# 評估：動態 Context 與 Skill 的載入正確率（#290 P1、AC-a）

## 1. 結論

- 2026-12-21 的 6 個真實樣本全部列入分母，6 個都有誤載。
- 目前**不能**宣稱載入錯誤案例 ≤1%。保留案例為 0，也還沒有固定的案例矩陣。至少要 100 例，且涵蓋矩陣的每一格，才會判定是否達標。
- 6 例的紀錄都不完整，漏載與錯 scope 只能說「沒有已知案例」，不能說沒有發生。報告因此列出「6 例有錯誤、6 例含未知項目」。
- Claude 與 Cursor 不回報 agent 自行讀取的檔案，這類案例一律是 `unknown`。Codex 只要用過工具也是 `unknown`，因為它不回報之後的模型請求帶了什麼。在 runtime 提供這項資訊之前，累積再多案例也難以達標。
- 分類器、獨立審查與 `call` 的模型呼叫原本沒有紀錄，後來已補上。這 6 例發生在那之前，結論不變。`call` 的紀錄不在 run 內，`eval selection` 還讀不到。

重現：

```bash
npx vitest run test/context-accuracy.test.ts
agent-lyceum eval selection --cases docs/evaluations/2026-12-25-290/cases.json
```

樣本不足時，第二個指令的退出碼是 `1`。

## 2. 六個樣本的分類

來源是 issue #290「2026-12-21 補充」的文字。本次沒有取得這 6 個 run 的資料夾，所以沒有逐一核對原始紀錄。樣本編號為本文自訂。

| 分類 | 已確認的案例數 | 內容 |
|---|---|---|
| 漏載 | 0／6 | issue 未提到，紀錄不完整，實際情況未知 |
| 誤載 | 6／6 | 保證金類 domain 六次全載，標籤與標題零命中 |
| 錯 scope | 0／6 | issue 未提到，紀錄不完整，實際情況未知 |

這 6 例對應 #352 的 `generic-zh-deposit-1` 與 `generic-zh-deposit-2`：同為唯讀的前端估算，保證金筆記只靠通用詞命中。

這些案例已經用來決定做法，所以標為 `tune`，不計入保留案例。

### 沒有逐例計入的項目

issue 沒有說明下列項目發生在哪幾個 run，或不屬於選取錯誤，因此只列在這裡，不影響上表。

| 項目 | issue 的說法 | 處理 |
|---|---|---|
| 新增檔案 lint 的 memory | 被載入（score 6），plan 已寫明無關 | AC-b：plan 可排除，並在 manifest 留下原因 |
| 測試審查 skill | 沒有 diff 可審仍被載入 | AC-c：不載入，或註明沒有 diff |
| `frontend` persona | 4 個 run 由使用者以 `override` 指定 | 屬於使用者指定，不算選取錯誤 |

## 3. 如何累積保留案例

1. 先固定 `matrix`：至少 2 個工作目錄、2 種任務類型，以及開始與執行中兩個階段，並寫明每格最少案例數。repo 內沒有 #274／#347 的既定矩陣可沿用，需由維護者決定。
2. 執行任務。每次 wake、分類器與獨立審查的嘗試都會在 `runs/<id>/context-calls.jsonl` 留下一筆紀錄，以 `purpose` 區分。
3. 在看結果之前，先標註應載來源（含版本與 scope，至少一項標為 `must`）與不應載來源，並寫成 `set: holdout` 的案例，以 `run` 和 `call` 指向紀錄。
4. 執行 `eval selection`。格式與判定規則見 [`eval selection`](../../commands.zh-TW.md#eval-selection)。
