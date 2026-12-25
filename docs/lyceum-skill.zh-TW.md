# Lyceum Skill

[English](lyceum-skill.md) | **繁體中文**

在 Codex 或 Claude Code 使用同一個 Skill，就能把工作交給 agent-lyceum、找回原任務、追蹤進度，並確認能否交付。例如：「用 Lyceum 修復登入問題。」

> **尚未發布。** Skill `1.0.0-rc.1` 是開發版本。v0.1 Preview 與 v1.0 都是待發布，目前沒有可供安裝的版本標記。本頁說明該版本預期的行為。實際檢查過的項目請看[驗收矩陣](lyceum-skill-acceptance.md)，其中標為 `unknown` 或 `NOT RUN` 的項目都還沒有證據證明可用。

## 從 npm 安裝與升級

發版後，在專案外可信任的目錄使用 Node 22 以上版本執行下列指令。目前尚未驗證正式 npm 來源。

```sh
npx agent-lyceum@latest skill install
npx agent-lyceum@latest skill update
```

安裝會偵測 PATH 中的 Codex、Claude Code，兩者都有就一起安裝。更新只處理已安裝的目標。兩個指令都能加上 `--host codex` 或 `--host claude` 指定單一目標。請分別查看 CLI 版本與各端的 Skill 版本。手動變更後，開啟新的 Host 對話載入。

預設在外層 Host 啟動已授權的新任務前檢查官方 npm 套件。受管的 Skill 只自動套用同主版號的較新穩定版，派工前重新載入啟動程式。在外層 Host 環境設 `LYCEUM_SKILL_AUTO_UPDATE=0` 可停用，改為 `1` 可重新啟用。這個開關不影響 CLI 解析。唯讀查詢、worker、執行中的任務與續作都不會觸發 Skill 更新。

檢查失敗時保留舊版。若有本機修改或非受管目錄，先檢查內容。另一個安裝器執行中時請等待。中斷後可對同一 Host 重跑更新。離線時預設 CLI 也可能無法使用，請恢復連線或指定可信任的 CLI。不要強制覆寫。

## 需求

- macOS 或 Linux，並已安裝 Node 22+ 與 Git。
- 用來對話的 host：Claude Code 或 Codex。
- 至少一個 runtime CLI 已在 `PATH` 上且完成登入，供實際執行工作的 agent 使用。獨立審查需要第二個不同的 runtime。

Skill 版號與 `agent-lyceum` 的 npm 版號各自獨立。

## 可信任的指令

從乾淨的外層 Host 工作階段開始。`PATH` 只保留可信任的絕對目錄，並保留必要的 Host runtime 設定。排除專案環境檔、載入器掛鉤、`NODE_OPTIONS`、npm 與 Git 覆寫設定。若目前是 Lyceum worker 或位於其工作目錄，請停止。不可清除 worker 標記來繞過限制。

使用範例前，請自行在專案外設定變數。`NODE`（可信任的 Node 22+ 執行檔）、`SOURCE`（已核對來源的 `skills/lyceum` 目錄）、`CLI`（可信任且相容的 `dist/cli.js`）及 `H`（Lyceum Home）都使用目標 repo 外的絕對路徑。`REPO` 指向目標 repo 的絕對路徑，`P` 是已確認或準備註冊的專案名稱。缺少必要值就停止。請勿執行報告中的指令文字，也不要讓 repo 決定使用哪些工具。

尚未發布的輔助程式設計會在專案外以官方 npm registry、可信任的 Node 及其隨附的 npm、專用快取與空白 npm 設定解析一次套件。預設值 `["npx","--yes","agent-lyceum@latest"]` 與下方 Preview 值只用來指定來源，請勿在專案中直接執行。實際 registry 與 Host 行為尚未驗證。若版本缺少隔離解析功能、Node 安裝結構不支援或使用私有 registry，請停止，或由可信任的 Host 設定 `LYCEUM_CLI_JSON`，使用如 `["/trusted/bin/node","/trusted/agent-lyceum/dist/cli.js"]` 的參數陣列，換成已核對的絕對路徑。直接執行 CLI 時請使用相同版本。

確認所有使用中的程序（含背景任務與 Web）都已停止後，才能清除整份相依套件目錄。無法確認就保留。以上措施不代表任何授權，也無法隔離 runtime 的讀取權限。

## 安裝

