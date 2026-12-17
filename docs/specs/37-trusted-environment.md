# 37 可信環境、讀取權限與資料留存（#286）

## 操作者同意

Claude Code、Codex 和 Cursor 都無法由本工具保證 OS 讀取隔離。執行環境可讀取同帳號下的其他專案、家目錄、憑證、其他角色的記憶及信箱。模型供應商可能收到這些內容。若不能接受，請停用執行或改用只掛載必要資料的獨立帳號或 VM。換一個設定目錄無法隔離讀取。

只有在信任整個環境、所有專案和所有候選供應商時，才由操作者在所選 home 的 `team.yaml` 頂層設定

```yaml
runtime_access: i-trust-this-host-and-providers-without-read-isolation
```

缺省與 `require-read-isolation` 均拒絕啟動。其他值或放在 project.yaml 會造成設定錯誤。舊設定仍可查詢與清理。doctor 在缺少同意或要求隔離時報錯，在已同意時保留警告。init 不預先同意，demo 的 --yes 也不代表同意。舊版本可能無法解析新欄位。移除欄位後，舊版仍沒有這項防護。

run、resume、call、review submit、維護工作與分類都會在正式喚醒前檢查。每個實際 adapter 呼叫都重新讀設定，含重試與 fallback。分類與 demo 會將選擇帶入各自的臨時 home。Web 摘要也要同意。撤回不會中止已啟動的程序。版本、功能和配額查詢、純讀取報告不執行代理任務。操作者須保護 home、啟動環境及設定檔，並信任本機 CLI 和 dispatcher。可變更 home、以同 UID 改寫設定或直接執行程式的人仍能變更這些選擇。verify 在沙箱外執行專案命令。

## 任務所需的存取範圍

|角色|工作所需輸入|預期寫入|
|---|---|---|
|協調者|任務、指定 repo、團隊回信、共用規範和紀錄|信件、交接、獲授權的規範及紀錄。協調模式排除 repo|
|實作者與 Solo|自己的工作區、指派信件、選取的上下文和記憶|自己的工作區、信件、獲授權的記憶與提案|
|團隊 reviewer|受審版本、驗收條件、差異和授權上下文|scratch、自己的 outbox、記憶與提案，排除受審 repo|
|獨立唯讀 call|指定目錄和審查輸入|scratch，禁止寫回 repo、記憶和提案|
|分類、整理與摘要|分類候選與任務、指定記憶層或選定報告|分類結果、獲准整理的目錄或摘要回覆|

這張表描述任務用途。實際寫入防護取決於 runtime、OS、目錄重疊及沙箱設定。dispatcher.strict 仍檢查原有寫入條件。context roots、sharedMemory 和 handle 限制選材及單次查詢，無法禁止直接讀檔或另指定 root。standalone lyceum-ctx 仍接受自訂 --root 和 --config。

## 留存與清理

- 新 run 的 snapshots/ 只保存受保護檔案的 SHA-256 與位元組數。還原保護依賴記憶體內的原文。context-manifest 保留來源、雜湊、大小、選取結果，停止建立 content/ 原文副本。eval-snapshot 保存版本、雜湊及紀錄 ID。
- dispatcher 只在記憶體解析 runtime stdout 和 stderr。失敗時保留類型和退出碼。run log、wake metrics、verify 輸出、manifest、eval 與 export 會遮罩常見金鑰格式。遮罩無法識別任意字串、切斷或編碼的秘密。檔名、ID、診斷、驗證輸出均需視為敏感資訊。避免把機密放入任務、名稱或驗證輸出，分享前另行檢查。
- 工作資料仍可能含原文，包括 task、信件、state、結果、違規備份與整理時的還原副本。只有可信任的操作者應能存取 home。清理 run 用 clear，calls/ 由操作者另行清理。持久記憶、紀錄、Git 歷史和模型供應商的 transcript 有各自的生命週期。既有資料不會回溯改寫。#234 擴大留存前需另行審核來源與讀寫角色。

[實測與限制](../evaluations/2026-12-17-286-runtime-access/README.md)
