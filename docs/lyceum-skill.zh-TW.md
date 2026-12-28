# Lyceum Skill

[English](lyceum-skill.md) | **繁體中文**

在 Codex 或 Claude Code 使用同一個 Skill，就能把工作交給 agent-lyceum、找回原任務、追蹤進度，並確認能否交付。例如：「用 Lyceum 修復登入問題。」

> **Skill 0.1.0 預覽版。** Skill 與 npm 套件分別編版。受管更新只適用於同一主版號。正式 npm 來源及其他待驗項目見[驗收矩陣](lyceum-skill-acceptance.md)。

## 新專案與既有資料

只給明確任務或 Epic 即可。Host 偵測已登入的 Runtime，按需取得存取、驗證與 Team 授權，建立內建角色並接續原請求。新專案以 Git 根目錄的實體路徑產生識別碼。移動專案後，請先核對既有註冊，以免重建專案。

v1 僅使用全新的 `~/.local/share/agent-lyceum` 或獨立的 `AGENT_LYCEUM_DATA_HOME`。設定庫為選配。歷史、搜尋和續作僅限 v1 資料。

選配設定放在 `~/.config/agent-lyceum/` 或 `AGENT_LYCEUM_CONFIG_HOME`。兩個根目錄不得重疊。舊環境變數不能用來指定資料來源。

## 從 npm 安裝與升級

在專案外可信任的目錄使用 Node 22 以上版本執行下列指令。

```sh
npx agent-lyceum@latest skill install
```

CLI 與 Skill 分別發布為 `agent-lyceum` 和 `agent-lyceum-skill`。安裝與更新由 CLI 從官方 npm 下載相容的 Skill，核對版本與 SHA-512 後才安裝。移除 Skill 不需要下載 Skill 套件。

日後需要更新時執行 `npx agent-lyceum@latest skill update`。只有要解除安裝時才執行以下指令。

```sh
npx agent-lyceum@latest skill remove
```

安裝會偵測 PATH 中的 Codex、Claude Code，兩者都有就一起安裝。更新只處理已安裝的目標。兩個指令都能加上 `--host codex` 或 `--host claude` 指定單一目標。請分別查看 CLI 版本與各端的 Skill 版本。手動變更後，開啟新的 Host 對話載入。

預設在外層 Host 啟動已授權的新任務前檢查官方 npm 套件。受管的 Skill 只自動套用同主版號的較新穩定版，派工前重新載入啟動程式。在外層 Host 環境設 `LYCEUM_SKILL_AUTO_UPDATE=0` 可停用，改為 `1` 可重新啟用。這個開關不影響 CLI 解析。唯讀查詢、worker、執行中的任務與續作都不會觸發 Skill 更新。

檢查失敗時保留舊版。若有本機修改或非受管目錄，先檢查內容。另一個安裝器執行中時請等待。中斷後可對同一 Host 重跑更新。離線時預設 CLI 也可能無法使用，請恢復連線或指定可信任的 CLI。不要強制覆寫。

## 需求

- macOS 或 Linux，並已安裝 Node 22+ 與 Git。
- 用來對話的 host：Claude Code 或 Codex。
- 至少一個 runtime CLI 已在 `PATH` 上且完成登入，供實際執行工作的 agent 使用。獨立審查需要第二個不同的 runtime。

Skill 版號與 `agent-lyceum` 的 npm 版號各自獨立。

## 在 Git 專案開始

1. 從可信任的目錄執行上方安裝指令。重新啟動 Host，在專案開啟對話。使用 GitHub 議題時，確認 gh 已登入且有讀取權。
2. 試著說「用 Lyceum 完成 #123」。Skill 讀取議題和子票，按工作內容選擇模式。首次存取時，先確認下方所列的資料傳送風險。無須建立 YAML、指定 Persona 或手動關聯 Skill。
3. 保存回執中的 Run ID。可問「顯示這次任務的 Web 進度」、「接續原 Run 並補測」或「核對每一條驗收條件」。交付前仍需核對證據。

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

指定的模式優先。單人能完成的工作走 Solo，跨角色或可獨立派工的 Epic 走 Team。已有適用的 Team 授權就沿用。未授權時先確認，獲准後才啟動。Runtime 存取、Team、推送和發布的授權彼此獨立。

## 驗收限制

Web 只顯示目前 Data 內的 Run，不顯示外層對話。找不到任務時，先核對實體 Git 根目錄、Data 位置與 Run ID。請保留原目錄，勿搬移資料或編輯執行中的紀錄。

## 發布 Skill

用 `pnpm release:skill minor --dry-run` 在本機預覽版號。同步 main 後執行 `pnpm release:skill minor` 啟動 `npm-publish-skill.yml`。首版使用原始碼內 VERSION 的 0.1.0。後續由最新穩定的 skill-v 標籤升版，只改打包內容的 VERSION，CLI 版號不動。可用 `major`、`minor`、`patch` 或指定穩定版號。CLI 只選擇支援 API 1 的穩定版，受管理的自動更新不跨主版。

首次發布前先確認 npm 名稱的管理權，以及 `agent-lyceum-skill` 的 Trusted Publishing 已綁定本庫、`npm-publish-skill.yml` 與 `npm` 環境。獨立工作流檢查 Skill、核對實包並發布，建立 skill-v 標籤及 GitHub Release，不取代 CLI 的最新發行。若 npm 已有目標版號，只有 latest 相符且 SHA-512 完全一致時才能接續。確認 Skill 發行後再用 `pnpm release minor` 發布 CLI。CLI 發版會比對 Skill 的 npm 完整性資訊與 GitHub Release。
