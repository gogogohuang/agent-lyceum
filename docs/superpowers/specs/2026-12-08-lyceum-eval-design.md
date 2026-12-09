# 設計：lyceum 逐次改善趨勢 eval（輕量版）

日期：2026-12-08。狀態：待審，審過前不實作。

## 1. 目的與為什麼

要知道三件事：
1. AGENT.md 改動之後有沒有幫助。
2. 每次新增 records（lesson／decision）之後，後續任務有沒有改善。
3. （後續項目，不在本版）團隊與單一 session 的差距。

使用者要的是 **lyceum 的逐次改善趨勢**，不是單一任務的 A/B 比較。所以本版不重跑任務、不花額外模型成本，只讀 run 紀錄，並讓每個 run 帶上「當時的設定快照」，再畫時間序列。

## 2. 目標／非目標／反目標

目標
- 每個 run 結束時記一筆含設定快照的 eval 紀錄。
- 新指令讀全部紀錄，輸出滑動視窗趨勢與「變動點前後」對照。

非目標
- 不重跑任務，不建 canary 題集（後續項目）。
- 不做團隊 vs 單一 session 比較（後續項目，見 §8）。
- 不用 LLM 評審。

反目標（做出來卻算失敗）
- 樣本太少卻下結論。報告必須標樣本數，同類型視窗少於 5 筆時只顯示「樣本不足」。
- 把任務難度造成的波動說成 AGENT.md 或 records 的效果。報告必須寫明「相關，非因果」。
- 改動 agent 的行為或 prompt。eval 只讀、只記錄。

## 3. 現況（已查證）

- `state.json`（schema_version 2）已有：`outcome`（completed／partial）、`end_reason`（done／max_rounds／idle）、`rounds`、`output_tokens`、`cache_*_tokens`、`wakes[]`（含每次 wake 的 `output_tokens`、`duration_ms`、`ok`）、`started_at`／`ended_at`、`base_sha`、`task_summary`。
- 本機 53 個 run：41 個 completed/done，8 個 partial/done，3 個 partial 且為 max_rounds／idle，1 個無 outcome。
- `verification`、`reviews`、`steps` 在取樣的 run 中多為 null（verify 預設關閉）。所以「一次通過率」不能依賴 `verification`。
- 沒有欄位記錄當時的 AGENT.md 內容、records 清單、lyceum 版本。這是本設計要補的缺口。

## 4. 做法比較（已選 B 的輕量版）

- A. 只分析歷史 run：分不開任務難度，且缺設定快照，不採用。
- B. 固定任務集重跑：能控制難度但花模型成本。本版不做，列為後續 canary。
- 採用：**設定快照 + 同類型滑動視窗**，零額外模型成本。

## 5. 設計

### 5.1 設定快照（新增，run 開始時寫入 `runs/<id>/eval-snapshot.json`）
- `lyceum_version`
- `agents`：每個參與 agent 實際解析到、該 run 真正使用的 `AGENT.md` 的 sha256（沒有則 null）
- `common_md_sha256`
- `records`：生效中（active 且未被 supersede）的 decision／lesson id 清單

playbook **不放進快照**：快照在 run 開始時寫，當時 lead 尚未派任務。eval 讀取時從 lead 的外寄信（`mail/outbox/<lead>/sent/`）推導，取第一封帶 `playbook` 的信，沒有則 `unknown`。

快照只做讀取與雜湊，寫在 run 目錄，不放進 prompt，不影響 agent 行為。舊 run 沒有快照，視為 `snapshot: missing`，趨勢仍可畫，但不能歸屬到設定變動。