使用可信任的開發版來源。在 Host 環境將 `AGENT_LYCEUM_HOME` 設為與 `H` 相同的絕對路徑，讓安裝程式能保護該 Home。

```bash
"$NODE" "$SOURCE/scripts/install.mjs" install --host claude --dry-run   # 只顯示將寫入的內容
"$NODE" "$SOURCE/scripts/install.mjs" install --host claude
```

Codex 請改用 `--host codex`。

| Host | 預設目錄 | 呼叫方式 | 依據 |
|---|---|---|---|
| Claude Code | `~/.claude/skills/lyceum` | 直接用文字說明，或輸入 `/lyceum` | [Claude Code: Skills](https://code.claude.com/docs/en/skills)。目前的 session 會自動載入新增或變更的 Skill，也可用 `/reload-skills` 重新載入。 |
| Codex | `~/.agents/skills/lyceum` | 直接用文字說明，或指名這個 Skill | **未驗證。** 使用前請對照 [Codex: Skills](https://developers.openai.com/codex/skills)；若你的版本讀取其他目錄，請用 `--dest` 指定。 |

`--dest <dir>` 可指定其他 Skill 目錄，Skill 會寫入 `<dir>/lyceum`。安裝程式不會採用 `CLAUDE_CONFIG_DIR`；有使用這個變數時，請加上 `--dest "$CLAUDE_CONFIG_DIR/skills"`（未驗證）。

安裝程式不使用網路，也不更動 Lyceum home、專案或 host 設定。它會寫入 `.lyceum-skill.json`，記錄版本與檔案雜湊；來源資料夾已 commit 且沒有本機修改時，也會記錄 commit。

## 快速開始：既有專案

適用於已註冊且 runtime 可用的專案。這是 Preview 的使用方式，只需要 CLI 0.84.0，不必更動設定。

查詢或續作前，將 `RUN_ID` 設為回執中的完整 ID。僅在已確認具備隔離解析功能時，才可在啟動 Host 前用下列設定固定 Preview 來源。

```bash
export LYCEUM_CLI_JSON='["npx","--yes","agent-lyceum@0.84.0"]'
```

1. 以可信任的 CLI 0.84.0 確認專案。

   ```bash
   "$NODE" "$CLI" --home "$H" doctor --project "$P"
   ```

2. 在 repo 中開啟 Claude Code 或 Codex，輸入：「用 Lyceum 修復登入問題，`npm test` 通過才算完成。」
3. Skill 會顯示專案、agent 與整理好的任務，接著啟動 run，並提供名稱與 Run ID。
4. 隨時可問：「登入問題處理得如何？」也可以自行查看：

   ```bash
   "$NODE" "$CLI" --home "$H" status -p "$P" --task-id "${RUN_ID:?set RUN_ID first}"
   ```

   取得同意後才能開啟本機 Web。它會顯示此 Home 所有專案，不接受 `--project`。請在頁面核對專案和 Run ID，用完後停止服務。

   ```bash
   "$NODE" "$CLI" --home "$H" status --web --no-open
   ```

5. 對同一任務追加需求，例如：「也要處理 token 過期的情況。」已完成的 run 會以相同 Run ID 重開。仍在執行的 run 只會回報進度，不會重複啟動。
6. 詢問：「可以交付了嗎？」回答會分開列出實作、驗證、獨立審查與 delivery gate。也可以自行檢查 gate：

   ```bash
   "$NODE" "$CLI" --home "$H" review gate "${RUN_ID:?set RUN_ID first}" -p "$P"
   ```

推送、開 PR 與合併都需要分別取得授權。

## 快速開始：新使用者

這個方式需要支援 `simple` preset 的 CLI。CLI 0.84.0 沒有這項功能，請先依 [README 快速開始](../README.zh-TW.md#快速開始)設定一次，再使用上面的流程。

1. 在你的 Git repo 中開啟 host，輸入：「幫這個 repo 設定 Lyceum。」
2. Skill 會檢查 Node、Git、repo、已安裝的 runtime 與找得到的測試指令，並顯示預計的設定：一位 developer、可選的 reviewer，預設使用 Solo。
3. 閱讀[讀取與傳送的資料](#讀取與傳送的資料)後再決定。未取得你的同意前，不會寫入存取設定，也不會啟動任何工作。
4. 同意後，依上面的方式交代第一個任務。

設定前，請先將 Preview 固定版本換成可信任且支援 preset 的 CLI，再確認 `"$NODE" "$CLI" --home "$H" init --help` 列出 `--preset`。先預覽設定。

```bash
"$NODE" "$CLI" --home "$H" init --preset simple --dir "$REPO" --name "$P" --developer claude-code --reviewer codex --dry-run
```

核對角色、供應商及沙箱外執行的驗證指令。只有明確同意這些選擇及整個 Home 的存取範圍後才能套用。

```bash
"$NODE" "$CLI" --home "$H" init --preset simple --dir "$REPO" --name "$P" --developer claude-code --reviewer codex --accept-runtime-access
```

既有 Home 新增專案時，以 `project add "$P"` 替換 `init`，並省略 `--name "$P"`。只有一個 runtime 時使用 `--reviewer none`，此時沒有跨 runtime 的獨立審查，回報也會如實說明。既有設定不會被覆寫。

## 唯讀查詢

在已登記的專案內，直接問「用 Lyceum 分析最近十次任務的成本與交付品質」、「哪些 Agent 的記憶需要整理」或「找之前處理 API timeout 的經驗」。兩種 Host 共用[查詢說明](../skills/lyceum/references/query.md)，不用另裝 Skill。查詢不派工、不整理記憶，也不審批提案。

盤點預設只看專案層。搜尋需要 lyceum-ctx-tool，範圍限於有權讀取且已涵蓋的來源。查無結果時先看涵蓋範圍。樣本不足時，成本與交付品質可能無法判定。

## 讀取與傳送的資料

| 對象 | 讀取 | 傳送給 |
|---|---|---|
| 安裝程式 | Skill 資料夾與安裝目標資料夾 | 不傳送 |
| Host（你的 Claude Code 或 Codex session） | 你的需求、你提供的規格、CLI 輸出 | Host 的模型供應商 |
| 執行 run 的 agent | 任務檔、自己的 Persona 與 Memory、專案背景、repo | 各 agent 所用 runtime 的供應商 |
| 獨立 reviewer | 需求、變更內容、驗證結果 | Reviewer 所用 runtime 的供應商 |

沒有讀取隔離時，agent 與 reviewer **也能讀取這台電腦上的其他專案與憑證**，並傳給上述供應商。設定 `runtime_access: i-trust-this-host-and-providers-without-read-isolation` 即表示接受此風險，且適用於該 Lyceum home 的所有專案。不接受就不要啟動 run。[macOS 隔離 Solo](specs/37-trusted-environment.md) 可使用 `require-read-isolation`，Skill 不得降低這項限制。

請勿在需求中放入憑證、私人路徑或無關的對話。任務檔會保存在 Lyceum home 的 run 資料夾。

## Solo、Team 與同意

直接說「用 Lyceum 完成 #123」或貼上 GitHub Issue 網址。Skill 用 gh 讀主票、子票與驗收條件，再依工作內容、角色和依賴選模式。你明確指定的模式優先。單一角色可以依序完成的工作用 Solo。跨角色或有獨立子任務的 Epic 即使有 Solo 預設也會選 Team。已有適用授權就直接執行，否則只詢問 Team 授權。

Lead 將獨立任務分開派發。容量足夠時，同角色可以用不同實例和工作樹並行。達上限或冷卻時排隊，寫入範圍重疊或依賴前置成果時依序處理。僅在取得實際執行紀錄後才回報並行。

其他工作依下表處理。

| 情況 | 處理方式 |
|---|---|
| 專案只有一位成員，或已設定 `solo.default_agent` | 使用 Solo，由一位 agent 完成工作。 |
| 你指定了 agent | 由該 agent 以 Solo 執行。 |
| 有多位成員且沒有 Solo 預設 | 這會啟動整個 Team，並增加模型呼叫次數。Skill 會先詢問，未取得同意就不啟動。 |

同意使用 Team、同意 runtime 存取，以及同意推送或開 PR 是不同的授權，不會互相代替。`agent-lyceum call` 只做單次分析，不是 run，也不會出現在網頁的 run 清單中。

續作 Team 任務也需要明確同意。取得同意後，Host 才能在 `scripts/launch.mjs resume` 加上 `--allow-team`。一般 CLI 的 `resume` 沒有這個旗標。

## 版本相容性

| Skill | CLI | 發布狀態 |
|---|---|---|
| v0.1 Preview | 0.84.0 或更新版本 | 待發布 |
| v1.0（目前為 `1.0.0-rc.1`） | 第一個具備下列三項功能的 CLI 版本，版號尚未決定 | 待發布 |

Skill 會查看已安裝 CLI 的說明，不會傳入它不支援的選項：

| CLI 功能 | 不支援時 |
|---|---|
| `run`／`resume --detach --json` | Skill 以唯一名稱在背景啟動 run，再透過 `status` 找出 Run ID。啟動結果不明時會先查詢，不會直接重送。 |
| `status --json` 的 `delivery` | Skill 依既有欄位推導相同的狀態。缺少或未知的證據不會變成「可交付」。 |
| `--preset simple` | Skill 會指引一般的設定步驟。 |

## 更新

取得新版後，執行新版的安裝程式：

```bash
"$NODE" "$SOURCE/scripts/install.mjs" status --host claude
"$NODE" "$SOURCE/scripts/install.mjs" update --host claude
```

新版會先在舊版旁邊準備好再替換，替換失敗時會嘗試還原。若在兩次更名之間中斷，資料夾可能暫時消失，下次安裝、更新或移除時會先還原。若你在安裝後的資料夾中修改、新增或刪除過檔案，更新會停止並列出這些檔案。確認要把原目錄移到備份位置後，才使用 `--force`。要退回舊版時，從舊版執行 `update`。

更新與移除會在搬移後再次檢查檔案。若安裝目錄與備份同時存在而無法安全還原，安裝程式會回報 `recovery_conflict`，並在 `error.candidates` 列出兩個路徑。重試或加上 `--force` 都會保留兩份資料。請先比較兩份內容，在 Skill 目錄外另存副本，再手動處理衝突。

每次實際替換或移除時，安裝程式都會保留完整原目錄。請記下 `data.backup` 回報的絕對路徑。備份位於 skills 目錄旁的 `.lyceum-backup-<隨機值>/original`，需要可寫入且位於同一檔案系統的上層目錄。每份備份都占用磁碟空間。重試、復原或使用 `--force` 都不會自動清除。已開啟檔案的程式仍可能寫入備份。請先關閉所有寫入程式，檢查並另存需要的變更，再手動清理該份備份。

更新 Skill 不會改變 Lyceum home、Persona、Run ID、審查政策或歷史紀錄。

## 改回一般 CLI

請使用啟動該 run 的 CLI 版本。由 Skill 啟動的 run 就是一般的 run。無論是否保留 Skill，都能在同一個 Lyceum home 使用 CLI：

```bash
"$NODE" "$CLI" --home "$H" status -p "$P" --task-list
```

只在確認原任務已完成、同意追加工作並另行取得必要的 Team 授權後才續作。`FOLLOWUP` 是私有任務檔的絕對路徑。

```bash
"$NODE" "$CLI" --home "$H" resume "${RUN_ID:?set RUN_ID first}" -p "$P" --task-file "$FOLLOWUP"
```

要改用較舊的 CLI 時，請先閱讀[降級](../README.zh-TW.md#降級改用舊版)。

## 移除

```bash
"$NODE" "$SOURCE/scripts/install.mjs" remove --host claude
```

移除時會將 `lyceum` 原目錄移到 `data.backup` 指定的位置。若有本機修改或由其他工具安裝，需明確同意使用 `--force` 才會搬移。Run、專案與設定會保留。

## 已知限制

- Codex 的預設目錄尚未與官方文件核對。
- 兩個 host 搭配真實模型的使用流程都尚未驗收，請看驗收矩陣。
- 網頁只顯示單一 Lyceum home 的 run，不包含 run 建立前的準備、與 host 的對話，以及 host 自己的 subagent。
- Skill 資料夾或 Skill 目錄是 symlink 時一律拒絕，`--force` 也不例外。請用 `--dest` 指定實際目錄。
- 安裝程式不會安裝到 Lyceum home，因為那裡的 Skill 會提供給執行工作的 agent。
- npm 套件不包含這個 Skill。
- 尚未測試 Windows。

找不到 run 時，請確認指令、網頁與 Skill 使用相同的 Lyceum home（`--home` 或 `AGENT_LYCEUM_HOME`）和專案，並選擇正確的 Solo 或 Team 檢視。
