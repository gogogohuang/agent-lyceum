# 跨信件接回 session：真實 run 比較（#376）

2026-12-22，macOS。Claude Code 2.1.354（claude-sonnet-5-6）、codex-cli 0.179.0（gpt-6.2-sol），effort 皆為 low。每種設定各跑一次，6 組同時執行。

每個 run 是單一 agent 依序處理 3 封信（`run --agent` 加兩次追加要求），都要查同一份 600 行的檔案，後兩封還要沿用第 1 封選定的代號。「交接」組在第 3 封前把 `state.json` 記錄的 context 用量改成 60%，以觸發交接；並非真的用到 60%。

下表為第 2、3 封合計（`wake-metrics.jsonl`）。

| | Claude 開啟 | Claude 關閉 | Codex 開啟 | Codex 關閉 |
|---|---|---|---|---|
| input（未快取） | 12 | 12 | 11,947 | 10,500 |
| output | 2,980 | 3,190 | 2,034 | 2,243 |
| cache read | 547,992 | 255,409 | 524,512 | 315,939 |
| cache write | 17,670 | 104,861 | 0 | 0 |
| runtime 耗時（秒） | 31.7 | 34.1 | 45.5 | 48.3 |
| 答案正確 | 是 | 是 | 是 | 是 |

- 兩個 runtime 的開啟組都在第 2、3 封接回 session。交接組的第 3 封是新 session，仍寫出正確的代號與數值。
- Claude 開啟後 cache write 少 83%，cache read 為 2.1 倍。Codex 的未快取輸入沒有減少，cache read 為 1.7 倍，因此這組看不出 Codex 省用量。
- 關閉組也能沿用代號，因為可讀到先前的 done 報告。
- Codex 有改檔的第 3 封都以 `partial` 結束：專案內有其他 runtime 的成員，跨 runtime 審查尚未進行。與本功能無關。

限制：每組一次、任務短，不足以推論一般成本。成本評估由 #242 負責。
