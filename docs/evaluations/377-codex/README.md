# #377 · #344 AC7 單一入口與第一輪交付

在 macOS、Node 22.23.4、Codex CLI 0.179.0、gpt-6.3-astra 上，以相同登入跑四個全新 session。[脫敏結果](evidence.json) 保留每次的來源 SHA-256、thread 和 call 雜湊、請求雜湊、時間序、訊息位置、正文命中與命令摘要。以下數字只涵蓋這組固定條件。

| 情境 | 路徑 | 根正文次數 | api 正文次數 | web 正文次數 | 必讀確認 | 重複 | 最終格式檢查 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| api/retry.js | A 原生 | 1 | 0 | 0 | 1/2 | 0 | 通過 |
| api/retry.js | B run | 2 | 1 | 0 | 2/2 | 1 | 通過 |
| retry.js | A 原生 | 1 | 不適用 | 0 | 1/1 | 0 | 通過 |
| retry.js | B run | 2 | 不適用 | 0 | 1/1 | 1 | 通過 |

- 應啟動成功率 A、B 各 2/2。B 第一輪適用必讀確認 3/3（100%），漏載 0、錯帶 0、未知 0。A 確認 2/3，漏載 1、錯帶 0、未知 0。所有應啟動案例都計入分母。證據不完整會標為 unknown 並讓驗收失敗。
- B 共要求 4 次，另 2 次預期拒絕。移除 api/AGENTS.md 和同時指向兩個路徑各一次，均 exit 3，入口呼叫 Codex 0 次，沒有 trace。拒絕不算交付成功。腳本在入口外另核對版本。
- A、B 最終格式檢查各 2/2。兩邊用同一檢查，回覆開頭為 Proposal、不含 View 結尾的字，目標案例含同一識別字中的 total 和 attempt，根案例只要求 attempt。只保存布林值。A 即使缺正文也能答對，本次沒有觀察到行為增益。
- 兩個 B 的原生根正文都位於 input[5]，入口正文在 input[6]，摘要 promptSha256 對應該訊息。啟動前無法確定原生載入，故每次都傳完整規則。控制案例只多一份重複，沒有新增覆蓋。日常摘要的 unknown 保留原生載入和請求內容，只有這次隔離驗收另有 trace 可核對。

## 重跑

在 checkout 根目錄安裝鎖定依賴後，以已有 Codex 檔案登入的帳號執行。會送出四次真實模型請求。確認 ~/.cache/lyceum-349-native 不存在，請勿同時執行 #349。

```sh
pnpm install --frozen-lockfile
sh docs/evaluations/377-codex/check.sh > /tmp/377-evidence.json
```

[封裝腳本](check.sh) 把 tarball 安裝至獨立目錄。[驗收腳本](run.mjs) 每次重建相同的普通 Git repo、HOME 和 CODEX_HOME，只連結現有登入檔給 Codex。目標組逐檔核對 [#349 基準](../349-codex/evidence.json) 的雜湊。根控制組將目標移到根目錄並移除 api 規則。同組 A/B 使用相同任務、cwd 和授權。測試專用 launcher 對兩邊套用相同的 never、read-only、ignore-user-config、low 設定並計次。產品不設定這些旗標。

預期規則與完整訊息由 fixture 獨立組成。[#349 解析器](../349-codex/trace.mjs) 核對同一次執行的單輪、單一推論、無工具事件、完整 response.create、模型與逐字訊息。這是客戶端第一輪證據。pass 檢查本次預期的載入差異和拒絕，behavior 分開判定。trace、原始回覆和登入資料不寫入報告。腳本退出時清理隔離目錄，強制中止可能留下暫存。
