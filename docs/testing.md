# 測試

## 執行方式

| 指令 | 內容 |
| --- | --- |
| `npm run test:quick` | 只跑快速檢查，一般開發機應在一分鐘內完成 |
| `npm test` | 先由 `pretest` 跑快速檢查，通過後再跑完整測試 |

快速檢查失敗時，npm 會直接結束並回報失敗的檔案與項目，不啟動完整測試。

快速檢查不能代替完整測試。它的檔案仍包含在完整測試內，交付前一定要跑完 `npm test`。

`npx vitest run` 和 CI 使用的 `test:ci` 不會觸發 `pretest`。

## 哪些測試適合放入

同時符合以下條件才放入：

- 比對說明文字、指令清單或設定清單，改動程式時容易忘記同步。
- 結果固定，不依賴網路、外部服務或執行順序。
- 執行時間短，加入後整組仍在一分鐘內。

整合測試、需要等待或重試的測試，留在完整測試。

目前包含：

- `test/review-cli.test.ts`：CLI 說明文字
- `test/web-console-coverage.test.ts`：CLI 指令與 Web 的對應
- `test/context-project-checks.test.ts`：專案設定、CI 與 macOS 測試清單

## 新增方式

1. 在 `package.json` 的 `test:quick` 加上測試檔路徑。
2. 在 `test/context-project-checks.test.ts` 的快速檢查清單加上同一個檔案，並更新上方清單。
3. 執行 `npm run test:quick`，確認通過且在一分鐘內完成。
4. 故意改錯一處再執行 `npm test`，確認完整測試開始前就停止，然後還原。

## 重新核准驗證指令

修改 `pretest`、`test` 或 `test:quick` 後，都要重新確認 Lyceum 的驗證核准。

執行驗證前，Lyceum 會比對 `pretest`、`test`、`posttest` 的內容，不符就拒絕執行。`test:quick` 由 `pretest` 間接呼叫，不在這項比對內；只改它時不一定會被擋下，審查時要自行檢查。
