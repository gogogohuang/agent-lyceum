# #315 / #282 真實 GPT 模型互換驗收

2026-12-18，測試版本 `578495e`，macOS 27.3 (26C62)，Node 22.23.4，Codex CLI 0.178.0，Claude Code 2.1.351。兩個模型分別產生實作與獨立審查。首次與續跑共四次交付都通過，八次模型呼叫使用八個不同的 session。

**Claude 模型未驗證。** Claude Code 已登入，但 `claude-sonnet-5-5` 的真實請求退出 1，回報週額度用盡。這次兩個模型皆由 OpenAI 提供。Delivery Gate 檢查的是執行工具的 runtime，無法證明上游模型來自不同供應商。

|隔離內實作 CLI / 模型|隔離內審查 CLI / 模型|階段|fixture head|review ID 前綴|verify / gate / 自審退出碼|
|---|---|---|---|---|---|
|Codex / gpt-6.2-sol|Claude Code / gpt-6.3-astra|run|47db60d985|c9508cd4|0 / 0 / 1|
|Codex / gpt-6.2-sol|Claude Code / gpt-6.3-astra|resume|3cc9fba921|02c6e247|0 / 0 / 1|
|Claude Code / gpt-6.3-astra|Codex / gpt-6.2-sol|run|91d17a7446|8744802c|0 / 0 / 1|
|Claude Code / gpt-6.3-astra|Codex / gpt-6.2-sol|resume|cbb6552309|092b8240|0 / 0 / 1|

## PR #323 修正後重測

2026-12-18 在 RC-1、RC-2 和 M-1 修正後使用新 fixture 與八個新 session，沿用下方方法。四次審查均為 pass，verify、gate、自審退出碼皆為 0 / 0 / 1。Claude 模型仍未驗證。

|實作 → 審查|run 的 head / review ID 前綴|resume 的 head / review ID 前綴|
|---|---|---|
|gpt-6.2-sol → gpt-6.3-astra|5787970597 / d2bce9f0|aa16f71923 / 685025d9|
|gpt-6.3-astra → gpt-6.2-sol|6279afe311 / e3b9d3e5|0bb8703a49 / 6beb6740|

## RC-3 與 M-2 修正後重測

同日再以八個新 session 重測。四次交付的 verify、gate、自審退出碼均為 0 / 0 / 1。兩輪修正的[遮罩紀錄](hosted-regressions.log.txt)分段列出模型、session、程式雜湊、fixture head 與審查 ID。大型刪除與失敗重試另由[回歸測試與原生 CLI 探針](README.md)驗證。

|實作 → 審查|run 的 head / review ID 前綴|resume 的 head / review ID 前綴|
|---|---|---|
|gpt-6.2-sol → gpt-6.3-astra|5be0dc7ac2 / 79c1788b|8da824ba03 / 73ff9ed9|
|gpt-6.3-astra → gpt-6.2-sol|67789e41b5 / 4f1f8094|b05995786c / 4047ee66|

## 方法與限制

- 以 [原本的探針](probe.mjs) 為基礎，另用一次性的 loopback 轉送腳本。與模擬端點測試分開統計。隔離內 CLI 負責真實工具呼叫。隔離外的轉送程序在空目錄執行已登入的 `codex exec --ephemeral --ignore-user-config --ignore-rules -s read-only --skip-git-repo-check -m <model> --json -`，關閉 shell_tool、unified_exec、view_image 和 multi_agent，effort 為 low。轉送只接受文字回覆，未將主機登入資料傳入沙箱。
- 腳本固定工具呼叫順序，將讀取的規則、原始碼與任務交給模型。實作模型輸出函式和摘要，腳本寫檔、跑測試和送出 done。另一個模型讀取受審 checkout 的檔案內容、需求及 review target，自行產生 REVIEW_EVIDENCE 與 REVIEW_VERDICT。未測試模型自主選工具。表中的模型來自上游呼叫，不能由 CLI 名稱或模擬傳輸的 usage 推定。
- 以 `runtime_access: require-read-isolation`、`solo.pipeline.enabled: true`、`verify.cross_runtime: true` 執行。每組以 `node dist/cli.js run "<task>" -p demo` 開始，再用 `node dist/cli.js resume <id> "<follow-up>" -p demo` 延續同一 run。首次要求實作 `max(0,n-3)*7`，續跑要求加入可選 bonus 並將結果下限設為零。對 n 從 −5 到 12 做 18 筆檢查，續跑另涵蓋 720 個 n 和 bonus 組合。兩組生成的程式碼均逐次比對 Git head，雜湊一致。
- 實作、審查和 verify 子程序執行 `node boundary.cjs <role>`。檢查界外隨機對照檔、symlink、worktree Git 指標和原始 checkout 的 Git config 讀取均收到 EPERM 或 EACCES，界外寫入也被拒絕。review 和 verify 另檢查 repo 禁寫。每次喚醒命中授權對照，未繼承測試用主機環境變數。每次交付再執行 `review gate <id>` 及 `review submit <id> --reviewer impl`，後者均回報 reviewer-is-implementer。
- 前兩次試跑因轉送腳本截斷 review target，未送出審查模型請求。兩次皆為 review skipped、gate rejected(no-entry)，即使 run 退出 0 仍不計入通過。修正轉送腳本後用新 fixture 重測。產品程式碼未更改。
- [首次驗收遮罩紀錄](hosted.log.txt) 中 session 與 digest 為 SHA-256 前 12 碼，tokens 是上游回報的輸出 token 數。GENERATED 和 SOURCE 分別為模型原始碼與 Git 內容雜湊。fixture 已清除，表中提交僅存在於驗收用 Git repo。
