# agent-lyceum

[![npm version](https://img.shields.io/npm/v/agent-lyceum)](https://www.npmjs.com/package/agent-lyceum)

[English](README.md) | **繁體中文** | [技術概覽](https://gogogohuang.github.io/agent-lyceum/)

讓 Claude Code、Codex 與 Cursor agent 共用可重複使用的專案背景、權限管理、驗證及可追溯的交付流程。使用 **Solo** 讓一位專家獨立作業，啟用 **Solo pipeline** 加入獨立審查及自動修正，或在需要多角色協作時使用 **Team**。

## 為什麼用它

- **選擇適合任務的執行方式。** Solo 與 Team 共用專案設定、角色及知識。單一任務可交給一位 agent，需要協作時則由 lead 分派給多位成員。
- **讓 agent 取得相關背景。** Persona（`AGENT.md`）定義角色，Skill 描述可重複使用的操作流程，Memory 保留經驗，專案 records 保存決策與教訓。Lyceum 在容量預算內選取相關的選用背景，並記錄實際載入的項目。
- **驗證交付成果。** 執行預先設定的驗證指令，由不同 runtime 的獨立 agent 審查已提交的版本，再透過 Delivery Gate 檢查 review 及證據是否仍然有效。
- **跨任務累積知識。** Agent 保留有範圍限制的記憶，也能提出 lesson 與 decision。經審查的知識可透過明確的 review 與 tidy 流程整理進專案 records、agent Memory 或專案 Skill。
- **管理權限與 runtime 存取。** Agent 有各自的寫入範圍、通信限制及網路存取設定。Team lead 維護共用規則與 records，獨立 reviewer 對審查目標只有讀取權限。支援的限制由 OS 沙箱強制執行。見[寫入範圍](docs/write-scope.zh-TW.md)。
- **追蹤與恢復執行。** 檔案信箱、run 狀態、context manifest、驗證 log 與審查 ledger 都可查閱。可繼續中斷的任務、在符合條件時使用備援模型，並透過 CLI 或瀏覽器檢視成本及品質。

小而單次的修改仍適合直接使用 runtime session。需要可重複使用的角色、專案知識、任務恢復、驗證或獨立審查時，就可以使用 Lyceum。

## 快速開始

本開發里程碑更動公開入口。發布後請在可信任目錄使用 Node 22 以上版本安裝共用 Skill。

```sh
npx agent-lyceum@latest skill install
npx agent-lyceum@latest skill update
npx agent-lyceum@latest skill remove
```

加上 `--host codex` 或 `--host claude` 可指定單一目標。重開 Host 後說「用 Lyceum 完成 #123」，由 Skill 判斷 Solo 或 Team 並確認授權。要看進度或續作時，提供原 Run ID。移除會保留 Home 和歷史，重裝後可接續。

## Lyceum Skill（尚未發布）

供 Claude Code 與 Codex 共用的 Skill，可將任務交給 Lyceum、在同一個 run 續作、回報進度並檢查能否交付。目前是開發版本，待發布。安裝、同意事項、相容性與移除方式見 [Lyceum Skill](docs/lyceum-skill.zh-TW.md)，已檢查的項目見[驗收矩陣](docs/lyceum-skill-acceptance.md)。

## Solo 與 Team

| 模式 | 適用情境 | 啟動方式 |
|---|---|---|
| Solo | 由單一 agent 處理明確的任務，擁有自己的 task memory 與成果。 | 指定 Solo |
| Solo pipeline | 單一 agent 實作，搭配背景選取、驗證與獨立審查。 | 啟用 `solo.pipeline` 後執行 Solo。 |
| Team | 需要多種角色、協作或平行執行的任務。 | 明確授權 Team |

只有一位成員的專案預設使用 Solo。多成員專案預設使用 Team，也可設定 `solo.default_agent` 變更預設模式。指定模式時依使用者選擇。即使預設 Solo，Skill 也能依 Epic 的獨立子任務選 Team。Resume 會沿用原本的模式及任務負責人。見[多成員專案預設使用 Solo](docs/configuration.zh-TW.md#多成員專案預設使用-solo)。

啟用 Solo pipeline 後，dispatcher 依序執行以下階段：

1. **Classify 與 Assemble（分類與組裝）** — 依專案背景規則選取 playbook、Persona、相關 Skill 與 Memory。
2. **Implement 與 Verify（實作與驗證）** — agent 完成任務後，由 dispatcher 執行已設定的驗證指令。
3. **Review（獨立審查）** — 由不同 runtime 的全新唯讀 reviewer，依任務要求、驗證及 repo 規範審查已提交的版本。
4. **Fix 與重新審查** — 將驗收範圍內的阻擋問題交回實作者修正，每次交付最多一或兩輪審查（預設兩輪）。

即使實作標示為 `completed`，仍應確認 review 結果與 `needs_human_review`。對於需要獨立審查的交付，唯讀的 Delivery Gate 會重新核對結果 branch 的 head、需求、通過驗證的 tree、審查證據及 runtime 獨立性。失敗或阻塞的 run 無法通過。見 [Solo pipeline](docs/commands.zh-TW.md#solo-pipeline) 與 [Independent review gate](docs/how-it-works.zh-TW.md#independent-review-gate)。

請 Lyceum 審查原 Run，依確認後的回饋續作。

## 運作方式

1. 任務成為寄給 Solo 負責人或 Team lead 的信件。Team 模式下由 lead 分派工作給成員。
2. Dispatcher 在每次 wake 組裝背景，並以無頭模式呼叫 runtime（`claude -p`、`codex exec` 或 Cursor 的 `agent`）。
3. Agent 把回信寫入自己的 `outbox/`，dispatcher 檢查通信權限後投遞。Team 成員可平行工作。
4. `done` 報告包含執行結果、檔案、驗證、決策與未完成項目。Dispatcher 套用已設定的完成條件，以及啟用時的 Solo pipeline 審查。

新安裝預設將專案登記、信箱、紀錄、Memory 和工作樹保存在 `~/.local/share/agent-lyceum`，不必準備設定庫。v1 不讀寫舊 Home，僅能查詢及續作 v1 任務，備份時應包含 Git 忽略的檔案。在有 commit 的 Git repo 中，run 通常從遠端預設 branch 建立任務 branch，符合條件時直接使用專案 checkout。如果 checkout 有未提交修改、HEAD 不在基準版本，HEAD 已在 `agent-lyceum/*` branch，或 checkout 已被其他 run 使用，則建立獨立 worktree。沒有遠端基準時，從本機 HEAD 建立 worktree。Worktree run 不包含未提交的修改。Team 成員使用各自的 worktree，可同時執行多個 run，並產生結果 branch（`agent-lyceum/<run-id>/<lead>`）。Lyceum 不會自動合併。

選配設定放在 `~/.config/agent-lyceum/` 或 `AGENT_LYCEUM_CONFIG_HOME`。兩個根目錄不得重疊。舊環境變數不能用來指定資料來源。

在非 Git 資料夾、沒有 commit 或使用 reftable 的 repo 中，run 直接在資料夾內工作，一次只執行一位 agent，且同時只能有一個這類 run。Team lead 也能讓同一角色的多個 instance 平行處理互不相依的任務。新的 Solo pipeline run 會保留私有的恢復快照，讓中斷的工作可依記錄的輸入及審查證據繼續。設定 `dispatcher.quota_resume.enabled` 後，因額度耗盡且已知重置時間的 run 可等待並繼續執行。詳見[一次執行如何運作](docs/how-it-works.zh-TW.md)，包含並行、失敗恢復、模型分級及開 PR。

## 背景知識與學習

可重複使用的知識存放於 Lyceum home 與各專案目錄。Solo 與 Team 可以使用相同的角色與實作 Skill。

| 背景 | 存放位置 | 用途 |
|---|---|---|
| Persona | `agents/<role>/AGENT.md`，可選 `persona.yaml` | 角色指引及任務匹配。 |
| Memory | `agents/<role>/memory/`、專案與任務記憶 | 按 agent、專案或 run 的範圍保留經驗。 |
| Skill | `skills/<name>/SKILL.md` | 可透過名稱、角色或任務關鍵字選取的操作流程。 |
| Domain | `<home>/domains/<domain>/*.md` | 供訂閱該領域的專案檢索共用知識。 |
| 專案規則與 records | 專案的 `shared/common/COMMON.md` 與 `shared/common/records/` | 共用指引、決策與教訓。 |

Persona、Memory 與 Skill 可設於全域或個別專案。專案透過 `project.yaml` 的 `domains` 訂閱領域。Skill 可以限制適用專案，獨立 reviewer 則需明確授權。選用背景共用 `dispatcher.max_optional_bytes` 容量預算；一般 Team 與 Solo 的 Memory 檢索可透過設定開啟，pipeline Solo 則有預設檢索機制。Reviewer 依需求及實際變更獨立組裝背景。可透過 context manifest 檢視選取與略過的項目。見 [Solo pipeline 與共用知識](docs/commands.zh-TW.md#solo-pipeline)。

Solo agent 可提出 decision 與 lesson，Team 中以 `-reviewer` 結尾的角色也可針對 blocker 或 major finding 提出 lesson。`proposals review` 支援跨 runtime 的獨立提案審查。`tidy` 可整併和封存 Memory 與專案 records；`tidy --reuse` 可預覽將符合條件的審查後知識整理進 agent Memory 或專案 Skill，並支援透過 approval digest 明確核准與復原操作。見[提案](docs/commands.zh-TW.md#proposals)及 [Tidy](docs/commands.zh-TW.md#tidy)。

獨立套件 [`lyceum-ctx-tool`](docs/context-tool.zh-TW.md) 也提供唯讀查詢指令與 TypeScript SDK，可探索專案規則及驗證環境資訊、組裝背景、搜尋 Markdown Memory，並依 handle 取回筆記。可在專案根目錄執行 `npx lyceum-ctx-tool@latest inspect`。

要讓 Codex 一併讀取目標檔案沿途的 `AGENTS.md`，請看 [run 使用範例](docs/context-tool.zh-TW.md#run)。Codex 沿用本機權限，可能修改檔案。

## 指令

公開命令管理 Skill，另有 `--help` 和 `--version`。請在 Host 用以下方式遷移舊指令。

| 原操作 | 改向 Lyceum 提出需求 |
|---|---|
| init、project、doctor | 設定或檢查這個專案 |
| run、call | 完成 #123，或明確要求只做分析 |
| status、resume、review | 開啟 Web、接續原 Run 或審查交付 |
| eval、tidy、proposals | 比較近十次任務、盤點記憶或列出提案 |

另行更新外部別名、排程和 Agent 規則。Web 與監看程式使用同一套件的內部 `dist/src/cli.js`。內部參數隨版本變更，不應修改進行中的 Run 檔案。

## 設定

`team.yaml` 定義可重複使用的 agent 及 runtime 存取策略，專案的 `project.yaml` 選定成員並覆寫設定。以下使用初始全域 agent 庫中的角色，預設由 Codex 執行 Solo，並設定 Team 成員名單之外的 Claude Code reviewer。請依 repo 調整驗證指令。

```yaml
# projects/web/project.yaml
dir: ~/code/web-app
team: { lead: lead }
agents:
  lead: { can_message: all, can_edit_agent_md: true }
  fe-member: { runtime: codex, can_message: [lead] }
reviewers:
  qa-member: { runtime: claude-code, model: sonnet }
solo:
  default_agent: fe-member
  pipeline:
    enabled: true
    reviewer: qa-member
    max_review_rounds: 2
verify:
  commands:
    - { name: test, run: "npm test" }
dispatcher:
  memory_retrieval: { enabled: true }
```

Pipeline 需自行啟用。你也可以透過 `--team` 執行 Team、設定依序使用的備援模型或模型分級、訂閱 Domain，以及選擇 context provider。見[設定](docs/configuration.zh-TW.md)、[Solo pipeline](docs/configuration.zh-TW.md#solo-pipeline)與[驗證](docs/configuration.zh-TW.md#驗證verify)。

## 降級（改用舊版）

啟用 `solo.pipeline`、`reviewers`、`domains` 或 `runtime_access` 等較新的欄位前，請先升級所有會讀寫該專案的 CLI。含新版證據格式的審查 ledger 可能與舊版 CLI 不相容。見 [Solo pipeline](docs/configuration.zh-TW.md#solo-pipeline) 與[升級到 run v2](docs/upgrading-run-v2.md)。

舊版程式會拒絕載入它不認識的設定鍵，包括 `model_tiers`、`verify`、較新的 `dispatcher` 欄位、`tidy`、`ship` 與 `sandbox`。降級前請備份設定與 run 資料，並從適用的設定檔移除不支援的欄位。先結束所有尚未完成的唯讀 wake，因為舊版 recovery 可能將其改動整合進 repo。也請確認未讀信件是否含有舊版不支援的 `playbook` 或 `read_only` 等 frontmatter。舊版也缺少較新的 runtime 存取防護。

## 主題

| 主題 | 閱讀 |
|---|---|
| Run 生命週期、並行、追加需求及 PR | [一次執行如何運作](docs/how-it-works.zh-TW.md) |
| 設定、模型路由及備援 | [設定](docs/configuration.zh-TW.md) |
| Solo 階段與背景選取 | [Solo pipeline](docs/commands.zh-TW.md#solo-pipeline) |
| 有證據的獨立審查與交付 | [Independent review gate](docs/how-it-works.zh-TW.md#independent-review-gate) |
| 恢復快照與保存機制 | [Solo recovery](docs/specs/38-solo-recovery.md) |
| 權限、沙箱等級及已知缺口 | [寫入範圍](docs/write-scope.zh-TW.md) |
| 讓 agent 搜尋或讀取網頁 | [網路存取](docs/web-access.zh-TW.md) |
| 在瀏覽器執行指令 | [網頁操作台](docs/web-console.zh-TW.md) |
| 在 Claude Code 內看即時 run 狀態 | [監控 mod](docs/monitor.zh-TW.md) |
| 所有指令的完整說明 | [指令](docs/commands.zh-TW.md) |
| 範圍、驗收條件與驗證 | [任務檔範本](docs/task-template.zh-TW.md) |
| 獨立的背景 CLI 與 SDK | [Context tool](docs/context-tool.zh-TW.md) |
| 從舊版升級 | [升級到 run v2](docs/upgrading-run-v2.md) |
