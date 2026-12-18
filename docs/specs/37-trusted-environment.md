# 37 可信環境、讀取權限與資料留存（#286）

## 可信主機模式與操作者同意

可信主機模式下，Claude Code、Codex 和 Cursor 都沒有 OS 讀取隔離。執行環境可讀取同帳號下的其他專案、家目錄、憑證、其他角色的記憶及信箱。模型供應商可能收到這些內容。若不能接受，請停用執行或改用只掛載必要資料的獨立帳號或 VM。換一個設定目錄無法隔離讀取。

只有在信任整個環境、所有專案和所有候選供應商時，才由操作者在所選 home 的 `team.yaml` 頂層設定

```yaml
runtime_access: i-trust-this-host-and-providers-without-read-isolation
```

缺省時拒絕啟動。`require-read-isolation` 僅開放下列 macOS Solo 流程。其他值或放在 project.yaml 會造成設定錯誤。舊設定仍可查詢與清理。doctor 在缺少同意時報錯，要求隔離時檢查預設 Solo 能力，信任主機時保留警告。init 不預先同意，demo 的 --yes 也不代表同意。舊版本可能無法解析新欄位。移除欄位後，舊版仍沒有這項防護。

run、resume、call、review submit、維護工作與分類都會在正式喚醒前檢查。每個實際 adapter 呼叫都重新讀設定，含重試與 fallback。分類與 demo 會將選擇帶入各自的臨時 home。Web 摘要也要同意。撤回不會中止已啟動的程序。版本、功能和配額查詢、純讀取報告不執行代理任務。操作者須保護 home、啟動環境及設定檔，並信任本機 CLI 和 dispatcher。可變更 home、以同 UID 改寫設定或直接執行程式的人仍能變更這些選擇。可信主機模式的 verify 在沙箱外執行專案命令。

## macOS Solo 隔離（#315）

在所選 home 的 `team.yaml` 頂層設定 `runtime_access: require-read-isolation`。先準備有提交的 Git 專案、可直接執行的原生 Codex 與 Claude Code，以及兩個操作者信任的本機模型轉送端點。執行前設定 `LYCEUM_CODEX_PORT` 和 `LYCEUM_CLAUDE_PORT`，分別提供 127.0.0.1 上的 Responses API（`/v1/responses`）及 Messages API（`/v1/messages`）。轉送服務自行處理認證，須限制可呼叫的服務及帳號。子程序也可能呼叫該端點，不可用它提供主機讀檔、執行命令或查詢密鑰的功能。Lyceum 不啟動轉送服務，也不傳入主機登入資訊。

以下片段可併入已設定 `dir`、角色與 persona 的 `project.yaml`。實作者與 reviewer 可互換 runtime。

```yaml
team:
  lead: impl
agents:
  impl:
    runtime: codex
reviewers:
  check:
    runtime: claude-code
solo:
  pipeline:
    enabled: true
    reviewer: check
verify:
  cross_runtime: true
  commands:
    - name: test
      run: node --test
```

先以 `doctor -p <project>` 檢查預設 Solo。接著使用一般 `run`、`run --agent` 和 `resume`。每次喚醒使用乾淨 CLI home，續跑依賴 dispatcher 保存的任務與交付資料。獨立審查可用 `review submit`。不得在既有 run 切換信任模式。Team、一般 call、tidy、ship、Cursor、非 macOS、缺少 verify 或沒有跨 runtime 獨立審查時拒絕啟動。隔離模式不代開 PR。多角色專案需指定 Solo owner 或設定預設值。

隔離模式要求 `project.dir` 指向 Git 根目錄。子目錄專案的 worktree 與審查 diff 都可能包含同一儲存庫中的其他專案，因此拒絕啟動。也不支援 `solo.pipeline.common_agent`，請移除該設定以使用內建分類。若既有 run 改成這兩種設定，resume、review submit 和 Delivery Gate 都會拒絕。

`log.jsonl` 的 `sandbox` 事件按 implement、review、verify 記錄。若有額外 CLI 權限要求，會列在 `requested`。`applied` 記錄啟動時外層 sandbox-exec 的設定，包括 worktree 權限、可寫範圍及網路。只有模型 CLI 可連本機轉送埠。verify 不開放網路。三種角色皆不額外開放本機監聽或 Unix socket。程序是否執行成功另查各次結果。

|程序|允許讀取|允許寫入|
|---|---|---|
|實作者|自己的 worktree、該角色的 inbox、任務、歷次完成報告與 follow-up、已選進提示的上下文|自己的 worktree（保護 Git 指標與專案指示檔）、該角色 outbox、獨立 scratch、當次 Recovery 筆記|
|審查者|受審 head 的 detached worktree、協調程序提供的需求、diff 和審查上下文|獨立 scratch。協調程序驗證回覆並保存審查紀錄|
|verify 和後代程序|實作者 worktree|本次 verify 共用的臨時目錄，透過 `LYCEUM_BUILD_DIR`、`LYCEUM_TEST_DIR` 和其下的 `TMPDIR` 取得|

- 隔離 reviewer 只能讀 head 和協調程序提供的 diff。若無法取得完整 diff 或 diff 超過 256 KiB，送審與 Delivery Gate 都會拒絕。請拆分變更後重新驗證。
- 協調程序在 task-memory 預建每次嘗試專用的 Recovery 筆記。實作者只能讀寫該檔內容，不得刪除、替換或讀寫相鄰筆記。協調程序在成功或失敗後依 Spec 38 驗證並匯入，中斷時可在重試時補匯。稽核事件以 `recovery-note` 標示這項權限。
- 除上述單一檔案外，角色不直接開放 Memory、Skill、Records、其他信箱或整個設定目錄。規範、Skill、Records 和記憶依既有選材流程注入。僅允許本次 worktree 內的工具與腳本、系統工具、Node 和指定 CLI。外部相依套件連結無法讀取。需要額外工具、寫回原始碼或借用主 checkout 的 verify 指令應先調整。
- 實作者在 scratch 寫提案。成功後協調程序檢查檔名、run、作者及 proposed 狀態，再以不可覆蓋方式複製。禁止直接寫入共用提案、Records、審查 ledger、verify 日誌及狀態。
- `sandbox-exec` 以預設拒絕的 profile 包住 CLI 或 verify shell。macOS 拒絕巢狀 sandbox_apply，因此僅在外層沙箱內停用 CLI 的第二層檔案沙箱。即使內層 Codex 參數顯示 `danger-full-access`，實際啟動的仍是 `/usr/bin/sandbox-exec`。外層套用失敗時沒有直接執行 CLI 的替代路徑。啟動探測檢查讀寫正反例、主選與所有 fallback 的 CLI 選項，不檢查轉送端是否在線。
- 使用 Apple 的 `system.sb` 與系統函式庫，仍信任本機 OS、CLI、dispatcher、轉送端點、Git 設定與操作者授權的輸入。檢查根目錄、跨裝置掛載、硬連結和特殊檔案，既有 symlink 依實際目標執行權限檢查。禁止新增 symlink。未涵蓋惡意主機、同裝置掛載替換、完整敵對程式碼隔離、網路出口控管或供應商留存。見[角色矩陣與重現指令](../evaluations/2026-12-18-315-isolation/README.md)。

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
