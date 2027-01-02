# 目錄結構

先在 Git 專案向 Lyceum Skill 提出任務。Skill 會確認授權並註冊專案。未隔離讀取權限時，Agent 及審查者可能讀取其他專案與憑證並傳給模型供應商。先確認可接受此風險。存取授權適用整個 Data，與 Team 授權分開。

設定可省略。若設定 `AGENT_LYCEUM_CONFIG_HOME` 或 `AGENT_LYCEUM_DATA_HOME`，兩個根目錄仍須完全分離。

```text
~/.config/agent-lyceum/
├── preferences.yaml
├── agents/<agent>/AGENT.md
├── projects/<project-id>/{project.yaml,agents/,skills/}
├── skills/
└── templates/

~/.local/share/agent-lyceum/
├── access.json
├── projects/<project-id>/
│   ├── registration.json
│   ├── runs/<run-id>/
│   ├── memory/
│   ├── task-memory/
│   ├── proposals/
│   ├── shared/
│   └── review-ledger.jsonl
├── worktrees/
└── logs/
```

專案位置由註冊紀錄決定。內建角色優先選用專案 Persona，其次為全域 Persona，最後使用套件預設。自訂 `agents` 區塊會取代內建角色組合。若只想調整並行上限，可只設定下列欄位。

```yaml
# projects/<project-id>/project.yaml
dispatcher:
  max_instances: 4
```


