# 一次執行如何運作

在 Host（Codex 或 Claude Code）的專案對話中向 [Lyceum Skill](lyceum-skill.zh-TW.md) 提出任務，例如「請用 Lyceum 修正登入問題」。首次使用時，Host 會偵測已登入的 runtime、檢查存取權限、驗證方式與 Team 授權，建立內建角色後接續原要求。若需要 Team 且尚未取得授權，會先等你同意。

v1 的 Config 為選配（`~/.config/agent-lyceum/` 或 `AGENT_LYCEUM_CONFIG_HOME`）。Run 紀錄存放在獨立的 Data（`~/.local/share/agent-lyceum` 或 `AGENT_LYCEUM_DATA_HOME`）。兩個根目錄不可相同或互相包含。歷史、搜尋與接續只涵蓋 v1 建立的紀錄。

**Solo 第一次喚醒前**，dispatcher 會檢查實際執行 `verify.commands` 的目錄。整個 run 唯讀或沒有驗證指令時會略過。掃描器讀取 package 資訊，從 package 目錄逐層往上，在 `node_modules/.bin` 尋找 `tsc` 等執行檔。對於 `dependencies` 和 `devDependencies` 宣告的每個直接依賴，掃描器會在本地和上層的 `node_modules` 尋找套件的 `package.json`。即使本地只安裝部分依賴，上層或共用安裝也能補足。列在 `optionalDependencies` 的同名依賴會略過。掃描器會比對 `pnpm-lock.yaml` 和 `node_modules/.pnpm/lock.yaml`，掃描範圍不受 context 摘要最多顯示六個 package 的限制。找不到 `tsc` 或 `eslint` 時，只有套件或上層宣告對應的必要依賴（`typescript` 或 `eslint`），或已安裝該依賴，才會因缺少執行檔而阻擋。其他同名必要依賴須在 `bin` 欄位宣告該指令。其他指令可能來自 `PATH`，只會警告。若套件或上層目錄有 `.pnp.cjs`，掃描器會將 Yarn Plug'n'Play 的解析結果列為無法確認，不會載入該檔案。複雜的 shell 語法、掃描截斷或無法確認鎖檔時只會警告。檢查不會執行專案程式碼、寫檔或連網。

掃描器依指令順序判斷。分兩步先執行 `npm ci` 再執行 `npm test`，與 `npm ci && npm test` 相同。安裝或建立連結（例如 `ln -sfn ../shared node_modules`）後，受影響目錄及其子目錄的依賴、執行檔與鎖檔狀態都無法預知。安裝前的清理、shell 設定或版本查詢都不足以證明需要本地依賴。掃描器可辨識帶簡單環境變數的 `CI=1 npm ci`、單獨的 `yarn` 和 `yarn --frozen-lockfile`。若先使用已知的本地工具，仍會檢查缺件，因此 `npm test && npm ci` 可能受阻。`npm --prefix web ci` 不會準備根目錄的依賴。單獨執行 `cargo test` 不需要 Node 依賴。掃描器有證據顯示上層提供共用依賴時，才會建議到上層安裝。

對已知的套件腳本，掃描器依序檢查前置腳本、主腳本、後置腳本與下一個指令。只輸出文字的腳本不會用到本機依賴。`echo npm ci` 和 `cat npm ci` 都不會安裝依賴。對於 `eslint "src/**/*.ts"`，即使完整腳本太複雜，無法確認執行檔，仍可從指令名稱判斷會用到已宣告的依賴。參數中的命令替換則可能先準備依賴。對於 `biome lint`，宣告 `@biomejs/biome` 可作為使用依賴的證據。要判定缺少執行檔，還需已安裝套件的 `bin` 欄位佐證。

條件式安裝可能改變下一步看到的依賴狀態。掃描器會辨認命令出現的位置，包含透過 `env` 或 `corepack` 執行的命令，也會在有限範圍內追蹤套件腳本間的呼叫。`if [ ! -d node_modules ]; then npm --silent ci; fi` 可能準備依賴。`echo npm ci` 或當作資料傳入的引號內文字不會安裝依賴。若是 `bash -c 'npm ci'`，shell 可能執行引號內的命令，因此掃描器會考慮這次安裝。目錄選項可放在安裝動詞前後，也可寫成 `--prefix=web`，影響範圍限於指定目錄及其子目錄。

掃描器會先看 npm、Yarn、pnpm 或 Bun 的 `pretest`、`precheck` 是否可能在主腳本前安裝依賴。它不執行腳本，也不假定特定版本會執行前置腳本。透過其他命令啟動安裝（如 `timeout 60 npm ci`、`npx -y pnpm@9 install`）、更新依賴（如 `npm update`）或重新導向 `yarn > install.log` 的輸出，都可能改變後續檢查的結果。若連結目的地是目錄或省略，連結可沿用來源名稱。`ln -s -t web ../shared/node_modules` 可能準備 `web` 的依賴，根目錄仍會接受檢查。

無法判斷某步驟是否會改變依賴時，掃描器會將受影響目錄及其子目錄的後續檢查列為 `unknown`。例如 `pretest` 呼叫 `./setup.sh`、套件管理器使用無法辨識的子命令，或執行 `npm exec -- pnpm install`。複製或移動 `node_modules` 也可能為目的地準備依賴。`make deps && npm test` 的測試可能用到新依賴。若順序是 `npm test && make deps`，後面的步驟就來不及補足測試所需的依賴。

