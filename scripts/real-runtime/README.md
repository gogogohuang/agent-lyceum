# 隔離 Runtime 測試工具

供 #559、#567 分別建立案例。需要 Node 22+、Git、POSIX shell。macOS 的程序檢查需要系統 Python 3 和 libproc，Linux 讀取 /proc。工具不會啟動 Lyceum、登入、執行 resume 或連線到正式服務。一般 npm test 只使用暫存 HOME、假 Data 與 Node 假程序。

## 用假程序走一次

從專案根目錄執行。保留原本的 HOME，讓工具在同一個位置找案例。以下用一次性的案例名，避免重用證據。請在可信的本機環境執行。

```sh
(
  set -eu
  tools="$PWD/scripts/real-runtime"
  node_bin=$(command -v node)
  id="demo-$$"
  root="$HOME/.cache/real-runtime/$id"
  "$node_bin" "$tools/prepare.mjs" "$id" codex "$node_bin" -e \
    'process.on("SIGTERM",()=>process.exit(0)); console.log("ready"); setTimeout(()=>{},30000)'
  cd "$root/repo"
  "$root/bin/codex" > "$root/evidence/ready.log" &
  pid=$!
  for i in $(seq 1 100); do
    if grep -q ready "$root/evidence/ready.log"; then break; fi
    sleep 0.1
  done
  grep -q ready "$root/evidence/ready.log"
  "$node_bin" "$tools/collect.mjs" "$id" > "$root/evidence/before.json"
  "$node_bin" "$tools/signal.mjs" "$id" "$pid" SIGTERM
  wait "$pid"
  "$node_bin" "$tools/collect.mjs" "$id" > "$root/evidence/after.json"
  cat "$root/evidence/after.json"
)
```

此例沒有建立 Run，預期 projects 為空，程序 alive 從 true 變為 false。假程序最多等待 30 秒。案例不自動清理，確認證據已保存後僅清理自己建立的案例。

## 準備與隔離

`prepare.mjs NAME codex|claude ABSOLUTE_BINARY [固定參數...]` 只建立新的 `~/.cache/real-runtime/NAME`。名稱以英數開頭，最多 64 個英數、底線或連字號。輸出 JSON 的 repo 是工作目錄，env 包含 AGENT_LYCEUM_CONFIG_HOME、AGENT_LYCEUM_DATA_HOME 和 PATH。啟動測試命令時只將 env 套用於該子程序，使用絕對 Node 路徑。不要將 prepare 輸出、case.json、原始收據、命令列或原始 log 公開。

- config 與 data 起初為空，repo 是沒有 remote、尚無 commit 的 Git repo。需有 HEAD 的案例須自行準備初始內容。工具不註冊專案。policy 列出測試專案應採用的空 MCP、禁用 Web 與空 sandbox 授權。
- bin 內只生成指定的 wrapper，從案例下啟動。先登記 PID，再以 exec 將固定參數及呼叫時的參數原樣交給指定的原生執行檔。保留工具目錄，wrapper 會呼叫其中的 signal.mjs。不要用會再啟動其他執行檔的 shim 或 shebang 腳本，身分不符會被拒絕。
- wrapper 清空繼承的環境，僅提供隔離 HOME、CODEX_HOME、CLAUDE_CONFIG_DIR、Config、Data 和受限 PATH。新 Home 沒有登入資料或 MCP 註冊，Codex 預設禁用搜尋及 workspace 網路，Claude 預設拒絕 Web 工具和 MCP，sandbox 不授予網域或本地監聽。不要傳入開啟外部能力的參數或憑證。設定可被其他參數覆寫，任意執行檔也可能忽略設定。仍須使用可信程序及適當的作業系統隔離。
- 準備前保留正式 Config、Data 的原始環境變數。工具比對預設位置、環境指定位置、工具所在 repo 和案例祖先的 .git。拒絕案例連結、重複名稱與已有 remote 的 fixture。準備失敗可能留下部分目錄，換新名稱，避免覆蓋。以單一可信操作者使用，過程中勿替換目錄或竄改收據。

## 訊號與收集