### 5.2 每個 run 的 eval 指標（由 `state.json` 推導，不新增儲存）
- 結果：`outcome`、`end_reason`。「乾淨完成」定義為 `outcome=completed` 且 `end_reason=done`。
- 成本：`rounds`、總 `output_tokens`、wake 數、牆鐘時間（`ended_at - started_at`）。
- 品質代理：`wakes[].ok=false` 的次數（失敗 wake）、`reviews` 退回次數（有才算）、`verification` 結果（有才算）。缺資料的欄位標「無資料」，不當成 0。
- 進行中的 run（`state.json` 沒有 `ended_at`，且仍存活：判斷方式同 `status`，用 run lock 或記錄的 pid；無法判斷視為不存活）不計入任何視窗、分界或樣本數，因為它尚無結果，計入會讓最新視窗的乾淨完成率在 run 開始時下降、結束時回升。`eval` 的文字輸出與 `--json` 都回報數量（`N 個進行中，未計入`；JSON 的 `inFlight`）。CLI 與 web 共用同一個載入層，所以兩邊數字一致。沒有 `ended_at` 但已不存活的 run（被殺、當機、斷電）照舊以未乾淨完成計入視窗，不算進行中。

### 5.3 指令 `agent-lyceum eval`（唯讀）
- `eval trend [--project p] [--playbook t] [--window n]`：依 `started_at` 排序，每個視窗輸出乾淨完成率、中位 rounds、中位 output_tokens、樣本數。預設視窗 10。
- `eval changes [--project p]`：以「設定快照變動」為分界（AGENT.md hash 改變、records 清單新增、lyceum 版本改變），輸出分界前後各 n 個同 playbook 的 run 的指標對照。任一側樣本少於 5 時顯示「樣本不足」，不輸出比較結論。每個分界的前後視窗以相鄰分界為界：前視窗從上一個分界的 run 起算，且在最後一個沒有快照的 run 之後才開始；後視窗在下一個分界之前結束。每側取最靠近分界、同 playbook 的至多 `size` 個 run。
- `--json` 輸出供其他工具使用。
- 兩個指令都只讀 `runs/`，不修改任何檔案。

### 5.4 「同類錯誤是否重複出現」
本版只做粗略版本：對 `end_reason` 為 max_rounds／idle 或 `outcome=partial` 的 run，列出其 `task_summary` 與當時生效的 records，供人工比對。不做自動分類（避免假精準）。

## 6. 限制（寫進報告輸出）
- 任務難度不一，趨勢與設定變動只是相關。
- 同一時間常同時改多處（AGENT.md、records、版本），`eval changes` 會把同一分界的所有變動列在一起，無法分離各自的效果。
- 現有 53 個 run 沒有快照，只有新 run 能歸屬到設定變動；要看到有意義的趨勢，需要累積新的 run。

## 7. 驗收
- 對一個沒有快照的舊 run，`eval trend` 能輸出且標示 snapshot missing，不報錯。
- 新 run 結束後存在 `eval-snapshot.json`，內容的 AGENT.md hash 與當時檔案一致。
- 視窗樣本少於 5 時，輸出「樣本不足」而不是百分比。
- `eval` 指令執行前後，`runs/` 與 config 目錄無任何檔案變動（以檔案雜湊比對驗證）。
- 單元測試涵蓋：視窗切分、分界偵測、缺資料欄位處理。

## 8. 後續項目（不在本版）
- Canary 題集：3～5 題有驗收指令的歷史任務，還原到 `base_sha`，在改 AGENT.md 或累積一批 records 後重跑，作為不受難度影響的校準線。
- 團隊 vs 單一 session：挑 5～10 題，團隊與單一 `claude -p`（同模型、同 base_sha、獨立 worktree）各跑一次，比乾淨完成率、`output_tokens`、牆鐘時間、reviewer 抓到的問題數。單一 session 沒有 reviewer，團隊較慢較貴是預期；重點是多出的成本是否換來更高通過率。樣本小，只能判斷有沒有明顯差距。可與 canary 共用題集。

## 9. 留給實作者決定
- 快照寫入的時機點（run 開始或第一次 wake 前）與程式位置。
- 「活躍 records」的計算可重用 prompt 組裝時已有的邏輯。
- 輸出表格的版面。

## 10. 我的假設（請確認）
- 以 playbook 分組作為難度的粗略控制。
- 視窗預設 10、樣本門檻 5。
- 缺資料的欄位不計入分母。