確認缺件或鎖檔不符時，run 在喚醒前就會受阻，並保留 worktree 與未讀任務。請在 `status` 列出的目錄補齊依賴，再[續跑同一個 run](commands.zh-TW.md#resume) 重新檢查。

1. 任務（文字，或任務檔的唯讀副本 `runs/<id>/task.md`）會成為寄給 lead 的第一封信。≤ 16 KB 的任務直接內嵌，更大的改以引用方式傳遞。超過 1 MB 的檔案會被拒絕。
2. dispatcher 用 `claude -p` 或 `codex exec`（headless）喚醒有未讀信件的 agent。每次喚醒都是新的 process。lead 與做實作的成員預設會接回自己先前信件的 session（`resume_across_mail`），直到用量達 context window 的 60%；審查一律開新 session。`resume: true` 是另一個開關，讓同一封信的 retry 或 redo 載回 session。見[跨信件接回與喚醒上限](configuration.zh-TW.md#跨信件接回與喚醒上限)。
3. 每次喚醒的 prompt 都包含：該 agent 的 `AGENT.md`、團隊協定、`COMMON.md`（由 lead 維護，並應保持簡短，≤ 8 KB；其他 agent 唯讀）、專案紀錄（見下）、除 lead 以外的每個 agent 還會拿到使用者的原始任務（該 run 的 `task.md`，最多 4 KiB，放在 `<user_task>` 區塊；信件已帶同樣標籤時不重複）、每個記憶資料夾的 `MEMORY.md` 索引、**最舊**一封未讀信件（內文在下述預算內；每次喚醒只處理一封；lead 例外，會一次拿到所有已在等待、內文還放得進 64 KiB 預算的 `reply`/`failure`（最多 20 封），下一封若一點內文都放不進就留著未讀；其他 agent 則會一次拿到同一討論串連續最多 5 封 `reply`/`failure`，並一併決策），以及排隊中信件的標題；排隊的信維持未讀，等各自的喚醒再處理。放進 prompt 的信件內文每封最多 16 KiB，同一次喚醒的信合計最多 64 KiB（header 與截斷標記不計入）；內文超過時會在 UTF-8 字元邊界截斷，並附上原檔路徑。信件檔本身不變。
   **專案紀錄：**lead 把每個決策或教訓各寫成一個檔：`shared/common/records/decisions/<id>.md` 或 `records/lessons/<id>.md`（`id` ＝不含 `.md` 的檔名：小寫字母、數字、`-`）。Frontmatter：`status: active|superseded`（必填）、`date: YYYY-MM-DD`（必填）、`title`（必填）、`run` 與 `supersedes`（選填；`supersedes` 列出同類別的 id）；lesson 的內文是教訓與原因；決策的內文使用 `## Context`、`## Decision`、`## Alternatives`、`## Consequences` 四節。只有 lead 能寫紀錄（可改 `status`）；其他 agent 的改動會被還原並記為違規；但若同專案另一個 run 仍存活，該改動無法歸屬，會保留並只記入日誌（見[寫入範圍](write-scope.zh-TW.md)）。成員可寫 `agents/<name>/`，包含在那裡建立 `AGENT.md`；這個檔在下一次執行會成為這個專案的人設，全域人設仍受保護。每個決策或教訓各是一個檔，所以同時執行的 run 若新增 id 不同的條目，不會改到同一個檔；兩個 run 改同一個條目仍可能衝突。prompt 只顯示有效的 active 條目（`status: active` 且未被其他條目的 `supersedes` 指名），依日期、再依 id 由新到舊，只放完整條目，每類約 12 KB；放不下的條目每個一行，附路徑，需要時再讀。沒有條目就不顯示。某類別有效 active 條目超過 12 KB 時，lead 的 `done` 會被拒絕；把條目標為 `superseded` 或合併即可。`records/.archive/` 放 `tidy` 的輸出，不會顯示。單獨執行的 agent 不能寫 records：它們寫**提案**（`proposals/lessons|decisions/`，與 `shared/` 同層），由 lead 決議（見 [proposals](commands.zh-TW.md#proposals)）。lesson 還可以寫 `seen`（正整數）與 `guard: verify-configured`。有效的 lesson 若 `seen` 達到 2 且沒有 guard，或兩則有效 lesson 的標題在忽略空白與大小寫後相同，`doctor` 會警告；guard 已設但 `verify.commands` 是空的則報錯。不要把 shell 指令寫進 lesson。既有的 `AGENT.md` 會保留。角色分工如下：lead 每封 task 都要設 `playbook`，驗收要是指令、檔名或測試名稱；成員在 investigate 或 `read_only: true` 時不要改 repo；QA 把 `verdict` 寫在 frontmatter。`seen`／`guard` 那句屬於 lead 的 done 提示，只會寫進新建的 lead `AGENT.md`。
4. agent 寄信的方式，是在**自己的** `outbox/` 寫一個含 frontmatter（`to`、`type`、`subject`）的 Markdown 檔。dispatcher 會檢查 `can_message`、蓋上真正的寄件者，並移到收件者的 `inbox/`。處理完的信件移至 `inbox/<agent>/read/`。信箱屬於單一 run（`runs/<run-id>/mail/`），信件不會跨 run。舊版本啟動的 run 繼續使用共用的 `shared/{inbox,outbox}/` 信箱（信件不會被搬移），接續這類 run 時會沿用舊版配置。
   每封 `task` 和 `reply` 的內文應包含固定的 `##` 標題（會注入每個 agent 的 prompt）：`task` → `Goal`、`Acceptance criteria`、`Scope`、`Upstream`；`reply` → `Changes`、`Verification`、`Open items`、`Risks`（沒內容就寫 `None`；`done` 免檢）。缺標題的 `task` 或 `reply` 會退回給寄件人，並以 `failure` 信列出缺少的標題；同一 run 內同一寄件人、type 與主旨最多退回兩次，之後仍會送達，但開頭會加上警告說明，run log 也會記一筆 `format-warning`。舊版配置的 run 一律直接送達並附警告。
   使用獨立信箱的團隊 run 可在後續任務的 `## Upstream` 填入先前的信件 ID。收件人會看到同一 run 內雙方往來的信件摘錄，最多三封，每封最多 4 KiB，重複引用只顯示一次。摘錄中的引用不會再展開。其他隊友提供的必要資訊請寫入派工信。團隊 prompt 會要求 lead 追蹤審查與測試預算、核對各輪互相矛盾的證據，並請成員在任務記憶索引記下環境設定、交付前檢查 UI 邊界情境。這些指示不會改動 dispatcher 的驗收條件。
5. 結束條件：lead 寄出 `type: done`、所有信箱都空了，或（有設上限時）喚醒次數達到 `max_rounds`；預設 `0` 代表不限輪數。`done` 的 frontmatter 必須有 `outcome: completed|partial|blocked|failed`，內文要有 `## Result`、`## Files`、`## Verification`、`## Decisions`（每個選擇一個 `###` 區塊，含 `**Context:**`、`**Decision:**`、`**Alternatives:**`、`**Consequences:**`；自由文字或 `None` 仍接受）、`## Not done`（`## Decisions` 和 `## Files`、`## Verification` 一樣，只有 `completed` 才必填）；`completed` 還要求 `## Steps` 全部勾選。`completed` 的 `## Spot-check`、`## Quiz` 只是建議：缺少時照收，並在 `result.md` 最上方加一行格式警告。不符合的 `done` 會退回給 lead（最多兩次，之後以 `partial` 收下）。除非你設定 `verify`，否則 agent-lyceum 不會檢查 lead 回報的內容是否屬實；見[驗證 completed 的 done](#驗證-completed-的-done)。喚醒失敗最多重試 `retry` 次（預設 2，即最多呼叫 3 次）；仍然失敗就停止整個 run（成員失敗為 `agent_failed`，lead 失敗為 `lead_failed`），不會少了它繼續跑：它正在處理的那封信維持未讀，結束訊息會告訴你怎麼查原因與怎麼繼續（修正原因後，在 Host 告訴 Lyceum Skill「請接續 Run `<run-id>`，先完成原任務」，或選擇放棄並清除該 run）。新的一封信即使 `resume: true` 也從新 session 開始：上一封信的 session 會清掉，prompt 只有這封信。同一次喚醒裡的 retry 只載回這次嘗試之前存下的 session（若有），prompt 會重送這封信並附上 Retry 提示，以及失敗嘗試留在 outbox、尚未投遞的草稿。同一封未完成信件的 redo（之後的喚醒，含 `resume`）只在 session 是為這封信存下時才載回，prompt 會重送這封信並附上 Redo 提示，以及失敗嘗試留在 outbox、尚未投遞的草稿：只給同一個 agent、標為未驗證、最多 4 KB、不會被投遞。redo 的 prompt 也會要求 agent 先讀自己的 task memory。Claude 的 `--resume` 會搭配 `--fork-session`，只有這次嘗試成功才把 fork 的 id 存下來。這些都是 prompt 要求，模型是否照做尚未用真實 runtime 驗證。同一個寄件人寄給同一個收件人、type、reply_to 與內文（忽略空白差異）都相同的信不會再被投遞，並通知寄件人，避免兩個 agent 對著同一封信繞圈。

有待處理信件的成員會平行喚醒，一輪最多 `dispatcher.max_awake` 人（整數 1–16，預設 8；還沒被喚醒的人留到下一輪），且絕不與 lead 同時執行。lead 借用專案資料夾時也是這個上限。沒有 worktree 的 run 仍一次只醒一個人。它們在哪裡工作取決於資料夾；見[同時執行多個 task](#同時執行多個-task)。worktree 只隔離檔案，無法隔離對外部服務、資料庫或網路的副作用。

lead 在每封 task 上設 `playbook: investigate|fix|feature|refactor`。`investigate` 是唯讀，寫了 `read_only: true` 的 task 也是（請人檢查別人的成果，包含請 QA，都是唯讀）。`feature` 還要有 `## Shape`。只有 lead 的 `task` 會採用這兩個欄位；其他人的 `playbook` 或 `read_only` 會去掉欄位後送達，並依原因各記一次。值不是這四種，或 `read_only` 不是布林，整封信退回。`## Acceptance criteria` 的每一項要是反引號裡的指令、檔名或測試名稱。整行只有 `None`、`` `None` ``、`as stated` 或 `同上` 會被退回。缺 `## Shape` 或驗收寫得無法檢查，會一直退回，不會送達。反引號裡只有一個單字也不算檢查。唯讀喚醒只能寫自己的記憶、outbox 與自己的 agent 目錄。repo 可讀。git 目錄與 `sandbox.write` 不可寫。自己的 worktree 裡，唯讀喚醒只把這次改過的路徑放回去。原本就髒的路徑不動。這不是 `reset --hard`，也不會清掉整棵樹。喚醒前已經在、且上一筆 claim 不是唯讀時，那些改動會先提交再留下。當機後重跑，worktree 也把唯讀 claim 的路徑放回去。沒有 worktree 的喚醒，包含借用專案資料夾的 run，不改該資料夾：run 記下 HEAD 有沒有移動、以及新出現的路徑，並維持原樣，因為它分不出你的修改和 agent 的修改。Cursor 在每次喚醒的設定裡拒絕 repo 的 `Write`。Claude Code 與 Codex 靠 OS sandbox。sandbox 沒開時，run log 記 `read-only-unenforced`。有 worktree 時，改過的路徑仍會放回去。

每個 agent 的 runtime 都相同時，`completed` 不要求別人的 `verdict: pass`。只要有人用另一個 runtime，這封 done 會被退回，直到本段有一位不是實作者、也不是 lead 的該 runtime 隊友回了 `verdict: pass`。lead 自己的 pass 不算。處理過 task 本身不是實作者，就算沒寫 `read_only: true` 也一樣。實作者是這一段裡檔案被整合時記下的 `implementers`：reopen 之前寫過程式的人，不會繼續擋住這一段。沒有其他人能給這則 pass 時，done 會被收下。`verify.cross_runtime: false` 關掉這個閘門。小修改在另一個 runtime 的隊友沒有寫過程式時，仍需要這則 pass。`doctor` 會在除了 lead 以外的隊友都用同一個另一個 runtime 時註明這一點。

## 同時執行多個 task

並行不需要任何設定，同一專案可同時有任意多個 run，只要其中最多一個借用專案資料夾，其餘都有自己的 worktree。新的 run（包括 Solo）怎麼做取決於資料夾：

- **有 commit 的 git repo（預設 `files` ref 儲存），預設情況：** run 從 remote 的預設分支（`origin/HEAD`，沒有則 `origin/main`，再沒有則 `origin/master`；會先 fetch `origin`，fetch 失敗不算錯誤，改用 repo 裡已有的 remote ref）開出 `agent-lyceum/<run-id>/<lead>`，你留在專案資料夾。lead 就在該資料夾的這個 branch 上工作，每個成員在從它分出的 worktree 工作，成員完成的成果會整合回該資料夾。run 在狀態中把這個 branch 記為 `task_branch`。
- **有 commit 的 git repo，lead 改用 worktree：** 資料夾有未提交的修改、`HEAD` 不是那顆 remote commit、`HEAD` 已經在某個 `agent-lyceum/*` branch 上，或已有另一個 checkout run 佔著該資料夾時，lead 改在 `~/.local/share/agent-lyceum/worktrees/<project-id>/<run-id>/<lead>` 工作、branch 仍為 `agent-lyceum/<run-id>/<lead>`，每個成員的 worktree 從 lead 的內容分出。基準仍是那顆 remote commit。沒有 remote 基準（沒有 `origin`，或 `origin/HEAD`、`origin/main`、`origin/master` 都不存在）時，worktree 從你本地的 `HEAD` 開。允許你有未提交的修改，但這些修改**不會**在其中（啟動訊息會寫出有幾個檔案）。你的工作目錄、index 與 HEAD 一律不會被動到，結果也**不會**寫進你的工作目錄：請用 `git merge <branch>` 或 `open_pr` 取得。
- **非 git 資料夾、沒有 commit 的 repo，或使用 reftable 的 repo：** run 直接在該資料夾工作、一次只跑一個 agent，並以一行 info 說明原因，而不是報錯。同時只能有一個這樣的 run；再開第二個會被拒絕，並列出擋住的 run。有自己 worktree 的 run 可與它並存。
- **衝突：** 同一個 run 的兩個 agent 改了同一個檔案時，後到者的變更會被拒絕、它的 branch 保留，並通知 lead。不同檔案之間彼此不相容的修改不會被偵測到。

- **結束：** run 結束時（done、cancelled、failed、idle 或達到輪數上限），成果會提交在 lead 的 branch 上，並寫成 `runs/<run-id>/lead.patch`，run 會印出 `git merge <branch>`。團隊 lead 的 worktree 上，隊友的修改會在 lead 每次醒來前提交，這次喚醒結束時的重設才不會把它們刪掉；結尾那筆提交帶著這次 run 的訊息。停下來向你提問（`waiting`）的 run 還沒結束：不會印 merge 提示，`resume` 會在同一個地方繼續。已經在該 branch 上的隊友修改會留著。
- **在專案資料夾執行的 run 結束後：** `HEAD` 停在任務分支，不會替你切回去。`resume` 要求你仍在 `task_branch` 上：否則會拒絕並說明要切到哪個 branch，也不會替你切換，更不會把 run 改成 worktree run。
- **鎖：** 每個專案有各自的 run 鎖。兩個專案共用同一個 repo 時沒有跨專案鎖，所以彼此看不到對方的 run 佔著資料夾。
- **啟動時決定：** run 會在狀態中記錄 lead 是否在 worktree 工作（`lead_workspace`），或是在專案資料夾的某個 branch 上工作（`task_branch`）。`resume` 沿用 run 啟動時的方式。舊版啟動、沒有這個欄位的 run：若是平行 run，接續時 lead 在資料夾、成員在 worktree、全部平行；否則直接在該資料夾工作。
- **`tidy`：** `tidy` 與 `tidy --undo` 需要獨占專案：有任何 run 在執行時會拒絕，執行期間也不能啟動任何 run。
- **`clear`：** lead 的 branch 尚未合併時，`clear <run-id>` 會拒絕（用 `--keep-worktrees` 可保留它）。在專案資料夾執行的 run：`HEAD` 正停在任務分支時 `clear` 會拒絕，任務分支的尖端還沒進目前的 `HEAD` 時不刪該 branch。當機 run 留下的鎖用 `clear --lock [run-id] [-p name] --force` 移除；有多把鎖時要指定是哪個 run。

已知限制：

- worktree 的一輪（包含 lead 借用專案資料夾的那種）最多喚醒 `dispatcher.max_awake` 個成員（預設 8）。沒有 worktree 的 run 仍一次只醒一個人。
- 團隊 run 的 lead 不改 repo，包含 `CLAUDE.md` 與 `AGENTS.md`。它寫信、紀錄、`COMMON.md`、交接筆記，以及 repo 以外的 `AGENT.md`。它在自己的 worktree 裡做的修改，會在這次喚醒結束時清掉。一行小修正可在 Host 告訴 Lyceum Skill「請用 Solo 讓前端 agent 修正這行程式」。Solo 與內部的 `call` 仍會改 repo。借用專案資料夾的唯讀喚醒不改該資料夾，只記下變動。
- `COMMON.md` 與各 `AGENT.md` 由專案的所有 run 共用。每個 run 的防護只判斷它自己的 agent 工作期間發生的修改，所以某個 run 的修改會被保留。若該批喚醒期間同專案另一個 run 仍存活，且該批沒有任何 agent 可編輯該檔案，guard 不會還原這項變更（無法歸屬），改記 `protected-change-unattributed`；見[寫入範圍](write-scope.zh-TW.md)。
- 兩個 run 修改同一個檔案時，要由你在合併時自行整合；agent-lyceum 從不自動合併。

## 同一成員的平行實例

lead 可以讓一位成員同時處理幾個互不相依的 task：該成員會有額外的**實例**，各自在自己的 worktree 工作。由 lead 決定；dispatcher 不判斷 task 之間是否相依。（規格 23.1、23.3）

- **限制：** 只在 worktree 模式（有 commit 的 git repo；否則成員一次只做一件事，旗標會被忽略並留下一條備註）。只有成員能有實例，lead 不行，Solo run 也不行。每位成員最多 `dispatcher.max_instances` 個實例（1–8，預設 4；見[設定](configuration.zh-TW.md#平行實例)）。（23.4）
- **命名：** 實例 1 就是成員本名（`frontend`），其餘為 `frontend--2`、`frontend--3`……各自有信箱、worktree、branch（`agent-lyceum/<run>/frontend--2`）與 task memory。lead 看到的寄件人是 `frontend--2 (frontend, instance 2)`。實例不能寄信給同角色的另一個實例。（23.5、23.7.1、23.12）
- **標記平行：** lead 在**新的** `task`（沒有 `reply_to`、沒有 `thread`）的 frontmatter 寫 `parallel: true`，對每位收件人分別判斷。非 lead 寄的（成員的信不論值是什麼，包括非布林值，都忽略此欄位）、回信或非 task 信、或收件成員上限只有 1 時，旗標會被忽略：信當一般信投遞並留下備註。`parallel: false` 等於沒寫。lead 的信若值不是 YAML 布林，信會像格式錯誤的信一樣被退回。旗標記在 dispatcher 的 journal，不在投遞出去的信裡。（23.3）
- **保留佇列與指派：** 成員在 run 裡第一次被平行使用之後，寄給它（成員本名或它的實例）的信都先放在 `inbox/<member>/pending/`，由 dispatcher 在每批喚醒前指派。規則順序：修訂回到原本的負責實例；直接寫明某實例的新 task 送到該實例；平行 task 送給編號最小的空閒實例，若上限與冷卻允許就開新實例；其他新 task 送給實例 1。每次決定都先寫進 journal 才搬信，所以當機後重播會回到同一個實例。平行 task 遇到所有實例都忙時留在佇列（`status --json` 顯示 `held: true`）；同一目的地的 task 維持先後順序。（23.6、23.7.2）
- **親和性：** 帶 `reply_to` 或 `thread` 且指向先前工作的信，會回到做那份工作的實例，即使它忙碌、被擋住或超過調低後的上限。成員第一次被平行使用之前做的工作屬於實例 1。（23.7.2）
- **被擋住的實例：** 實例的工作被擋住時（整合失敗，見[衝突](#同時執行多個-task)），在那份工作進入 repo 之前它不接受任何新 thread，直接寫它名字的也不行。新 thread 留在佇列，只有回信能到它那裡。要重做或調整，請回覆關於它的 failure 信（或該實例最後一封信）。（23.9）
- **卡住通知：** 沒有任何東西在跑、卻還有 task 在等時，lead 會收到一封 `failure` 信，逐項列出等待中的 task、目的地與原因。若只剩 rate-limit 冷卻在等，run 會暫停到最早的冷卻結束再開實例。同一組等待中的 task 只通知一次。（23.9）
- **冷卻：** 成員的主要模型因 `rate_limit`／`quota` 冷卻中時不開新實例（見[喚醒失敗時](#喚醒失敗時)）；可能只啟動較少實例，有實例空出來時等待中的 task 才會跑。（23.7.2、23.9）
- **調低上限或 resume：** 已開的實例繼續處理自己的信箱與修訂；超過調低後上限的實例不接新 thread。實例已無法綁定時 `resume` 會拒絕（角色已不在 `project.yaml` 或變成 lead、實例名稱現在是設定中的 agent，或[寫入範圍](write-scope.zh-TW.md#平行實例的共用記憶)的共用記憶檢查不通過）。（23.10）
- **當機安全：** 啟用、開實例與指派都在生效前先寫下，當機或 `resume` 後重播得到相同結果。投遞 journal 最後一行被寫斷時，下一次寫入會補上換行；這對所有 run 都適用，只在 journal 本來就已損壞時才改變行為。（23.8、23.8.1）
- **衝突不會自動合併：** 各實例在各自的 worktree 改檔；兩個實例改同一個檔案，處理方式與兩個 agent 相同（後到者的變更被拒絕並通知 lead）。所以要告訴 lead 讓平行 task 的檔案互不重疊，見[設定](configuration.zh-TW.md#lead-agentmd-平行-task-指引)的指引。（23.12）

從不使用 `parallel: true` 的 run，檔案與狀態和以前相同，唯一差別是功能可用時 lead 的系統提示會多一段 `## Parallel tasks`。（23.12、23.16）

## Dispatcher 異常退出後接續

在 POSIX 系統上，v1 Run 接續前會先檢查 Data 裡的執行紀錄，再重用工作樹、重建分支、移動信件或更新狀態。啟動前先登記 allocation，啟動後在 owner 收據記下程序群組及主程序啟動時間。Linux 使用開機識別碼與時鐘刻度，macOS 使用 `ps` 的 UTC 時間，精度為秒。正常完成、逾時或取消後，Dispatcher 確認群組消失才寫入停止紀錄。停止紀錄驗證通過後，接續流程才會進入其他檢查。

沒有停止紀錄時，若主程序身分相符且存活，或主程序已退出但群組仍在，請等畫面所列 PID 的**整個群組**結束，再重試接續。接續檢查不會終止程序。身分紀錄完整且確認主程序和群組都消失後，才能繼續其他檢查。收據缺漏、格式過舊、損壞、遭換成連結、PID 重用且啟動時間不同或無法查驗身分時，系統會保留工作區並停止接續。請保留紀錄以便調查。程序結束不會自動恢復執行或解除暫停。

子程序若透過 `setsid` 等方式脫離原程序群組，Dispatcher 異常退出後可能無法偵測它。群組消失無法證明這類子程序已停止寫入。系統不會新增常駐監控程序。

## 接續已完成的 run

每個 run 都有**名稱**：由 task 第一個非空白行產生（小寫字母、數字與 `-`，最多 30 字元；沒有可用字元時用 `task`；重複時加 `-2`、`-3`），或在啟動時指定（字元與長度限制相同；撞名規則見 [run](commands.zh-TW.md#run)）。`resume`、`clear` 與 `status --task-id` 接受完整 run id、名稱，或兩者之一的唯一前綴；前綴有歧義時會列出候選並以 `1` 結束，空字串會被拒絕。`status` 會在 id 旁顯示名稱。

要重開已完成（`done`）的 run，請在 Host 向 Lyceum Skill 提出追加要求，例如「請用 Lyceum 接續 Run `<run-id>`，補上登入失敗的測試」。也可以指定載有追加要求的檔案。lead 會把這段文字當成新的 `task` 收到，run 沿用同一個 run 目錄、任務記憶、session 與 lead 的 worktree 繼續。

- **哪些 run：** 只有已完成的 run 能重開。仍在執行的 run 會拒絕；尚未完成的 run 若帶文字也會拒絕（先不帶文字 resume 它）。不帶文字時行為不變：已完成的 run 只印出結果。沒指定 run 時，候選是已完成的 run，由新到舊：剛好一個就用它，沒有就報錯，有多個就列出（在終端機可用編號或名稱選；非互動環境則報錯並列出候選）。只有一個參數時，只有在它不可能是 run 參照（含空白，或含 run 名稱不能用的字元）才會被當成追加要求；內部解析器需要明確的 run 參照或任務檔才能辨識單詞形式的追加要求。
- **保留什麼：** 追加要求存成 `runs/<run-id>/followups/<n>.md`。每份 `done` 報告保留為 `done-<n>.md`，`result.md` 永遠是最新一份。`state.json` 新增 `name`、`reopened`、`round_floor`、`step_base`（都是選填，舊的 run 照樣能讀）。進度（`## Steps`）會接續：重開時的清單保留，lead 為追加要求列的步驟接在後面（再次列出的舊步驟只更新勾選狀態）；追加要求的 `completed` 只要求它自己的步驟全部勾選。未解決的 blocked integration 會保留；每段重開的 done 規範提醒重新計算。
- **輪數上限：** 有設 `max_rounds` 時，它從重開時起算：`rounds` 持續累加，上限是重開當下的輪數加 `max_rounds`（接續時若另設上限 `n`，則改加 `n`）。
- **lead 的 branch**（lead 有 worktree 的 run）：若該 branch 已合併進你的 `HEAD`，且 lead 的 worktree 乾淨、自 run 結束後沒被動過，worktree 與 branch（同名，`agent-lyceum/<run-id>/<lead>`）會從你目前的 `HEAD` 重新切出，並印一行說明。否則沿用原本的 worktree 與 branch。若已記錄 PR（`pr_url`）且 branch 沒有重切，新的 `open_pr: true` 只會 push（「pull request updated」），而且只在該 PR 仍開啟時；若它已被合併（含 squash merge）或關閉，就改開一個新的 PR；若 branch 重切了，已記錄的 `pr_url` 會被清掉（舊網址留在 run 的 notes），要求時再開一個新的 PR。agent-lyceum 仍然從不合併。
- **交接筆記：** lead 在送 `done` 之前，把追加要求會用到的內容寫進 v1 Data 中的 `task-memory/<run-id>/_shared/`（`MEMORY.md` 為索引）：做過的決定與理由、介面約定、目前狀態、剩下的事與下一步、踩過的坑。成員可讀不可寫（Solo run 只有一個 agent，它就是自己的 lead，所以可寫；`call` 沒有這個資料夾）。run 重開後，每個 agent 的每次喚醒都在 prompt 裡拿到 `MEMORY.md`（前 8 KB，較長的索引會被截斷並標示），重開的 `task` 信的 `Upstream` 也會指向它；第一段的 prompt 不含它。若 lead 在該段沒有更動 `MEMORY.md` 就送出 `done`，run 不會被擋，只會在 run 的 notes 加一筆 `shared-not-updated`。`clear` 會連同任務記憶一併刪除；`tidy` 不會動它。只放這個 task 的筆記，跨 task 的教訓仍放 project 或 global memory。

## 開 PR

當你的 task 要求開 PR 時，lead 會在它的 `done` 報告的 frontmatter 加上 `open_pr: true`。如果 run 之後以 `completed` 結束，且 lead 的 branch 有變更，就由 agent-lyceum（不是 agent）把 `agent-lyceum/<run-id>/<lead>` 推到 `origin`，並對 repo 的預設分支執行 `gh pr create`，以 lead 的報告作為描述（結尾為 `🤖 Opened by agent-lyceum`）。run 的結果會印出 PR 網址，`state.json` 也會把它記為 `pr_url`。只有 lead 能提出要求：其他人都不能送出 `done`，也沒有任何 agent 的沙箱被放寬——`git push` 與 `gh` 在沙箱外以你自己的憑證執行。

- 它需要 lead 的 branch，所以只有在 run 有自己的 worktree，或在專案資料夾有任務分支時（有 commit 的 git repo）才有作用。否則這個要求會被回報並略過。
- 無法照辦的要求（run 沒有完成、沒有變更、沒有 `gh`、沒有 `origin`、push 或 `gh` 失敗）絕不會改變 run 的結果。run 會說明沒有開的原因並保留 branch；push 或 `gh pr create` 失敗時，還會印出可手動完成的指令。
- 開 PR 會把 lead 的 branch 與報告發布到 `origin`。因此，提出要求（`open_pr: true`）的 agent 能把它在沙箱內讀得到的任何東西送上遠端，所以只有在可以接受這件事時，才在 task 裡要求開 PR。push 與 `gh pr create` 從你的主 repo 執行，絕不在 agent 的 worktree 裡執行，因為 agent 能寫入那個目錄。
- agent-lyceum 從不合併，也不等待 CI 或審查。在有 commit 的 git repo 裡，`doctor` 會告訴你有沒有 `gh` 與 `origin`（不會檢查 `gh` 是否已登入）。

## 驗證 completed 的 done

`project.yaml` 沒有 `verify` 時，agent-lyceum 不會檢查 lead 回報的內容。有設定時（見[設定](configuration.zh-TW.md#驗證verify)），通過上述契約的 `outcome: completed` `done` 會在 run 結束前被驗證。（spec 27.6）

- **執行什麼：** 依序執行各指令（各用 `sh -c`），工作目錄是 lead 的工作區（它的 worktree；run 沒有 worktree 時是 `project.dir`）。第一條失敗就停止，由 exit code 決定（逾時或無法啟動也算失敗）。
- **失敗時：** `done` 以 `failure` 信（「Your done report failed verification」）退回給 lead，附上指令、exit code 與輸出最後 4 KB，並計入 `max_rejections`。次數用完後，`done` 以 `partial` 收下並附上指出該指令的備註（若有工作未能整合，則維持 `blocked` 並列出兩項備註），不開 PR。契約本身的退回次數另計。每次退回讓 lead 多一次喚醒，計入 `max_rounds`。
- **同樣的失敗再次發生：** 每次失敗都會和同一段落內上一次被退回的 `done` 比較，依據是失敗指令的名稱、結束狀態與輸出最後 100 行的指紋（已去除 ANSI 控制碼、時鐘時間、耗時、暫存路徑與本 run 自己的路徑）。指紋相同，且 lead 的 worktree 內容也相同（已追蹤的變更，加上未追蹤且未被 ignore 的檔案；被 ignore 的檔案不看）：很可能沒有進展，所以不再退回，以 `partial` 收下並附上原因，不消耗退回次數。這是啟發式判斷：被 ignore 的相依、環境變數與外部服務都沒有比較，所以原本可能通過的重試可能被提早結束，但絕不會回報成功。指紋相同但內容有變：照常退回，信件開頭會說明是同樣的失敗。沒有 lead 的 worktree（run 直接在 `project.dir` 工作），或取不到內容 hash 時，不比較內容：不會提早停止，信件仍會說明是同樣的失敗，上限只有 `max_rejections`。每次驗證失敗都會在 run log 寫一筆 `verify-repeat`。沒有 `verify` 時什麼都不變，`status --json` 也不變。未驗證：真實的 `claude`／`codex` 與 Linux。（spec 28）
- **不驗證：** `partial`、`blocked`、`failed` 的 `done`（包含契約提醒用完後以 `partial` 收下的那種）。
- **驗證中按 Ctrl-C：** 指令被停止，run 以 `cancelled` 結束，不寫判定；`done` 留在 lead 的 outbox，`resume` 會再驗證一次。
- **崩潰之後：** 該 `done` 會從第一條指令重新驗證。指令可能重複產生副作用；agent-lyceum 不保證冪等。如果 dispatcher 本身被殺掉（`kill -9`），它當時在跑的指令會繼續執行，可能與重跑的那次重疊。
- **後續追問**會重新計算退回次數。
- **記錄在哪：** `result.md` 與 `done-<n>.md` 的結尾有 dispatcher 寫的 `## Dispatcher verification` 段落（每條指令：通過、FAILED 或未執行、耗時、log 路徑）。它是最後一個標題，但 lead 的報告也可能寫出同樣的文字，所以請以 `state.json` 的 `verify` 為準，那才是真正的記錄。各指令輸出在 `runs/<run-id>/verify/<n>-<name>.log`（最後 1 MiB；`n` 累計整個 run 跑過的每條指令，跨多次驗證）。逾時或 Ctrl-C 會停止指令的 process group；自行另開 process group 的子行程不會被停止。`status` 會顯示最近一次驗證；`status --json` 不會。
- **安全：** 預設關閉，只有你能開。指令在 **agent 的 sandbox 之外，以你的權限與未過濾的環境變數**執行，而且執行的是 agent 寫的程式，所以 agent 可以藉由它們做你帳號能做的任何事，包括改寫 `project.yaml` 與 `runs/`。exit 0 不保證測試真的跑了（agent 可能改了 `package.json`）。worktree 只是工作目錄，不是隔離。**沒有 worktree 時，指令直接在 `project.dir`（你實際的工作目錄）執行。** 指令產生、且 git 沒有忽略的檔案，會和 lead 的成果一起被 commit。`doctor` 的 sandbox 等級與 `dispatcher.strict` 都不涵蓋這條路徑。詳見[設定](configuration.zh-TW.md#驗證verify)。

## 喚醒失敗時

一次喚醒只有一個候選模型時（沒有 `fallback` 備援鏈，見[備援模型](configuration.zh-TW.md#備援模型)，這次喚醒也沒有比上限便宜的 tier 模型），喚醒失敗不論原因，都在同一個模型上重試最多 `retry` 次，之後停止 run，這部分不變。有多個候選（有備援鏈，或有低於上限的 tier 模型）時，會先為失敗分類：

| 種類 | 處理 |
|---|---|
| `rate_limit`、`quota` | 不重試：立刻改用下一個模型，並把失敗的模型標為冷卻中。 |
| `timeout`、`network`、`crash` | 在同一個模型上重試最多 `retry` 次，之後才切換。 |
| `auth` | 停止。登入問題不會因為換模型而被掩蓋。 |
| `unknown`（認不出的錯誤） | 在同一個模型上重試 `retry` 次，之後停止，不切換。 |

細節：

- **Backoff：** 只有在候選模型多於一個時（較便宜的 tier 模型或 `fallback` 鏈；見 [Model tiers per task](#每個-task-的模型分級)），同一個模型上的重試才會等待：5 秒、15 秒、45 秒，上限 60 秒。只有一個候選就不等。
- **切換時的 session：** 切到備用模型是同一封信的 retry。只有這個 session 是為這封信存下、且 agent 設了 `resume: true` 時才載回；否則開新的 session。prompt 會重送原本那封信並附上 Retry 提示與草稿。失敗的嘗試不會覆寫已存的 session。備用模型的 session 存在 `state.sessions` 的 `<agent>@<runtime>/<model>`，並在 `session_mail` 標上這封信；主要模型沿用 agent 名稱這個 key，備用模型不會拿到它的 id。Claude 的 resume 跑在 fork 上（`--fork-session`）。Codex 沒有 fork 旗標，失敗的 resume 仍可能改到已存的對話。
- **候選順序是 tier 模型 → 上限 → 設定的 fallback。** 喚醒從第一個不在冷卻的候選開始（沒有 tier 時就是主要模型）。（Spec 24.13 R-3）
- **冷卻：**因 `rate_limit` 或 `quota` 失敗的模型，在 `fallback_cooldown_sec`（預設 300 秒）內會被這次 run 的所有喚醒略過，包括平行的喚醒。冷卻存在 `state.json`，所以 `resume` 會保留；新的 run 則從零開始。若備援鏈上每個模型都在冷卻，就整條鏈都試。喚醒開始時在冷卻中的模型不會被永久排除：若原本可用的模型都失敗，喚醒會等最近一個冷卻結束（最久 `fallback_cooldown_sec`）再最後試那個模型，而不是讓 run 失敗。等待會記錄為 `cooldown_wait` 事件。只有存在較便宜的 tier 候選或備援鏈時才會記錄冷卻。
- **切換會被告知：** 切換時印出一行 `<agent> falling back to <runtime>/<model> (<kind>)`，並在 run 的 notes 加一筆，提醒失敗模型已產生的副作用沒有被還原、可能已經發生。
- **全部失敗時** run 照舊以 `agent_failed` 或 `lead_failed` 停止。`failure.tried` 依序列出每個模型各一筆（取該模型最後一次的失敗），結束訊息會逐一列出，並仍然說明如何 `resume`。
- **已知限制：** Codex 在網路斷線時會一直重連，直到喚醒逾時，所以結果是 `timeout` 而不是 `network`。它與其他逾時同樣處理：先重試，再切換。

## 每個 task 的模型分級

設了 `model_tiers` 階梯（見[設定](configuration.zh-TW.md#模型分級)）後，lead 可以讓某個 task 用成員 runtime 上較便宜的模型執行；成員的 `model` 仍是上限。沒有階梯、或沒寫 `tier`，喚醒與先前完全相同。（spec 24.1）

- **標記 task：** lead 在 `task` 的 frontmatter 寫 `tier: low`、`tier: mid` 或 `tier: high`（新 thread 或後續 task 皆可），可與 `parallel: true` 並用。只有 lead 寄出的 `task` 會被採用（以 outbox 擁有者判定寄件人）。值不是這三者時，整封退回，與格式錯誤的信相同。其他情況（成員寄的信、非 task 的信、收件者沒有可降的 tier）信照常投遞但不帶 tier，原因記為 log 事件 `tier_ignored`（`{from, id, to, reason}`，reason 為 `not-lead`、`not-a-task` 或 `no-tiers`）。只有 `not-lead` 與 `not-a-task` 會在 run 的 notes 加一筆，每個寄件人與原因只一次；`no-tiers` 只寫 log。（24.5.1、24.5.2）
- **作用範圍：** tier 只作用於處理那封信的那次喚醒，含其重試與 `resume` 後的重做。同 thread 之後的 reply 與 failure 用上限，所以 lead 要在每個後續 task 再寫一次 `tier`。（24.5.3）
- **批次喚醒：** 一次喚醒處理多封信時，每封都有有效 tier 才降級，並取最高；任一封沒有就用上限。（D-07、24.5.3）
- **嘗試的模型：** 先降級模型，再上限，再 `fallback` 鏈。降級模型遇 `rate_limit`／`quota` 會進冷卻並改用上限；`timeout`／`network`／`crash` 先重試；`auth` 立即停止；`unknown` 在同一模型重試後停止（`src/fallback.ts`）。候選清單只建一次，規則與[喚醒失敗時](#喚醒失敗時)相同。（24.7.1、24.7.2）
- **不是備援：** 在降級模型上的喚醒不會被報成備援；從降級換到上限記為 `tier_step_up`（並附 note 說明失敗嘗試的副作用未還原），不是 fallback。（D-15、24.7.3）
- **Session：** 每個模型各自一個 session（降級模型用 `<agent>@<runtime>/<model>`，上限用 agent 名稱），session 永不跨模型續接。因此 `resume: true` 的成員看不到它在另一個 tier 做過的事，新信件只在同一模型上接回最近的 session（`resume_across_mail`）；換模型或 tier 後會開新 session 並附交接內容。（D-08、24.6）
- **重寄：** 重複信判定納入有效 tier（沒寫算 `high`），所以 lead 在結果不佳後把同一個 task 改用較高 tier 重寄，不會被當重複退回。舊版程式不看 tier，會退回。（D-16、24.5.4、24.13 R-4）
- **哪裡看得到：** 降級喚醒的行是 `waking <agent> (<runtime>/<model>, tier <tier>)`；`wake` log 事件與 `state.wakes[]` 多出 `tier` 與 `model`；某 agent 最後一次喚醒實際跑在低於上限的 tier 模型上時（升回上限或改用備援模型時不算），`status` 多一行 `<agent> tier <tier>（<runtime>/<model>）`（全形括號，前面無空格）。`status --json` 只增加這些選填欄位。（24.7.3、24.9）
- **標錯的代價：** tier 設太低可能降低品質或多一次喚醒；lead 提示要求不確定時用 `high`。效果未量測。（24.13 R-2）

## Solo pipeline

第一次可寫 wake 先算出確定性的基準選擇。若已設定分類器且四份準則齊全，系統在獨立的暫存目錄執行一次唯讀分類。輸入含任務、固定指令、準則、persona 與技能摘要、記憶命中摘要和可用 tier。任務的 `playbook:` 只供事後比對。無效輸出、逾時或呼叫失敗會退回基準選擇並記錄原因。分類不改變寫入權限。

`plan.json` 固定一次選擇。每次可寫 wake 按目前未讀信件重新檢索記憶，最多保留四分之一的關鍵字給提示。每項 manifest 記錄 `plan_id` 和來源 `origin`。指令優先，未指定時才使用計畫。tier 受模型上限約束，沿用原有的降級機制。唯讀和 tidy wake 跳過組裝。

實作者送出 `done` 並通過驗證後，獨立審查最多兩輪。審查和自動修正共用 run lock。詳見 [Solo pipeline](commands.zh-TW.md#solo-pipeline)。

## Independent review gate

對一個 agent 做完事的專案，`review submit` 與 `review gate` 為交付提供一次綁定確切 commit 的獨立唯讀審查。它是選用的：未要求獨立審查時，run 的一切都不變。設計見 [spec 35](specs/35-independent-review-gate.md)；第一版以它取代 [spec 31](specs/31-solo-reviewer.md) 的同 run reviewer。

**流程。** 實作 run 結束並提交（`result_branch`）→ verify 通過 → 另開 session 獨立審查 → 交付前檢查 review gate。verdict 若是 `changes_requested`，在 follow-up run 修正、讓 verify 在新 head 通過，再送審。每次送審都是新的 review id：不會 resume，也不會沿用舊 verdict。兩次 `changes_requested` 後第三次送審會被拒絕（`retry-limit`），請用新 run 重做任務。

**送審做什麼。**

- run 必須有已提交的 result branch，其尖端等於記錄的 head；不檢查 run 是否已結束。只審已提交的 head（`result_branch.base`..`head`）。專案有 verify 指令時，run 最後一次 verify 必須在該 head 的 tree 上通過，所以 verify 期間或之後改過檔會被拒絕。
- reviewer 必須明確指定：global agent library 或專案裡的 agent（`project.yaml` 的 `reviewers:` 或 `agents:` 有列時用專案的設定；`reviewers:` 不會讓它成為團隊成員）。它不必是專案成員，也不會改動該 run。它不能是該 run 的 lead，或在該 run 醒過的任何 agent（`reviewer-is-implementer`）。
- 審查輸入由 harness 自己組：run 的 `task.md`、依序的 follow-up、head 上的 `AGENTS.md` / `CLAUDE.md`，全文嵌入（需求超過 256 KiB 就拒絕，不截斷），再加 base、head、diff stat 與 diff。diff 太大不會被拒絕：此時 diff 換成 stat 加一句請 reviewer 自己跑 `git diff` 的提示。信件與實作者自己的 `done` 本文不在其中。需求的 digest 會被記錄。
- agent 在 head 的拋棄式 `git worktree` 裡唯讀執行，沒有信箱，不寫記憶或提案。回覆必須有一行 `REVIEW_VERDICT: pass|changes_requested|fail`（Solo 限一行，另須提供[結構化證據](commands.zh-TW.md#solo-審查證據)）；沒有 verdict、呼叫失敗或被取消都不寫紀錄。
- 呼叫後 checkout 必須仍在 head 且沒有改動，專案 repo 的任何 ref 也不能變。否則整次審查作廢、不寫紀錄：審查期間 repo 的任何 ref 變動都會作廢它，連你自己做的變動也算，請重新送審。
- 暫存 checkout 放在系統暫存目錄，名為 `agent-lyceum-review-*`，結束後移除。被強制終止（SIGKILL）時可能留下一個，`agent-lyceum-review-*` 是裝著 `checkout/` 的暫存上層目錄，可放心清理：在專案 repo 執行 `git worktree remove --force <上層目錄>/checkout` 與 `git worktree prune`，再刪掉上層目錄。

**Ledger。** `<Data>/projects/<project>/review-ledger.jsonl`，只能附加，每次審查一行 JSON，在獨占鎖下寫入。欄位：`v`、`impl_run_id`、`review_id`、`base`、`head`、`input_digest`、`verify_head`（head；專案沒有 verify 指令時為 null）、`impl_runtime`、`reviewer_runtime`、`reviewer_model`、`verdict`、`attempt_no`、`at`，以及 runtime 有回報時才有的 `usage`。只放 SHA、digest、id 與 runtime 名稱，不放本機路徑。`reviewer_runtime` 是實際回覆的 runtime（含 fallback 之後）。`impl_runtime` 是該 run 裡任何 agent 成功且非唯讀的喚醒所跑過的每個 runtime，排序後以 `,` 串接。Solo 即使沒有 fallback chain 也記錄實際 runtime。Team 缺少喚醒紀錄時沿用目前設定的 runtime。無法解析的行會讓 gate 拒絕（`ledger-corrupt`），不會略過。

**Gate。** `review gate` 每次都重新計算，不信任先前的 pass：branch 尖端仍是 head、tree 仍與 verify 相符、需求 digest 未變，並以專案當下的 `verify` 設定為準。獨立 reviewer 可使用相同模型和 runtime。Solo 共用 runtime 時會記錄 reviewer 身分。設定 `verify.cross_runtime: true` 或 `verify.require_solo_review: true` 時強制跨 runtime。同一個 head 有多筆審查時以最新一筆為準。原因見[命令](commands.zh-TW.md#review)。除了純 gate 的原因，事實收集不全時還會印出 `not-git` 與 `requirements-*`，以及 `ledger-corrupt`。`runtime-missing` 有兩種意思（沒記 reviewer 的 runtime，或實作者的 runtime 不明），請看 detail。需要跨 runtime 審查時，reviewer 的 runtime 必須在整個集合之外：reviewer 設定在其中時 `submit` 拒絕，fallback 落到其中時不寫紀錄；gate 在 reviewer 記錄的 runtime 屬於審查時記下的集合、或 run 現在的集合時拒絕。run 沒有任何成功的寫入喚醒時，`submit` 改以 `runtime-policy` 拒絕。Solo 送審和交付都會檢查審查次數上限。gate 的 `Next:` 提示印在 stderr。

**run 仍是 partial。** gate 通過不會改動實作 run：它仍是 `partial`，因為既有防線沒有被關閉，也沒有新增階段：受跨 runtime 把關的 run（`verify.cross_runtime: true`），或 `verify.require_solo_review: true` 的專案且交付改了檔案，仍以 `partial` 結束。gate 是交付前另外查的一個答案。

**威脅模型。** 防的是非刻意的失誤：忘記送審、拿舊 pass、verify 後又改檔、fallback 落到同一個 runtime、resume 混到舊 verdict。不防刻意偽造：能寫 ledger 或改 gate 的人可以偽造 pass。只支援有 commit 的 git repo。

**已知限制。**

- cursor reviewer 的 prompt 上限約 100 KB；需求加 diff 更大時會以 `call-failed` 結束。
- 跑在沒有 OS sandbox 的 runtime 上的 reviewer（`sandbox` off）可以寫到 checkout 之外而不被發現：只比對 checkout 與 repo 的 ref。
- repo 的 `post-checkout` hook 若會寫檔，每次審查都會作廢，因為 checkout 已不是 git 產生的樣子。

**尚未驗證。** 從拋棄式 checkout 內，sandbox 對 repo `.git` 的讀取權限沒有對真實 adapter 驗證過，真實 runtime 的 smoke test 也還沒做。手動驗證時，在 Host 向 Lyceum Skill 提出要求：「請用 Lyceum 以 Solo 完成實作，等 verify 通過後，請另一個 runtime 的 reviewer 獨立審查同一個 Run 的提交，並回報判定。」讀完判定後，若需修改，再要求「請接續原 Run 修正，等新 head 通過驗證後重新送審」。交付前要求「請檢查這個 Run 的 review gate 並說明結果」。內部 gate 通過時應以 `0` 結束，branch 或 task 一有變動就應以 `1` 結束並給出原因。留意 reviewer 能否在 checkout 內執行 `git diff` 與 `git log`。