Agent 欄位：`runtime`（`claude-code`|`codex`|`cursor`；若 `model` 可辨識則可省略：`opus`/`sonnet`/`haiku`/`claude-*` → Claude Code，`gpt-*`/`o3`/`*codex*` → Codex，`grok-*` → Cursor；優先順序：專案 runtime > 專案 model > 全域 runtime > 全域 model）、`model`、`effort`（Claude Code：`low`|`medium`|`high`|`xhigh`|`max`，經 `--effort`；Codex：`minimal`|`low`|`medium`|`high`|`xhigh`，經 `model_reasoning_effort`；Cursor：**不支援** — 不要設 `effort`；Claude Code 與 Codex 未設則用 CLI 預設）、`agent_md`、`memory.global` / `memory.project`、`resume`（同一封信的 retry／redo 可載回 session；預設只有 lead）、`resume_across_mail`（新信接回該 agent 的 session；預設 `true`，見[跨信件接回與喚醒上限](#跨信件接回與喚醒上限)）、`can_message`（`all` 或清單；預設 `[lead]`，lead 預設 `all`）、`can_edit_agent_md`（預設只有 lead；成員仍可寫自己的 `agents/<name>/AGENT.md`，這不會開放改別人的人設或 repo 指令檔）、`can_ask_user`（可用 `type: ask` 信件向你提問並暫停 run 等待回答；預設只有 lead）、`allow_web`（`none`|`search`|`fetch`：agent 可以使用多少網路，不設就是不開；見下方「網路存取」）、`allow_mcp`（完整 MCP 工具名稱清單，如 `mcp__<server>__<tool>`，僅 Claude Code；agent 以 `dontAsk` 模式執行，已連線 server 的工具未列入就會被拒；不支援萬用字元，寫入類工具請不要放），`sandbox`（`write`、`network`、`local_binding`、`unix_sockets`：以 agent 為單位的 sandbox 放寬，不設就全關；見 [Sandbox 放寬](#sandbox-放寬)）、`ship`（`true` 或 `{ verify?, timeout_sec? }`：Claude Code、Codex **與** Cursor 喚醒時寫入 ship session，並在 prompt 給出 `internal ship` CLI；預設關閉；見 [Ship](#ship測試過才留下的編輯)）。

`doctor` 檢查的規則：至少 2 個 agent（lead 加一位成員；範本預設是三位）、lead 在 agent 清單內、每個 agent 都有 runtime（明設或由 `model` 推斷）且 `AGENT.md` 存在、`effort` 對該 runtime 合法（若 `runtime` 與可辨識的 `model` 矛盾則警告）、`can_message` 的目標存在，以及記憶資料夾互不重疊。零設定並行變更中移除的設定（見[升級](upgrading-run-v2.md)）仍可載入，只會產生警告。

### Cursor runtime

使用 Cursor CLI 二進位 `agent`，搭配 **grok-\*** 模型（需可使用 Grok 的 Cursor 帳號）。明設 `runtime: cursor` 時必須明設 grok 模型；`inferRuntime` 會把可辨識的 `grok-*` `model` 對應到 Cursor。

```yaml
# project.yaml（或 preferences.yaml）
agents:
  grok-reviewer: { runtime: cursor, model: grok-4.7 }
```

`doctor` 會像其他 runtime 一樣 probe `agent`。Resume 傳入已存的 `session_id`；Cursor 的 session 可能以設定目錄（每次 run 的 `workDir`）為範圍，跨 run 的 resume 尚未驗證。sandbox 與 `allow_web` 行為見[寫入範圍](write-scope.zh-TW.md)。

啟動新 run 時，只有驗證指令、主腳本與前後置腳本、根目錄已提交的 `.npmrc` 完全相同，才會沿用本機核准。新 commit 的測試、設定、被呼叫的腳本與依賴可能在沒有逐次確認下於沙箱外執行。沿用不會授予安裝、網路、額外寫入或開 PR 的權限。Core 會在專案鎖內原子替換 `registration.json`，建立新 commit 專屬的核准。`reuse.sourceCommit` 指向上一筆核准的 commit。原因、Node 與 npm 版本和依賴狀態只供查證。可調整 dispatcher 的逾時與實例數。若設定改變角色、驗證或權限，請檢查提示的欄位。請先提交或還原工作區的 `package.json` 變更。既有 run 維持原核准。

專案可省略 `model`，或在 `agents.developer`、`agents.coordinator`、`agents.inspector`、`reviewers.reviewer` 使用與該角色核准時完全相同的模型字串。移除模型後自動沿用仍保留原紀錄。若新增或更換自訂模型，或舊核准沒有該模型紀錄，需明確重新核准一次。預覽回傳 `consent_required` 時，先比對 `previousModels` 與 `models`，再核准完整 SHA。`effort`、`agent_md`（包括省略預設路徑）、runtime、權限、fallback、審查設定或 `model_tiers` 與預設不同，仍會阻擋重新核准。 `registration.json` 第 2 版以 `models` 分角色保存自訂模型，不計入核准摘要。舊版 CLI 會拒絕含此欄位的登記檔。核准時沒有自訂模型就省略此欄位。

並行不需要設定：在有 commit 的 git repo 裡，run 預設從 remote 的預設分支開出 `agent-lyceum/<run-id>/<lead>`，你留在專案資料夾，每個成員在自己的 worktree。目錄不乾淨、`HEAD` 不是那個分支的 commit、`HEAD` 已在 `agent-lyceum/*`，或已有 checkout run 佔著資料夾時，lead 改走 worktree，基準仍是那顆 commit；沒有 remote 基準則從你本地的 `HEAD` 開 worktree。run 結束後 `HEAD` 留在任務分支，`resume` 時你必須還在 `task_branch` 上。兩個專案共用一個 repo 沒有跨專案鎖。否則 run 直接在該資料夾工作、一次一個 agent。見[一次執行如何運作](how-it-works.zh-TW.md#同時執行多個-task)。

## 多成員專案預設使用 Solo

保留原有的 `team.lead` 和 `agents`，將以下設定加入 `project.yaml` 的 `solo` 區段。範例假設 `fe-member` 已列在 `agents`。

```yaml
solo:
  default_agent: fe-member
```

明確指定模式時，請直接向 Skill 說明。混合依賴的 Epic 可優先選 Team，即使已設定 Solo 預設。

## 共用模型

初次設定 managed 專案時指定 `--developer codex --reviewer codex`，也可以兩者都選 `claude-code`。省略 reviewer 時仍會尋找第二個可用的 runtime。審查需要驗證指令。註冊後可在 `preferences.yaml` 為四個角色指定同一個支援的模型。這些偏好會套用到其他專案。

```yaml
agents:
  developer:   { model: gpt-5 }
  coordinator: { model: gpt-5 }
  inspector:   { model: gpt-5 }
  reviewer:    { model: gpt-5 }
```

Solo 每次正式審查都開全新唯讀 session，不沿用實作對話。參與該次執行的角色不能自審。明確設定 `verify.cross_runtime: true` 時，包含 fallback 在內都必須跨 runtime。Team 保留原有規則。所有成員都使用同一個 runtime 時，coordinator 仍可要求 inspector 審查，完成任務時不強制要求跨 runtime 的 pass。

## 單一 Agent 專案

若自行設定單一角色，請指定該角色為 lead。

```yaml

team:
  lead: fe-member
agents:
  fe-member: {}
```

請向 Skill 提出 Solo 任務。若政策要求跨 Runtime 審查，仍須具備獨立審查者。

單成員專案若要求獨立審查，請明確設定 `verify.cross_runtime: true`。若交付包含 repo 變更，即使驗證指令全數通過，仍會回報 `partial`，等待對交付版本進行獨立唯讀審查。若無法檢查 repo，會視同有變更。沒有 repo 變更的交付可以完成。不需要獨立審查的 Solo 任務可以省略此欄位。

可用 [`review submit`](commands.zh-TW.md) 指定另一個 runtime 的 reviewer 審查，再用 `review gate` 確認。要給 reviewer 專案設定，或定義只屬於本專案的 reviewer，請放在 `reviewers:` 而不是 `agents:`（`agents:` 多一筆就不再是單一 agent 專案）：

```yaml
reviewers:
  code-reviewer:
    model: gpt-5   # 實作者跑在 codex 時改用 runtime: claude-code
```

`review submit` 依序查 `reviewers:`、`agents:`、global `preferences.yaml`；run 不會喚醒 `reviewers:` 的項目。

### 各 runtime 共用一個 Skill 目錄

使用內建 Skill 無須設定關聯。自訂 Skill 可放在 Config 的 `projects/<project-id>/skills/<name>/SKILL.md` 或 `skills/<name>/SKILL.md`。執行時依任務與權限選擇，無需在兩端建立符號連結。


## Solo pipeline

`project.yaml` 的 `solo.pipeline` 讓 solo run 變成 classify、assemble、implement、review、fix，並由獨立的 reviewer 審查。預設關閉。

```yaml
solo:
  pipeline:
    enabled: true
    max_review_rounds: 2   # 1 或 2（預設 2）
    reviewer: frontend-reviewer   # 開啟時必填：唯讀的 reviewer agent
    common_agent:             # optional
      runtime: codex
      model: gpt-5
      effort: low
```

先升級所有會讀取或寫入此專案的 CLI，再啟用 pipeline 或加入 `common_agent`。舊版把含 v2 的 review ledger 視為損壞。舊版可忽略 `state.json` 新增的 `review_reason`。

`common_agent` 的三個欄位都可省略。省略 runtime 時先從 model 推斷，再沿用實作者的 runtime。省略 model 或 effort 時使用該 runtime 的預設值。分類支援 Codex 與 Claude Code。Cursor 無法提供同等的工具限制，因此會走確定性路徑。未設定整個區塊時不呼叫模型。

為 `investigate`、`fix`、`feature`、`refactor` 各寫一份 `PLAYBOOK.md`。優先讀取 `projects/<project>/playbooks/<name>/PLAYBOOK.md`，其次是 `<home>/playbooks/<name>/PLAYBOOK.md`。用自然語言說明選擇依據，例如「修復回歸時，優先選熟悉該模組的 persona，搜尋失敗案例和測試技能。小範圍修改優先用 low。」缺少任何一份就不呼叫模型，記為 `unclassified`。

- 開啟後，只有一個 Agent 且 `verify.cross_runtime: true` 的專案不再因等待審查而以 `partial` 結束：run 以 `completed` 結束，再由 pipeline 審查，所以請看 `review`（`pass`、`exhausted`、`fail`、`skipped`）與 `needs_human_review`，不要只信 `completed`。細節見 [Solo pipeline](commands.zh-TW.md#solo-pipeline)。
- persona 選取可用選用的 `agents/<name>/persona.yaml`（`scope`、`keywords`、`skills`）。關鍵字清單要短，因為分數是任務裡找到的關鍵字比例。
- Skill 是 `projects/<name>/skills/` 或 `<Config>/skills/` 底下含 `SKILL.md` 的資料夾；任務檔（front matter 的 `skills: [a, b]`）或 persona（`persona.yaml` 的 `skills`）用名稱指定。見 [commands.zh-TW.md](commands.zh-TW.md#solo-pipeline)。

## 喚醒逾時

省略 `project.yaml` 的 `dispatcher.wake_timeout_sec` 或整個 `dispatcher` 時，每次 Run 喚醒、Run 獨立審查與 `review submit` 各有 1800 秒。`call`、分類與記憶整理各有 600 秒。Run 與審查中的語意 Skill 選取每次也預設為 600 秒。

明設非負整數時，以上操作（含語意 Skill 選取）都會沿用該專案的設定值。例如 `dispatcher: { wake_timeout_sec: 600 }` 會讓 Run 與審查也限時 600 秒。設為 `0` 會停用計時器，卡住時可能需要手動中止。未指定專案的 `call` 一律使用 600 秒。驗證指令另用 `verify.commands[].timeout_sec`。

`doctor --resolved` 在未設定時列出 `dispatcher.wake_timeout_sec = 600` 和 `effective.run_and_review_timeout_sec = 1800`，來源都是 `default`。後者只供顯示。明設時只列共用值及其來源 `project.yaml`。

## 平行實例

lead 可以讓一位成員同時以多個實例執行；見[同一成員的平行實例](how-it-works.zh-TW.md#同一成員的平行實例)。唯一的設定是選填的：

```yaml
# project.yaml
dispatcher:
  max_instances: 2   # 選填，1–8；沒寫 = 4；1 = 不平行
```

- `max_instances` 是一位成員在一個 run 裡最多可有的實例數，值為 `1`–`8` 的整數；其他值會載入失敗並指出 `dispatcher.max_instances`。除非你明寫，`doctor --resolved` 不會顯示它。（規格 23.4、23.13）
- `max_awake` 是 worktree 模式一輪最多同時喚醒幾個成員（不含 lead），值為 `1`–`16` 的整數；其他值會載入失敗並指出 `dispatcher.max_awake`。沒寫時是 8。除非你明寫，`doctor --resolved` 不會顯示它。lead 仍單獨醒。直接在資料夾工作的 run 仍一次只醒一個人。還有信的人留到下一輪。
- `max_optional_bytes` 只限制 user prompt 裡*可選*項目的 UTF-8 位元組（issue #211）：非負整數或 `null`；未寫／`null` = 舊行為（納入全部可選項）。預算含每個可選項的本文與呼叫端計入的標頭／分隔（`src/context-select.ts` 的 `framingBytes`）；必選項目永不拿掉。除非你明寫，`doctor --resolved` 不會顯示它。見[指令 — eval wakes](commands.zh-TW.md#eval-wakes)。舊版程式會拒絕含 `dispatcher.max_optional_bytes` 的 `project.yaml`（「Unrecognized key」）；改用舊版前請拿掉此鍵。
- `context_providers` 可選開啟喚醒 prompt 的環境事實（issue #213）：提供者名稱陣列；可用 `"repository"`（本機 Git origin）、`"workspace"`（實際工作目錄、HEAD 與唯讀政策）、`"verification_environment"`、`"run_baseline"` 及 `"task_references"`。未寫或 `[]` = 舊行為（不解析；prompt 與 `wake-metrics.jsonl` 列位元組不變 — 沒有 `contextResolution` 欄）。未知名稱會載入失敗並指出 `dispatcher.context_providers`。已解析的事實變成可選的 `<environment_facts>` ContextItem（issue #211）；`unavailable`／`ambiguous` 不寫入 prompt。遠端 URL 中的憑證會剝除，絕不注入或記錄。非空時，每筆 wake metrics 列可含 `contextResolution`（僅 provider outcome、耗時、選擇後事實位元組 — 見[指令 — eval wakes](commands.zh-TW.md#eval-wakes)）；尚無快取（S2）。除非你明寫，`doctor --resolved` 不會顯示它。舊版程式會拒絕含 `dispatcher.context_providers` 的 `project.yaml`（「Unrecognized key」）；改用舊版前請拿掉此鍵。

  - `verification_environment` 回報最多六個本機 Node 套件的 lockfile 與依賴狀態。pnpm 會比對專案與安裝目錄的 lockfile。也會列出 agent 工作目錄及主要 runtime 的 sandbox allowances、dispatcher 的驗證目錄與檢查名稱，以及已有的 dispatcher 驗證結果。可辨識的套件腳本會顯示指令，其餘顯示設定名稱。Loopback、IPC 等實際執行能力標為未探測。
  - `run_baseline` 回報已記錄的 base ref 和 commit、與其不同的 workspace 起點 commit，以及指定的 review base／head。
  - `task_references` 從原始任務和最新的使用者 follow-up 列出最多八筆明確引用。支援 `LT-30591` 這類工單編號、`PR #729`、Jira 格式的工單網址、GitHub issue／PR 網址、固定到完整 commit ID 的 GitHub 檔案網址，以及完整的 Lyceum run ID。同專案已結束的被引用 run 也會附上已記錄的 outcome、結果 commit 及最近一次 dispatcher 驗證結果。網址只作為參考。

  所有 provider 都只讀取本機資料。變更整合後，lead 另外會收到跨 runtime 審查尚缺的條件，這部分不受可選 context 位元組上限影響。

- 不論怎麼設定，下列情況有效上限都是 1：run 不在 worktree 模式（見[一次執行如何運作](how-it-works.zh-TW.md#同時執行多個-task)）、lead、solo run、使用舊版 mailbox 配置的 run、以及名稱不能當 branch 名稱的成員。下列兩種情況則是調低上限而非設為 1：設定中有 agent 取了實例會得到的名字（見「名稱」），以及在特定 run 中某個實例可能寫入成員的共用記憶（見下）。實例從 2 起依序檢查，上限停在第一個衝突實例之前（上限 `k-1`）。（`src/instances.ts` 的 `instanceCap`）
- **混用版本：** 舊版 binary 會以「Unrecognized key」拒絕含 `dispatcher.max_instances` 的 `project.yaml`（和任何新鍵一樣），也看不到用過實例的 run（state `schema_version: 3`）；見[升級](upgrading-run-v2.md#parallel-instances-run-state-v3)。若會在版本之間切換，請不要寫這個鍵（預設是 4）。（23.4、23.10）
- **記憶路徑：** 成員的 `memory.global`／`memory.project` 不可在 run 資料資料夾（`task-memory/`、`runs/`、`worktrees/`、repo 的 git dir）之內或包含它們，因為該成員的其他實例會在那裡寫入。只有在某個 run 裡共用記憶確實與該實例的可寫路徑（其 worktree、git dir 或 run 資料夾）重疊時，上限才會降低：這是逐 run、逐實例判斷，有衝突的實例不會被開啟（上限 `k-1`）。`doctor` 的檢查範圍較廣，其警告僅供參考：確定衝突（記憶包含某個資料夾）的措辭是「runs one task at a time」，記憶位在其中一個資料夾之內則是「may prevent extra instances for some runs」。已有實例的 run，若其中某實例現在會有寫入共用記憶的能力，`resume` 會拒絕。`doctor` 還有其他關於實例的訊息（主體都是 `instances`）：你明寫 `max_instances` 大於 1、但這裡的 run 在 checkout 內輪流執行時給警告；成員名稱不是有效 branch 名稱時給 info；Codex 且沒有 OS sandbox 的成員，給 info（若你明寫了 `max_instances` 則是警告），說明只有成員本身會寫它的記憶，其他實例只是被告知不要寫。（`src/instance-containment.ts`、`src/instances.ts`、`src/doctor-instances.ts`）
- **名稱：** 設定中有 agent 取了實例的名字（`frontend` 也是角色時的 `frontend--2`），會讓 `frontend` 的實例數受限，並產生指出衝突 agent 的 `doctor` 警告。（`src/doctor-instances.ts`）

### Lead AGENT.md 平行 task 指引

功能可用時，harness 會在 lead 的系統提示加上 `## Parallel tasks` 段落。`init` 也會在它建立的 lead persona 放一條簡短規則，但不會改動現有的 `AGENT.md`：harness 加入的原文是 `src/prompt.ts` 的 `PARALLEL_SECTION`，`init` 寫入的那行是 `src/scaffold.ts` 的 `LEAD_PARALLEL_HINT`。要讓你自己的 lead 有類似規則，下面的段落是可自行調整的範例（較短的改寫，不是 harness 的原文）。（23.12）

```markdown
## Parallel tasks
- Mark a task `parallel: true` only when it is independent of the other open tasks and changes different files.
- Before sending tasks you want in parallel, list in each task's `## Scope` the files it will touch. If two lists overlap, do not mark them parallel.
- Work on shared components, types, routes, configuration or design tokens goes first, alone and without the flag; send the dependent tasks after it is integrated.
- Send each parallel task as its own new `task` (not a reply). Instance 1 keeps the member's name; the others are `<member>--2`, `<member>--3`.
- Send revisions as a reply (`reply_to`) to the mail of the instance that did the work. An instance whose work is blocked takes no new task until that work is in the repo: reply to the failure about it to redo it.
- After parallel work is back, have one member type-check and test the combined result before you send `done`.
```

（上面的範例是給 agent 讀的 AGENT.md 內容，所以保留英文。）

## Sandbox 放寬

以 agent 為單位、需明確開啟的 OS sandbox 放寬。預設全關；沒寫 `sandbox` 的 agent 拿到的設定與以前完全相同。設計見 [spec 25](specs/25-sandbox-allowances.md)。spec 25 已在 0.28.0 實作；標「未驗證」的端到端效果尚未實測。

```yaml
# project.yaml（或 preferences.yaml）
agents:
  fe-member:
    sandbox:
      write: [~/.cache/foo, /tmp/bar]        # repo 之外額外可寫的路徑
      network: [registry.npmjs.org]          # Bash 可連的主機
      local_binding: true                    # 在本機 bind 連接埠／接受連線
      unix_sockets: [/private/tmp/tsx-501]   # 此路徑下的 Unix socket（bind 與 connect）
```

四個鍵都可省略；`[]` 與 `false` 等同不寫。`sandbox` 底下的未知鍵是設定錯誤。`project.yaml` 的 `sandbox` 整個取代 `preferences.yaml` 的，不逐鍵合併，所以專案可以收窄團隊檔允許的範圍。lead 與其他 agent 同樣處理。

**路徑規則**（`write` 與 `unix_sockets`）：

- 會展開 `~`。**不會**展開 `$TMPDIR` 與其他環境變數：請自行解出，例如 `printf '%s\n' "$TMPDIR/tsx-$(id -u)"`，把結果的絕對路徑貼進去。
- 展開 `~` 後必須是絕對路徑；相對路徑會被拒絕。
- 拒絕 pattern 字元 `* ? [ ] { } ( ) !`、反斜線與控制字元。
- 路徑不得等於、位於或包含受保護路徑。禁止範圍（來自 `src/sandbox-invocation.ts` 的 `protectedPathsFor`）：agent-lyceum 設定資料夾與 repo（含自己的記憶）、所有 agent 的 `AGENT.md`、記憶資料夾、inbox 與 outbox、`COMMON.md` 等共用情境檔、repo 的 `CLAUDE.md`／`AGENTS.md`、紀錄資料夾、`~/.claude`、`$CODEX_HOME`（未設為 `~/.codex`），以及這些路徑的任何祖先（例如 `~`）。invocation 當下的檢查還涵蓋該 run 的資料夾、worktrees 根目錄、其他 agent 的 worktree 與 git 目錄、git common dir，以及該 agent 的寫入保護路徑。錯誤訊息會指出鍵、索引與受保護路徑。每次 invocation 前會在真實路徑（解開 symlink）上再檢查一次。
- **拒絕。** 被拒絕的 invocation 不會啟動 runtime。它寫一筆 `sandbox-refused` 事件（`agent`、`runtime`、`reason`，有路徑時加 `path`），並回傳 `config` 失敗：不重試、不 backoff、不換備援。在 run 裡，被拒的喚醒仍佔一個 round，run 以 `agent_failed` 結束（被拒的是 lead 則為 `lead_failed`），原因寫在 run 的失敗紀錄（`state.failure.error`），不會喚醒 lead。`call` 做同樣的檢查，把 `sandbox` 與 `sandbox-refused` 事件以 JSON 行印在 stderr，被拒時以非零 exit 結束（`Call failed: …`，`src/cli.ts:607`）。
- 尚不存在的路徑允許（`doctor` 印 info）；agent-lyceum 不會替你建立。

`network` 填含點的主機名，如 `registry.npmjs.org`（轉小寫；最多一個開頭的 `*.`；不可有 scheme、port、路徑、IP 或單獨的 `*`；`localhost` 這類單一標籤主機會被拒絕，見 `src/schema.ts` 的 `DOMAIN_RE`）。Claude 是否支援 `*.` 未驗證。

**各 runtime 實際拿到的：**

| 鍵 | Claude Code | Codex | Cursor |
|---|---|---|---|
| `write` | 加進 `Edit` 規則、sandbox `allowWrite` 與 `--add-dir` | 加進 `sandbox_workspace_write.writable_roots`；有權限 profile 時也加進 profile | 以每次 wake 的 `cli-config.json`（`CURSOR_CONFIG_DIR`）內 `Write(...)` 規則套用，並加 `--sandbox enabled`；`--workspace` 之外的路徑另加 `--add-dir` |
| `network` | `sandbox.network.allowedDomains`（逐網域） | macOS：權限 profile，逐網域。其他平台只要有任何網域就開 `network_access=true`：**所有主機**，不只列出的；`doctor` 警告 | **未套用**（目前不會送出任何網路設定；`doctor` 顯示「not applied by cursor」） |
| `local_binding` | `sandbox.network.allowLocalBinding: true` | macOS：權限 profile。其他平台不套用；`doctor` 警告 | 不套用；`doctor` 警告 |
| `unix_sockets` | `sandbox.network.allowUnixSockets` | 不套用；`doctor` 警告 | 不套用；`doctor` 警告 |

**Codex 權限 profile（macOS）。** 設了 `network` 或 `local_binding` 時，Codex 會透過 `-c` 參數拿到名為 `agent-lyceum` 的 profile，只對該次 invocation 有效，不會改你的 `config.toml`。它繼承 `:workspace`，所以 `.git`、`.codex`、`.agents` 仍是唯讀。以下在 codex-cli 0.179.0 的新 session 與續接 session 驗證過：

- 它會取代你 `config.toml` 裡的 `sandbox_mode`，包括 `danger-full-access`。
- 網域由 Codex 的 `network_proxy` 功能強制，Codex 將它標為實驗性。只設 `local_binding` 時，連不到任何外部主機。
- **指令若透過 proxy 連到清單外的主機，整個指令會被中止**，包括 dev server，不只是該次連線失敗。請列出指令需要的主機。
- 同時會傳 `sandbox_mode="workspace-write"`，用意是當作不支援 profile 的 Codex 的底線：不會多開任何權限（未在舊版實測）。

帶 policy override 的喚醒（例如記憶整理）不會套用任何放寬。沒有 OS sandbox（Windows、沒有 `bwrap` 的 Linux）時：Claude 的 `write` 只擴大 `Edit` 工具規則，Bash 可繞過，其他鍵無作用；Codex 只靠提示，沒有任何放寬被強制。`doctor` 會逐 agent 說明。各鍵真正放行的範圍見 [寫入範圍](write-scope.zh-TW.md#sandbox-放寬)。

`doctor` 逐 agent 列出要求的放寬（`writes outside repo`、`network`、`local_binding`、`unix_sockets`，以及 runtime 是否套用）和上述警告；`doctor --resolved` 只對有設定的 agent 顯示 `agents.<name>.sandbox`。它顯示的是 agent-lyceum 產生的內容，不是 runtime 算出的合併後 policy（使用者層級的 Claude `settings.json` 可能再疊加；未驗證）。每次帶放寬的喚醒會在 run log 寫一筆 `sandbox` 事件，並列要求值與實際套用值。

## Chromium 截圖

截圖功能預設關閉。要啟用，請在專案的 `project.yaml` 最上層加入以下設定。

```yaml
screenshots: true
```

在 macOS 主機上，使用可信任的 Playwright 執行 `playwright install chromium --only-shell`，將 Chromium Headless Shell 安裝到目前帳號的預設快取目錄（`~/Library/Caches/ms-playwright`）。請勿授予 worker 寫入這個目錄的權限。主機會從固定路徑選用符合本機架構且安裝完整的最新版本，忽略自訂瀏覽器路徑，也不會啟動桌面版 Chrome。

在主機上執行 `doctor`。啟用截圖後，`doctor` 會啟動同一個瀏覽器，載入簡單的離線頁面並檢查 PNG。若找不到瀏覽器、沙箱或瀏覽器啟動失敗、圖檔無效，或超過 60 秒仍未完成，相關的視覺驗收項目會維持**未驗證**。

`doctor` 只檢查能否正常繪製頁面。要測試完整流程，請在主機的原始碼目錄執行 `LYCEUM_TEST_CHROMIUM=1 npm test -- test/screenshots.test.ts`。測試涵蓋 data URL 頁面，以及使用模擬 worker 的 Solo 和 Team 執行流程。三項測試都要求 Chromium 實際繪製頁面，並記錄 PNG 尺寸和指定像素的顏色。只有在頁面來源不透明（opaque origin）且無法存取 localStorage 時，該像素才會呈現預期顏色。

在 Solo 和 Team 模式下，有寫入權限的 Claude Code worker 每次喚醒都會收到新的請求與結果檔案路徑。Codex 和 Cursor 無法要求截圖。唯讀審查和單獨呼叫（`call`）也無法啟動瀏覽器。所有 worker 指令仍受沙箱限制。

1. 在 worker 沙箱內準備一份可獨立顯示的 UTF-8 HTML。依照專案既有的網路規則取得樣式、指令碼、字型和圖片，直接嵌入 HTML。Chromium 全程離線，載入子資源和重新導向時也一樣。不支援線上網址、本機檔案路徑或額外的瀏覽器參數。請求會包含 HTML 全文，請勿放入敏感資料。主機透過專用的 DevTools 管線將 HTML 以 data URL 傳給瀏覽器，等指定頁面載入完成，再透過同一條管線取得 PNG。過程中不會開啟偵錯連接埠。
2. 在指定的 outbox 內，先將 JSON（例如 `{"html":"<p>Example</p>","width":390,"height":844}`）寫入暫存檔，再將檔案重新命名為請求路徑。依序使用 1 到 6 的編號，同一次請求須將請求與結果路徑中的 `N` 換成相同編號。HTML 上限為 96 KiB，整份 JSON 上限為 256 KiB，寬和高都必須是 100 到 4096 之間的整數，單位為像素。
3. 送出下一個請求或結束本次喚醒前，先等候結果，最長 75 秒。檢視 `png` 欄位指向的圖檔，回報路徑並說明頁面的準備方式。若結果為 `unverified: true`，請回報錯誤。若未收到回應或頁面不完整，相關驗收項目也應維持未驗證。

每次截圖都使用獨立的暫存瀏覽器設定檔。dispatcher 會將圖檔和 JSON 回執存放在該次 run 的 `screenshots/` 目錄，位於 Git 工作目錄之外。成功時，回執會包含圖片尺寸和 HTML 的 SHA-256。獨立審查時可查看這個目錄。worker 提供的頁面可能已過時或是模擬內容，審查時應逐張核對截圖是否反映本次變更。

## Ship（測試過才留下的編輯）

單一 agent 在 wake 內透過 **本套件 CLI**（`internal ship`，不是 Turnpack／外部 MCP）一次套用多檔 search/replace、跑 verify，失敗則逐 byte 還原。Claude Code、Codex 與 Cursor 共用同一入口。不改 mail／dispatcher／`done` 契約；與專案層 `verify`（lead `done` 後）互補。設計見 [spec](superpowers/specs/2026-11-15-agent-ship-design.md)。

```yaml
# project.yaml
agents:
  fe-member:
    ship: { verify: "npm test -w web", timeout_sec: 120 }   # Claude Code、Codex 或 Cursor 皆可
```

- **預設關閉。** `ship: true` 或 `{ verify: … }` 才開啟；至少要能解析出一條 verify 指令：`ship.verify`（單一指令），否則用**整條** `project.verify.commands`。兩者都沒有時不寫 session、agent 不會拿到 ship，且 `validate`／`doctor` 會警告。
- **所有 runtime（Claude Code、Codex、Cursor）：** wake 寫入 `ship-session.json`（root／verify `commands`／deny），並把**完整 CLI 命令**寫進 system prompt；agent 用 Bash（或同等）執行，stdin 只傳 `edits` JSON。
- **verify 固定：** 只跑 session 裡的指令，依序執行、遇到第一個失敗就停（結果會指出是哪個指令）；請求 body 不可帶別的 verify。指令在 agent 行程的 shell 環境執行（與內建 Bash 同類；文件需知會風險）。
- **逾時：** 用專案指令鏈時，每條指令用自己的 `timeout_sec`；`ship.verify` 是單一指令，使用 `ship.timeout_sec`（預設 120）。若設了 `ship.timeout_sec`，會覆蓋每條指令的逾時。prompt 會告知 agent 最長總驗證時間，讓它把 shell 工具的逾時設得更長。
- **中斷：** 收到 SIGINT／SIGTERM／SIGHUP 時，CLI 會取消 verify、還原所有檔案，並以 exit 1 結束。SIGKILL 無法攔截，被強制砍掉時可能留下已修改的檔案。
- **路徑：** 只能改工作目錄內相對路徑；套用 `writePolicy.deny`、拒絕 symlink 與 `.git`。只差大小寫的路徑會一併拒絕（在不分大小寫的檔案系統上可能是同一個檔案），`.git` 與 deny 的比對也不分大小寫。
- **檔案權限：** 成功與還原時都會保留原檔的權限位元。檔案是寫成暫存檔再 rename 覆蓋原檔，所以指向該檔的 hard link 與擁有者不會保留。
- **不強制：** agent 仍可用內建 Edit；prompt 會建議多檔／需過測時用 ship CLI。
- Policy 喚醒（例如 `tidy`）不寫 ship session。

## 備援模型

模型因暫時性原因持續失敗時，run 可以改用備用模型繼續，而不是直接停下來；見[喚醒失敗時](how-it-works.zh-TW.md#喚醒失敗時)。備用模型是一個有順序的清單 `fallback`，每個項目的欄位如下：

- `model`、`runtime`、`effort`，都是選填，但每個項目至少要有 `model` 或 `runtime`。沒寫 `runtime` 時由 `model` 推斷（規則與 agent 相同），推斷不出來就沿用該 agent 自己的 runtime。只寫 `runtime` 不寫 `model`，表示用該 runtime 的預設模型。`effort` 必須對該項目的 runtime 合法。沒寫 `effort` 的項目用它那個 runtime 的 CLI 預設，不會沿用主要模型的 `effort`。

寫在哪裡，優先順序由高到低：

1. `project.yaml` 的 `agents.<name>.fallback`；
2. `preferences.yaml` 中該 agent 的 `fallback`；
3. `project.yaml` 的 `dispatcher.fallback`，由沒有自己清單的所有 agent 共用；
4. 都沒有：該 agent 沒有備用模型。

agent 設成 `fallback: []` 表示不備援，即使有設 `dispatcher.fallback`。`dispatcher.fallback_cooldown_sec`（預設 `300`）是在這次 run 中，遇到 `rate_limit` 或 `quota` 的模型被略過多久；設為 `0` 表示永遠不冷卻。

```yaml
# project.yaml
dispatcher:
  fallback_cooldown_sec: 300
  fallback:                                   # 所有沒有自己清單的 agent 的備用模型
    - { model: sonnet }                       # runtime 由 model 推斷：claude-code
    - { runtime: codex, model: gpt-5, effort: high }
agents:
  reviewer: { fallback: [] }                  # 這個 agent 不切換
  pm:       { fallback: [{ runtime: claude-code, model: haiku }] }
```

下列情況設定會載入失敗（`doctor` 與 `run` 會回報錯誤）：

- 項目既沒有 `model` 也沒有 `runtime`，或推斷不出 runtime；
- 項目的 `effort` 不適用於它的 runtime；
- agent 自己的清單裡，項目與該 agent 自己的 runtime 和 model 都相同。共用的 `dispatcher.fallback` 若剛好含有某個 agent 自己的模型則不算錯誤，該項目對這個 agent 會直接略過；
- 備用模型的防護比主要模型弱：在記憶、`AGENT.md`、其他 agent 的 context、交接筆記或 repo 的 `CLAUDE.md`／`AGENTS.md` 這幾項，備用模型是 `prompt-only` 而主要模型更強。例如沒有 OS 沙箱時，`claude-code` 退到 tool rules，但 `codex` 備援會是 prompt-only，這個切換會被拒絕。見 [Write scope](write-scope.zh-TW.md)。
- 備援透過 `sandbox` 被允許的比主要的更多：只計 runtime 與平台實際會套用的部分，依 `network`（none < domains < all）、`local_binding`（off < on）、`unix_sockets`（off < on）比較。例如 `claude-code` 主要模型設了 `network: [registry.npmjs.org]` 而備援是 `codex`：在 macOS 上可接受，因為兩者都逐網域套用；其他平台會被拒絕，因為 Codex 會連所有主機。每次 invocation 前會重查整條備援鏈。見 [Sandbox 放寬](#sandbox-放寬)。

只要有任何 agent 設了備援，`doctor --resolved` 就會顯示生效的備援鏈與它的來源。

## 模型分級

agent 的 `model` 可以是「上限」而不是固定選擇：lead 在 task 上標 `tier: low|mid|high`，dispatcher 就用同一 runtime 上較便宜的模型喚醒成員，絕不超過它的 `model`。tier 如何選擇與套用見[每個 task 的模型分級](how-it-works.zh-TW.md#每個-task-的模型分級)。（spec 24.1）

```yaml
# preferences.yaml（全域）或 projects/<name>/project.yaml
model_tiers:
  claude-code: [claude-haiku-5-5, claude-sonnet-5-5, claude-opus-5-5]   # 低 → 高
  codex: [gpt-6.1-mini, gpt-6.1-sol]
agents:
  node-engineer: { model: claude-opus-5-5 }    # 可用：haiku、sonnet、opus
  docs-writer:   { model: claude-sonnet-5-5 }  # 可用：haiku、sonnet（上限 sonnet）
  cli-reviewer:  { model: gpt-6.1-sol }        # 可用：gpt-6.1-mini、gpt-6.1-sol
```

- **寫在哪、如何合併：** `model_tiers` 是頂層鍵，每個 runtime（`claude-code`、`codex`）一條清單，由低到高排列；`preferences.yaml` 與 `project.yaml` 都可寫。同一 runtime 以 project 整條取代 team；在 `project.yaml` 寫 `model_tiers: { codex: [] }` 即在該專案關掉 Codex 階梯。（24.2 D-01、24.3）
- **`model` 是上限：** agent 可用階梯上從最低到它的 `model`（含）的項目，更高的永遠不用。`model` 必須在它所屬 runtime 的階梯上。沒寫 `model`、或 `model` 就是最低項的 agent 沒有可降的，照舊運作。（D-02、24.3.3）
- **runtime 互不影響：** agent 只在自己 runtime 的階梯上移動；與被審者在不同 runtime 的 reviewer 不受影響，tier 不會換 runtime。`effort` 不分級：每個 tier 都用 agent 自己的設定。（24.1、D-09）
- **對應：** 可用項目 `A` 共 `n` 項（由低到高，`A[n-1]` 為上限）：`low` = `A[0]`、`high` = `A[n-1]`、`mid` = `A[floor(n/2)]`，所以 `n` 為偶數時 `mid` 取偏高者。（D-03、24.4）

  | 可用項目數 | `low` | `mid` | `high` |
  |---|---|---|---|
  | 1 | 第 1 項 | 第 1 項 | 第 1 項（不適用分級） |
  | 2 | 第 1 項 | 第 2 項 | 第 2 項 |
  | 3 | 第 1 項 | 第 2 項 | 第 3 項 |

- **建議：** 沒設 `verify`、且專案的 `package.json` 有 `typecheck`（或 `type-check`）、`lint` 或 `test` script 時，`doctor` 會印出可直接貼上的 `verify:` 區塊。列出的指令與 preset 相同，不含空白或 `no test specified` 的 script。
- **預設關閉：** 沒有階梯、或 task 沒寫 `tier`，就用成員自己的 `model`，與先前完全相同。lead 自己的模型不分級。（24.1）

下列情況設定載入失敗（`doctor` 與 `run` 回報錯誤）：（24.3.4）

- 階梯項目不是該 runtime 的模型（`model_tiers.<rt>[<i>]: "<m>" is not a <rt> model ...`）；
- 同一條階梯重複列出同一模型；
- agent 的 `model` 不在它 runtime 的階梯上（`Agent "<a>": model "<m>" is not on model_tiers.<rt> ...`）。請把它加進階梯，或在 `project.yaml` 設 `model_tiers.<rt>: []`。

`doctor` 在 agent 沒寫 `model`（階梯對它不適用）、以及沒有任何成員能低於自己的 `model`（分級沒有效果）時發出警告。

`doctor --resolved` 會列出 `model_tiers.<runtime>` 與它的來源檔，以及 `agents.<name>.model_tiers`（該 agent 可用的項目）；沒設階梯時兩行都不出現。（24.9）


**Lead 指引：** 至少一個成員能低於自己的 `model` 時，harness 會在 lead 的系統提示加 `## Task tiers` 段落；沒有階梯時提示不變。續接的 Claude lead 可能保留舊系統提示，run 中途新增階梯時它可能看不到（未驗證）。（24.10）

## Tidy 的 model

所有 tidy 喚醒都不用 agent 自己的 `model`、tier 階梯與 fallback：`tidy`（含 web 按鈕）、proposals review、from-pr、`run --tidy`。它們改用 `tidy` 設定，每個欄位都可省略：

```yaml
# preferences.yaml（全域）或 projects/<name>/project.yaml；project.yaml 逐欄位優先
tidy:
  runtime: claude-code        # 預設：該 agent 自己的 runtime
  model: claude-sonnet-5-5    # 預設：該 runtime 的 CLI 預設 model
  effort: low                 # 預設：agent 的 effort；runtime 與 agent 不同時預設為不設
```

沒有 fallback：該 runtime 額度用完時喚醒會失敗（記憶整理會還原記憶）。舊版 binary 會拒絕含 `tidy` 的設定。

## 驗證（verify）

`verify` 讓 dispatcher 在接受 lead 的 `outcome: completed` `done` 之前，先執行你設定的指令。只能寫在 `project.yaml`。流程見[怎麼運作](how-it-works.zh-TW.md#驗證-completed-的-done)。（spec 27.4）

```yaml
# projects/<name>/project.yaml
verify:
  max_rejections: 2          # 選填，0–5，預設 2
  commands:
    - { name: typecheck, run: "npm run typecheck" }
    - { name: test,      run: "npm test", timeout_sec: 900 }
```

- **預設關閉：** 沒有 `verify`，或 `commands: []` 且沒有 `bind_task: true`，即為關閉；至少一條指令才啟用。沒設的專案什麼都不會執行，也不會有任何改變。
- **`bind_task`：** 預設關。打開後，任務 `## Verification` 裡點名的每一項檢查都必須已經是某條 `commands[].run`。算得上的寫法只有兩種：整條 bullet 就是一對反引號包住的指令，或 fenced code block 裡的非空行（開頭一行是三個反引號，或三個反引號加語言名，例如 bash）。句子裡夾著的反引號不算。對不上不退信，也不計入 `done` 的退回次數，也不改變結果：run 一開始記一筆 note。dispatcher 不執行任務文字裡的指令。`bind_task: true` 且 `commands` 是空的仍會留下這組設定（才能回報對不上），`doctor` 會報錯，且不印「即將在 sandbox 外跑 N 條指令」的警告。`commands` 不是空的時，那段警告仍在。
- **`cross_runtime`：** 多成員專案預設開啟。當有合格隊友可提供跨 Runtime 的 `verdict: pass` 時適用。設為 `false` 可關閉。[單一 Agent 專案](#單一-agent-專案)明確設為 `true` 時，repo 變更須經外部審查。

混合 runtime 的 solo run 若有 repo 變更，等待外部審查時會以 `partial` 結束。沒有 repo 變更的 solo 交付可以完成。可在任務檔 frontmatter 貼上加引號的完整 commit ID，用 `review_base` 和 `review_head` 固定審查範圍。有指定範圍的 solo 任務以唯讀執行。這個範圍會保留到 retry、fallback 和 resume，follow-up 可以指定新範圍。審查者的 verdict 回覆需帶相符的 `review_head`，才能通過固定範圍的關卡。Solo 審查在最後的 `done` 報告填寫 `verdict` 和 `review_head`。
- **`max_rejections`：** 整數 0–5，預設 2。驗證失敗時把 `done` 退回 lead 的次數；用完後以 `partial` 收下。`0` 表示直接以 `partial` 收下。次數可能提早結束：若 `done` 的失敗與上一次被退回的完全相同，且 lead 的 worktree 沒有變動，就不再退回、不消耗次數，直接以 `partial` 收下（見[怎麼運作](how-it-works.zh-TW.md#驗證-completed-的-done)）。（spec 28）
- **`commands[].name`：** 小寫字母、數字、`-`，清單內不可重複。用於 log 檔名與訊息。
- **`commands[].run`：** 單一字串，用 `sh -c` 執行（僅 macOS／Linux）。
- **`commands[].timeout_sec`：** 整數 0–7200，預設 0（無時間上限）。逾時會停止該指令的 process group（先 SIGTERM，再 SIGKILL），並算作失敗。
- `verify` 或指令下出現其他鍵，載入失敗並指出鍵名。只有你能寫 `project.yaml`；`preferences.yaml` 不接受 `verify`。
- `project.yaml` 在 run 啟動時讀取；run 進行中改 `verify` 不影響該 run。

**安全：開啟前請先讀這一段。** 這些指令在 **agent 的 sandbox 之外，以你的權限與未過濾的環境變數**執行（dispatcher 的環境原樣傳下去），而且執行的是 agent 寫的程式：`npm test` 會執行任何成員剛改過的測試與 build 腳本。你的帳號能做的事，這些程式都能做，包括改寫 `project.yaml`（含 `verify` 本身）與 `runs/`。後果：

- exit code 0 不保證測試真的跑了：agent 可能把 `package.json` 的 `test` 改成 `exit 0`。
- 這不是隔離。有 lead worktree 時，指令的工作目錄是該 worktree，但指令仍可寫到你能寫的任何地方。**沒有 worktree 時（非 git 資料夾，或沒有 commit 的 repo），指令直接在 `project.dir`（你實際的工作目錄）執行。**
- 指令產生、且 git 沒有忽略的檔案，會進到 lead 的 commit。
- `doctor` 會列出每條指令並警告。`doctor` 回報的 sandbox 等級與 `dispatcher.strict` 都不涵蓋這條路徑。
- 設了 `verify` 的專案，spec 14.2-9（「lead 本身不拿到不受限的 shell」）不再成立。
- 在 OS sandbox 內執行這些指令尚未實作。

**量測結果**，用 `test/verify.test.ts` 的假指令取得（沒有真實的 `claude`／`codex`，也沒有真實專案）：

- verify 指令對受保護檔案（測試用 `COMMON.md`）附加內容：內容被保留，guard 不偵測也不還原（`test/verify.test.ts:424`）。`project.yaml` 根本不在 guard 的清單內（spec 27.8）。
- 輸出超過 1 MiB：`runs/<run-id>/verify/` 的 log 只留最後 1 MiB，第一行是 `[agent-lyceum: output truncated; ...]`（`:114`）。
- CRLF 輸出在 log 中原樣保留（`\r\n`）；放進給 lead 的信的尾端（最多 4 KB）會把 `\r\n` 換成 `\n`（`:103`；`src/verify.ts:153`）。

未測：真實的 `claude`／`codex` lead、真實專案，以及同一專案兩個都啟用 verify 的 run 會不會互相干擾（spec 27.11）。

只有設了 `verify` 時，`doctor` 才會印出一則 `verify` 警告，列出每條指令、逾時與退回上限。`status`（文字）多一行最近一次驗證；`status --json` 不變。


## 節省 token

每次喚醒都會重讀 agent 的整個 context，所以喚醒次數是一次 run 的主要成本。使用者在 3 次 run 上的實測：輸出約 156k token、cache 讀取約 12.5M token，每次喚醒約重讀 300k token 的 context。其中一次 run 的 13 輪裡有 6 輪是 lead 重新派工或收信的喚醒；一行的修改跑了 code review、docs review、QA 與 QA review，QA 加其 review（輸出約 14.6k token）的花費是實作的兩倍。以上是單一使用者的量測，不是 benchmark。

### Lead 的 prompt 規則

lead 的 prompt 有只給 lead 的 `## Keeping wake-ups few` 段落。摘要如下，它要求 lead：

- 把彼此獨立的工作在同一次喚醒送出（例如實作與對應的文件），回覆都回來後只決定一次；
- 小修改跳過 QA 層（驗證角色與其 reviewer）：幾行程式、一個修改前失敗修改後通過的重現測試、加上 code review 核可。大型、跨模組或使用者可見的變更才送 QA；
- 只在三個時刻使用最強（最貴）的模型：計畫定稿前、同一個錯誤第二次出現時、`done` 之前。

這些是 prompt 規則，模型是否遵守並未量測。dispatcher 不會延後喚醒：單獨抵達的每封回覆仍會喚醒 lead。同時在等的回覆會一次交給 lead，以 64 KiB 內文預算（`MAIL_BATCH_LIMIT`）為限、最多 20 封（`LEAD_REPLY_CAP`），一點內文都放不進的那封留著未讀；其他 agent 仍最多 5 封同一 thread 的回覆（`LEAD_BATCH_LIMIT`），皆見 `src/prompt.ts`，所以節省來自信件變少，而不是 dispatcher 壓住喚醒。

### 各角色的模型選擇

模型寫在你自己的 `preferences.yaml` 或 `project.yaml`；repo 不會改你的設定。別名 `opus`、`sonnet`、`haiku` 都接受並推斷為 `claude-code` runtime（`src/schema.ts` 的 `inferRuntime`）。別名由 Claude CLI 解析成實際模型，結果取決於你的供應商與 CLI 版本（在 Anthropic API 上 `haiku` 是 Haiku 5.5，即 `claude-haiku-5-5`；見 [Model aliases](https://code.claude.com/docs/en/model-config#model-aliases)）；需要固定模型時請寫完整 model ID。

```yaml
# preferences.yaml（或 project.yaml 的 agents:）
agents:
  tech-lead:      { runtime: claude-code, model: opus }
  cli-architect:  { runtime: claude-code, model: opus }
  node-engineer:  { runtime: claude-code, model: sonnet }
  code-explorer:  { runtime: claude-code, model: haiku }   # 唯讀搜尋
```

較便宜的搜尋模型可能漏掉東西；當它的回答會影響決策時，保留該角色的 reviewer。

Codex：reviewer 放在另一個 runtime（`codex`），搜尋與實作用 Claude。這裡沒有查證過的便宜 Codex model id，所以 Codex 維持 CLI 預設，並照原樣使用現有的 [`fallback`](#備援模型) 備援鏈。

### 什麼時候不需要整個團隊

成本以喚醒次數計，而團隊 run 一開始就是多 agent（單一使用者的一次 65 次喚醒的 run 裡，lead 佔了 27 次）。單人模式已經存在。對任務問四個問題：

1. 是否需要另一個 runtime 上的 maker-checker review？
2. 工作是否能切成獨立、可平行的部分？
3. 是否需要不同的專長？
4. 單一 agent 的 context 是否會不夠用？

四題都是「否」時，用 `run --agent <name>` 把任務交給單一成員（見 [run](commands.zh-TW.md#run) 的 `--agent` 選項）；不在任何專案內時用 [call](commands.zh-TW.md#call)。

這是為本專案改寫的經驗法則，不是照抄「Graph Engineering」文章的規則（「任何一題答否就維持單一迴圈」）：問題不同，規則也不同（這裡是四題都答「否」才用單人）。它對成本與品質的影響沒有量測，所以不保證任何結果，也沒有節省比例。在本專案中第一題通常是「是」，因為跨 runtime review 是刻意的設計。

### 跨信件接回與喚醒上限

`agents.<name>.resume_across_mail`（預設 `true`，寫在 `preferences.yaml` 或 `project.yaml`，專案優先）讓下一封信接回該 agent 的 session，不另開新的。每次喚醒仍是新的 process。

- **適用對象：** lead（含 solo run 的 agent），以及派工可修改 repo 的成員，runtime 限 Claude Code 與 Codex。審查或其他 `read_only` 派工、reviewer 角色、隔離 run 與 Cursor 一律開新 session。
- **與 `resume` 分開：** `resume` 只決定同一封信的 retry／redo 能否載入 session。`resume: false` 不會關掉 `resume_across_mail`。
- **60% 交接：** 最後一次模型呼叫後，session 達模型 context window 的 60% 以上時，當輪照常做完，下一封信改開新 session。新 session 的 prompt 會帶任務與追加要求、使用者對提問的回答、進度清單、已處理與待處理信件、改過的檔案，以及該 agent 自己的回報；solo pipeline run 另附 checkpoint 的最後一筆進度。模型（含因 tier 而換模型）或工作目錄改變，或 runtime 無法接回時，也會交接。
- **直接開新 session：** 無法取得 context 用量或 window、memory 授權改變、看過的 persona 記憶已不再選用，或先前顯示的知識已從檔案移除時。原因記在 `log.jsonl`（`session_fresh`、`session_handoff`）。必要交接文件缺失、無法讀取或使用符號連結時，該次派工會在呼叫模型前停止。修復文件後可續作原 Run。事件記為 `handoff_failed`。
- **喚醒上限：** 設了 `resume_across_mail: false` 的 agent，以及無法接回 session 的成員（Cursor、隔離 run）的實作派工，每個 agent 在一個 run 內最多處理 2 次派工（人工追加要求後重新起算）。同一派工的重試、備援、redo 與續跑只算一次。遇到第三次時，run 以 `wake_limit` 停止，結果為 `blocked`，信件保持未讀。要放行，用 `resume <run> --allow-wakes <agent>=<n> --reason "<原因>"`，例外會記在 run 裡。其餘沒有這個上限，由 `max_rounds` 控制：接回 session 的工作、審查與其他唯讀派工，以及任何 runtime 的 lead。

接回不一定比較省：每次模型呼叫都要重讀整段 session。若各封信彼此無關，設 `resume_across_mail: false` 可能更便宜，但會套用喚醒上限。

### max_rounds 能限制什麼

`dispatcher.max_rounds` 限制的是喚醒嘗試次數，重試與備援嘗試都算在內：每次 invoke 嘗試 `state.rounds` 加一（`src/run-session.ts` 的 `const round = ++state.rounds;`），在每次嘗試前與每個批次前檢查。可以用它來限制一次 run 做多少工作。

它不是 token 或金額預算，也不保證花費上限：每次喚醒的成本隨模型、重試、輸出長度與 cache 命中而不同。上面約 300k token 的數字是單一使用者的量測，不是 benchmark。

- 到達上限時 run 以 `partial` 結束（「Stopped at the round limit before the lead sent done.」，`src/run-outcome.ts`），[`resume`](commands.zh-TW.md#resume) 會拒絕接續，直到你用 `--max-rounds` 給這個 run 更高的總輪數（`src/cli.ts`）。重開之後，上限從重開時起算；見同一頁的 `resume`。
- 長任務可請 Skill 使用原 Run ID 接續，並說明調整上限的原因。
- 預設是 `0`，代表不限（`src/schema.ts`；驗證為不小於 0 的整數）。

### 未做

- `claude --advisor`：本機 claude 2.1.310 的 `claude --help` 沒有這個旗標。
- 「JEV」：repo 與 CLI 裡都找不到，無法查證。

## Worktree 安裝授權

可寫的 Solo Run 可以單獨要求安裝授權，保存在專案 Data 目錄的 `dependency-install.json`。授權綁定已登錄的工作區、套件管理器（npm 或 pnpm）、完整版本、registry（`https://registry.npmjs.org/`）及相對目錄（例如 `.`、`web`）。核准前用 `status --dependencies` 查看完整要求。驗證核准和 Runtime 存取同意都不授予安裝權。更換管理器、版本或擴大目錄範圍需重新核准。

各目錄須有獨立的 npm v2/v3 或 pnpm v9 鎖檔。`node_modules` 必須由 Git 忽略、未追蹤且不是連結。目前不支援自訂 registry 設定、共用鎖檔的 workspace、非 registry 來源、Yarn 或 Bun。安裝時在私有暫存目錄複製輸入並停用生命週期腳本，只將模組和明確核准的鎖檔更新放進 Run worktree。Run 的 `install.jsonl` 記錄固定參數陣列、結束碼和耗時（毫秒）。中斷後續跑會重試。

授權包含明訂的 `packageManager`，須保留完整 Corepack 雜湊。含雜湊的安裝要求主機已快取相符版本，Corepack 下載功能保持關閉。政策、pin、registry 或目錄範圍變動會使待執行計畫失效。共用鎖檔的子目錄可單獨確認變更，自動安裝仍要求實際安裝根目錄有受支援的獨立鎖檔。

Run 在 `dependency-progress.json` 保存提案與各目錄進度。`pending`、`installing` 仍需完成安裝。舊的 `manual`、`checking` 會重新核對授權、輸入、鎖檔、連結和已保存的套件身分，再執行預檢。舊診斷不能證明成功，也不會觸發覆蓋人工修復的重裝。

1. **已安裝** 表示管理器成功、清單與鎖檔相符，且受管工作樹通過必要的依賴預檢。只有 #543 或已核准預檢明列的工具與入口才是必要條件。系統不遍歷整個依賴圖，也不依套件名稱、入口宣告或原生檔案格式推定需要執行腳本。
2. **已驗證** 僅涵蓋實際通過的核准指令、版本和輸入。沒有執行驗證或未觸及的功能維持 **unknown**。安裝時不載入套件或執行額外探測。
3. 已核准的驗證失敗後，系統會依現場入口、實體路徑、套件版本與鎖檔，核對套件內缺失的工具或模組。系統會比對 pnpm peer 目錄與鎖檔中的完整 snapshot，並依 Node 條件順序解析根入口 `exports`。無法歸屬的錯誤或缺乏佐證的動態路徑（例如解構後的 `join(...)` 或 `__dirname + "/bin/tool"`）沿用一般驗證流程。系統不會依輸出新增指令。

確認缺件時，請在同一份鎖定安裝中依提示的相對路徑補件，繼續原 Run。待交付報告會保留。仍缺件時重試不消耗退回次數。補件後會從頭重跑已核准的驗證。若仍發生一般錯誤，照常計入退回次數。輸入改變須重新評估，單純確認 `recheck` 不授予安裝或驗證權限。
