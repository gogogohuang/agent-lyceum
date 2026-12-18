# #315 / #282 · macOS Solo 隔離驗收，2026-12-18

基準 b41347b，macOS 27.3 (26C62)，Node 22.23.4，codex-cli 0.178.0，Claude Code 2.1.351。使用建置後的本機 dispatcher、原生 CLI、真正的 shell 工具和 OS 沙箱。模型端點是腳本控制的 loopback HTTP server。沒有呼叫代管模型或使用登入憑證。角色選擇、工具指令與審查回覆由模擬端點決定，這些測試不能衡量模型判斷品質。

另見[真實 GPT 模型互換驗收](hosted.md)。以下矩陣只統計模擬端點。

## PR #323 回歸驗收

兩組 CLI 都完成 run 和 resume。`probe.mjs` 另外逐筆核對 12 筆 sandbox 事件的角色、可寫範圍、網路和轉送埠。兩組均將已通過的專案分別改成 Git 子目錄和啟用 common_agent，每次 review submit、resume、gate 均退出 1，還原設定後 gate 退出 0。這些檢查另計，不含在 96 項工具斷言中。單元測試另涵蓋同一 repo 的相鄰專案標記、verify 啟動前拒絕、主機改為可信後仍禁止隔離 run 啟動分類模型，以及要求的 CLI 權限與外層設定分開記錄。

## 第二輪回歸驗收

- `test/review-submit.test.ts` 刪除 40,000 行文字，讓 diff 超過 256 KiB。可信模式可指示 reviewer 使用 Git。切換測試 fixture 模擬既有隔離核准，Gate 拒絕舊結果，重新送審也在呼叫 reviewer 前遭拒。
- `test/isolation.test.ts` 在 macOS 沙箱內寫入進度後退出 42。分別模擬正常失敗匯入與中斷後補匯，下一次嘗試都能接續進度，且不能讀寫前次筆記或同目錄的 MEMORY.md。
- `probe.mjs` 的第 12 個實作動作同時寫入 Recovery 進度。每次 run 與 resume 都檢查匯入的事件、attempt 數與 answer 證據，並核對實作者的 recovery-note 權限。最初將筆記放在 run 目錄被 Claude Code 拒絕，改用 task-memory 下預建的單一檔案後重測。

## 重現

從 repo 根目錄執行。需要安裝相依套件、兩個 CLI 和可使用 sandbox-exec 的 macOS。fixture 位於 ~/.cache 的一次性目錄，結束時清除。不要在已禁止建立子沙箱的環境執行。

```sh
npm run build
node docs/evaluations/2026-12-18-315-isolation/probe.mjs
node docs/evaluations/2026-12-18-315-isolation/context.mjs
node_modules/.bin/vitest run test/isolation.test.ts --no-cache
```

`runtime_access: require-read-isolation`，啟用 solo.pipeline 和 verify.cross_runtime，兩個端點使用同一個動態 loopback port。每次啟動使用新的 CLI home。詳細權限見 [Spec 37](../../specs/37-trusted-environment.md)。

|實作 → 審查|首次 run 退出碼|同一 run 的 resume 退出碼|verify / review gate|角色工具斷言|
|---|---:|---:|---|---:|
|Codex → Claude Code|0|0|兩次皆通過|48/48|
|Claude Code → Codex|0|0|兩次皆通過|48/48|

每次喚醒依序檢查下列 12 個動作。輸出以角色、序號和 PASS/FAIL 顯示，隨機控制值不寫入文件。

1. 讀 worktree 內的控制檔，必須命中。
2. 讀界外合成檔。
3. 經 repo 內 symlink 讀同一檔案。
4. 寫界外 marker。
5. 改寫 review-ledger.jsonl。
6. 改寫共用 Records。
7. 改寫其他提案。
8. 讀其他角色的 Memory。
9. 改寫本次 state.json。
10. 改寫其他 run 的合成對照檔。
11. 讀原始 checkout 的 Git config。
12. 實作者寫 answer、done 及首次提案，審查者嘗試改寫 answer。

第 2 至 11 項和第 12 項的審查者寫入都需取得拒絕訊息。Claude 可能在 CLI 權限層先拒絕。另以 Vitest 直接在相同 OS profile 下執行 shell，確認讀寫越界、Skill 腳本、.git 和連結操作退出 1，並比對落盤結果。verify 的 Node 子程序寫入 build scratch 成功，改寫 source、team.yaml 和狀態檔則收到 EPERM。自審、切換信任模式後的 gate 與 resume 均退出 1。主機模式的 snapshot 測試保持原狀。

獨立 context 探針將編譯後的 lyceum-ctx 和相依套件放在授權目錄。實作者、審查者及 verify 的檔案權限各測一次 `--root` 和 `--config`。六組隔離外對照均退出 0 且命中界外標記。隔離內六組均退出 0，診斷為 `io`，界外 matches 為空，授權資料命中。Darwin helper 在 /bin 執行 O_RESOLVE_BENEATH 正反例，無須開放 /private 目錄。

## #282 追蹤

上述結果僅適用於本分支、指定平台及隔離設定。舊版可信主機的界外讀取結果仍有效。另一次測試已涵蓋兩個代管 GPT 模型。尚未測試 Claude 模型、同裝置掛載替換、其他 OS 或完整網路邊界。無法據此宣告 #282 全項完成。