`signal.mjs NAME PID SIGNAL` 支援 SIGTERM、SIGINT、SIGKILL、SIGHUP、SIGSTOP、SIGCONT。只送給單一程序。等 Runtime 就緒後再送。會核對 evidence/PID.json、case.json、核心回報的啟動時間、執行檔與目前工作目錄是否仍在案例內。PID 重用、收據衝突或無權讀取都拒絕。macOS 使用微秒時間，Linux 使用開機後的 tick。檢查和送訊號是兩次系統操作，仍有競態，勿跨重開機重用案例。

`collect.mjs NAME [RESUME_OUTCOME]` 只輸出 JSON。resume 由操作者傳入已觀察的 completed、partial、blocked、failed、waiting 或 cancelled，缺少或未識別時記為 unknown。它不推測是否曾 resume。可在中斷前後及 resume 後分次留存。

- projects 按目錄名排序。每個 runs 項目取自 state.json 與 mail/attempts、mail/claims。僅輸出工作區模式、是否結束、結果、嘗試序號、狀態、effect_scope、timeout_pending、暫存輸出數與關聯 claim 狀態。缺少 effect_scope 記為 unknown，不能據此推定沒有外部影響。
- receipts 統計該專案 invocation-allocations 的 pending、invocation-receipts 的 owner 與 invocation-temp 目錄數。這些是數量，不能證明清理完成或任何外部服務的結果。每案例建議只跑一個專案和一個 Run。
- processes 只列 wrapper 已登記的程序，身分不明時 alive 是 unknown。收集結果不複製路徑、帳號、ID、憑證、錯誤訊息或自由文字。

## 唯讀基準

明確指定 Data 的實體絕對路徑。只在獲准時讀取正式 Data。測試使用假資料。快照另存於 Data 外的新檔。

```sh
(set -C; node scripts/real-runtime/baseline.mjs record "$DATA" > "$SNAPSHOT")
node scripts/real-runtime/baseline.mjs check "$DATA" "$SNAPSHOT"
```

依 projects/*/runs/*/state.json 的 ended_at 判定已結束，鍵為專案及 Run 組合的 SHA-256，值為檔案原始位元組的 SHA-256。僅比對原快照中的 Run，新結束者不影響比較。檔案變更、消失、重開或讀取失敗時退出碼為 1。讀取錯誤可能沒有 JSON。checked 為 0 時沒有可驗證樣本。

## 計數器

HTTP 模式可用 `timeout 60 node scripts/real-runtime/counter-server.mjs http 0 &` 在背景啟動，記下 $!，完成後終止並 wait。只監聽 127.0.0.1，首行 JSON 回報 port。POST /count 加一，GET /count 讀值。stdio 模式由 MCP client 以 Node 啟動 counter-server.mjs stdio，使用逐行 JSON-RPC，僅提供 count 工具，關閉 stdin 即結束。兩者只在記憶體計數，重啟歸零。不要送入敏感資料。

## 驗證

`npx vitest run test/real-runtime-tools.test.ts`。每列列出測試名稱前綴，HTTP 攔截 listen 並直接觸發 request，不開埠。

| 條件 | 測試名稱 |
| --- | --- |
| AC1 | isolated empty capabilities and remote-free fixture、isolated runtime settings disable external tools |
| AC2 | exec preserves PID and arguments, refuses reused PID, wrong PID, exe and cwd, signals then collects (direct / symlink) |
| AC2 實際離開案例 | refuses live process after cwd leaves case |
| AC3 | projects allowlisted evidence and strips paths, accounts and credentials |
| AC4 | read-only baseline ignores active runs and detects changed and missing ended state |
| AC4 工具路徑含符號連結 | symlinked baseline CLI reports changed ended Run |
| AC5 重複 | repeat preserves evidence |
| AC5 正式位置 | rejects overlap with CONFIG、rejects overlap with DATA、rejects overlap with repo |
| AC5 連結與越界 | rejects linked case parent、refuses substituted data symlink and traversal |
| AC5 remote | rejects fixture with remote on reuse |
| AC6 | HTTP binds only IPv4 loopback and counts without retaining input、stdio MCP counts only named tool calls、invalid MCP tool cannot increment or echo input |
