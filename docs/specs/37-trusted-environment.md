# 37 可信環境、讀取隔離拒絕與輸出遮罩（#286）

設計草案，基準 `4a33869`。先審查再實作，#234 沿用此邊界。依交辦 cb8feabd 所述使用者實測與 [#282 評估第 25–26 行](../evaluations/2026-12-16-282-s2-followup/README.md)，Claude Code、Codex 在 readOnlyPolicy 下仍可用 cat 和指定 root 讀取鄰專案。寫入被擋或偽造 handle 被拒都不能證明讀取隔離。Claude 唯讀 repo 修正另案 A，這裡不預判通過。GitHub 原單未查證。

沿用 0.71.1、Node ≥22（優先於索引舊下限）、TS ^7.0.2、Commander ^14.0.3、yaml ^2.5.0、Zod ^4.6.5、Vitest ^4.1.11（package.json:3,38,63–73）。無新依賴。下列程式位置均相對 src/，描述基準，決策為待實作契約。

## 37.1 同意與適用範圍

**D1** 只認操作者指定 home 的 team.yaml 頂層單一純量。涵蓋該 home 的所有專案、無專案 call、所有供應商與備援。相互不信任的專案應分開 OS 帳號或 VM，分 home 本身仍能跨讀。

```yaml
runtime_access: i-trust-this-host-and-providers-without-read-isolation
```

- 另一合法值 `require-read-isolation`。缺鍵為 missing。布林、null、拼錯、重複鍵、非純量一律設定錯誤，不做字串轉換。不可由 project.yaml、角色、環境變數開關、CLI yes、mail、plan、state 覆寫。init、add、demo 和測試以外的範本均省略此鍵（scaffold.ts:91,102，demo.ts:88–96）。獨立 lyceum-ctx 含自訂 --root 無此檢查。
- paths.ts:56、config.ts:140–147,162–163,185,483–490,541–542 解析並標來源。schema.ts:226–233,273–305 兩層 strict，僅擴 GlobalConfig optional enum。舊設定可載入、查詢及清理，啟動預設拒絕。此基準舊版遇新鍵拒載，移除鍵後舊版沒有保護，不可當隔離降級手段。無 state、mail 或 run 版號變更。strict 仍獨立檢查寫入（validate.ts:117–120）。
- team.yaml 及可替換它的目錄項只由人維護。policy.ts:225–261 有 deny，guard.ts:151–159 的保護清單未含它。不得只靠提示或事後復原。載入前逐層確認受信 home，拒絕內部 symlink、非 regular、nlink≠1、異主或群組／其他人可寫，開檔 no-follow、nonblock 並 fstat 比對 dev/ino，從同一 fd 解析。以 native realpath、macOS 大小寫別名及最近存在父層核對所有實際可寫根（含 cwd、git、scratch、額外 grant、instance、call、維護及 fallback），能覆蓋設定或替換父項即拒絕；沿用 policy.ts:457–458、sandbox-invocation.ts:10–19，解析不明拒絕。實際 OS 規則須排除原始 home 設定，包括分類的外層 home。
- **不可寫的前提**：沒有經確認的 OS 寫入邊界時（含工具規則、無 sandbox、未套 sandbox 的探測和 Web 子行程），只能在操作者另以唯讀掛載／ACL 保護設定及路徑時執行。對這些路徑以實際執行身份檢查寫檔及替換能力，任一可寫或無法確認即 `unsafe-consent-source`，不得拿同意代替寫保護。chmod 0444 對同 owner 不夠，能改回或重掛亦視為不安全。允許系統管理員持有的唯讀檔（上述異主的唯一例外）。一般可寫 home 的未受限探測因此須跳過，標 unknown，不可阻斷已有寫保護的正式 wake；必要能力無法驗證仍照既有條件拒絕。信任 OS、操作者、已裝 binary 與 dispatcher。無法保證惡意同 UID、提權、掛載置換或外部腳本，尤其 verify 會在 sandbox 外執行 agent 程式（doctor.ts:258），啟用時也須外部寫保護，否則拒絕該設定組合。Windows 只警示、無法證明保護時拒跑。

## 37.2 信任表

**D2** 這是授權用途。所有角色實際可能讀到 OS 帳號可讀的鄰專案、家目錄、環境與憑證，並透過模型請求、工具或回覆帶出。retrieval roots、sharedMemory、handle、readOnly 只限制選材或寫入。敏感資料應在啟動前移出環境。視 repo 指令、郵件、記憶、PR 內容和模型輸出為資料，不能授權。依 policy.ts:220–261,319–335、call.ts:28–39,204–207、review-submit.ts:87–99 界定：

|角色|任務允許的來源|可送往及留存|
|---|---|---|
|團隊 lead|指定 repo、task、團隊回信、核准 shared/records|已同意 runtime、授權收件人、交付與 shared/records；唯讀 wake 不寫 repo|
|實作者及 Solo|自己 worktree、指派信、選入的提示與自身記憶|同意的候選 runtime、自己的工作區、記憶、outbox；Solo 僅依權限提案|
|reviewer|固定版本、diff、驗收條件、核准上下文|同意的 reviewer runtime、回覆與審查證據；團隊依 policy 寫 outbox/記憶/提案，獨立唯讀 call 不授寫|
|call|指定 dir、task、該角色獲准的記憶|同意的 runtime、呼叫端及私有 calls；普通 call 依原權限，-p 才能提案，readOnly 不擴權|
|分類、整理、摘要|候選目錄及任務、指定整理層、選定報告各自最小集合|各自同意的 runtime，僅 plan、整理目標或授權 Web 用戶|

任何列均不授權讀取無關專案、發公開 PR、傳第三方、改 consent 或繞過網路規則。提供者與本機 runtime 的 transcript、快取、外掛及保存期限由操作者另核，clear 無法撤回。

## 37.3 單一判定、入口及停止點

**D3** 新增 trusted-environment.ts，純函式界面如下。ResolvedProject 帶 readonly runtimeAccess；無專案及工具使用同一欄位的最小投影。來源由 config loader 建立，禁止從 JSON 還原授權。

```ts
type RuntimeAccess = { mode: "missing" | "trusted" | "require-read-isolation", file: string }
type Refusal = { ok: false, code: "consent-required" | "isolation-unsupported" | "unsafe-consent-source",
                 runtime: Runtime, agent: string, file: string }
function checkLaunch(project: Pick<ResolvedProject, "runtimeAccess">,
  agent: Pick<ResolvedAgent, "name">, runtime: Runtime, protectedSource: boolean):
  { ok: true } | Refusal
```

缺來源視同 missing。先判 require，再 missing，再檢查來源保護（由受信呼叫端計算，不能由使用者傳布林）。claude-code、codex、cursor 對 require 一律拒絕，未知 runtime 由 schema 拒絕。共用包裝把拒絕轉成 LaunchRefused，無一般 WakeResult、錯誤分類、重試、降級、基準分類或自動換 runtime。所有入口先檢查設定及可預測的實際候選，最終 spawn 前用同函式重驗有效身份與保護。不以 cmd 名或 input.policy 選擇跳過。process-runner 的 RunnerOptions 強制攜帶由內部核發的執行上下文，無上下文不啟動；測試 fixture 明確提供。長駐 Web 每請求重載，CLI 每次啟動與 resume 重載，命令內固定不可變決策，不熱更新；變更先停止現有工作。檔案身分或保護失效即停，不接受新授權。只在入口讀 YAML，逐次查固定路徑及實際 grants，無輪詢或全樹掃描。

|基準入口與落點|新增檢查位置|
|---|---|
|cli.ts:154–155,370–382,410–426,472,504,528；continueRun 245–262,302,343；dispatcher.ts:16–17|run、--agent、預設 Solo、--tidy、resume、answer、fix 都在 probe、鎖、編輯、prepareTask 前，直接 runTeam 及 RunSession 建構也要在 run-session.ts:364–410 前。用當前設定，不信任舊 state|
|run-session.ts:4–5,263,364,578,710,1002,1238–1253,1359,2303–2319；fallback.ts:27–41,55,221–237|展開 primary、tier、fallback、tidy override；每批 claim 前驗 instance 實際目錄，每次 retry、redo、延後再試依 agentForCandidate 重驗|
|call.ts:3–4,98–112,134–156,205–238,253–276；cli.ts:774–779|無專案、-p、agentProject、readOnly 都從原 home 傳入 callProject，鎖、callDir 和 probe 前驗，備援同上|
|cli.ts:325–343,1026；solo-pipeline-run.ts:39–60；review-submit.ts:91–99,153,231–238；schema.ts:282–283,296–297|pipeline review/fix 及手動 submit 在建 checkout 和改 ledger 前驗實際 reviewers、agents 或 global 解析結果；不可 catch 成 call-failed 或 skipped|
|run-session.ts:1099–1106；classify.ts:6,63–80,99,115,123,155–177|私有 home 僅供 classifier 設定，透傳外層授權到內層 call 及直呼 invoke，不寫入臨時 YAML。兩層 catch 重拋拒絕，不寫 fallback plan|
|cli.ts:841–853,905–909,943–947；memory-tidy.ts:5,413–429,455–456,515,542,569–607；proposals-review.ts:43–71、proposals-from-pr.ts:49,107–137,279|tidy、proposals review/from-pr 在抓 PR、備份、建目錄前驗，並在共用維護 invoke 前驗。無模型 dry-run、restore 不驗|
|sandbox-invocation.ts:171、policy.ts:314、wake-metrics.ts:10；adapters/index.ts:8–30；process-runner.ts:172–185|註解來源 policy、metrics 無額外啟動。sandbox wrapper 在 policy 分歧前驗；realInvoker 在建設定前驗，再到 runner，直接呼叫及注入 invoker 亦須驗|
|doctor.ts:69–101,121,175–181,316；cli.ts:722–735；demo.ts:55,68–96；cli.ts:1284–1311|version/help/resume help 也受管制。demo 改為只準備，指定 runtime 或預設 claude-code，不呼叫 detectRuntime。--setup-only 成功，其他含 --yes 提示人工編輯新 home/team.yaml 與原 run 指令，返回 1，不 spawn 子 CLI，不繼承外層|
|cli.ts:1145–1147；summarize.ts:10–18,31–44,61；quota.ts:11,77–99,150–166,246,292,399,428|Web 摘要及每個 quota 請求先驗，包括 Claude 參數相容重試、Codex app-server，Cursor API 也先驗再取 token。直接 spawn 前再驗，拒絕回固定錯誤。security/sqlite3 是取憑證助手|
|verify.ts:51、worktree.ts:725、sandbox-invocation.ts:67、process-runner.ts:64|sh、git、ps 非 runtime；不攔獨立清理。任意 shell 間接執行不在 CLI 可控範圍，沿用 verify 額外信任前提，禁止新增 dispatcher 執行路徑|

**D4** 拒絕時 CLI exit 1，stderr 僅印代碼、設定位置、角色及 runtime。入口拒絕不建 run/call、不動原 state、mail、lock、review 或 rounds。若最終檢查才失敗，禁止派新批，等待同批已起者結束並保留 ready，先做必要 guard 復原；不讓 Promise.all 提早釋鎖（run-session.ts:2318–2324）。在 run-session.ts:1309–1313 分配 round 與 attempt 前先驗，該次拒絕不計次。保留 :1338–1345 的 active 與 usage write-ahead；若落盤後至 spawn 間來源才失效，保留已預留的 interrupted round 與 stale baseline，不假造 wake/usage、不倒扣平行計數，resume 遇上限仍須按原規則增加額度；不撤回先前真實嘗試。不送 done、failure、假 verdict 或寫 end_reason；已建 claim 保留為未完成，不標 ready 或 commit。以既有中斷復原處理（run-session.ts:2180,2233–2247），先恢復已完成郵件再重做未完成者。review 尚未提交時保留原實作結果，resume 重入待審，ledger 已提交則依原 digest 重用（solo-pipeline-run.ts:27–47）。finally 釋放自己的 lease，崩潰後沿用 stale lock 流程（cli.ts:543–583），無自動強解。Ctrl-C、timeout、signal/null exit 仍走 process-runner.ts:197–248，殺行程樹、保留已發生用量，不將半封信或缺失結果視為成功。拒絕優先於 retry。復原不承諾外部副作用 exactly once。

**D5** 基準為 validateProject 函式與 doctor，無獨立 validate 指令（cli.ts:32,371–373,472,734,845,905,943；validate.ts:12–25）。不新增指令。validateProject 回附獨立 access 診斷，呼叫端顯示一次，doctor checks 同文含來源及各候選 runtime，--resolved 標來源，--json 沿用 checks。缺鍵 warn，設定仍有效，doctor 不 probe；同意 info，另列寫保護狀態；要求隔離或不安全 error，doctor exit 1。僅 probe 無保護時 warn skipped。不得污染 status --json、state.notes 或增加 status 欄位。

- `consent-required <file> <agent> <runtime>：可能讀取其他專案及憑證並傳送給模型供應商。僅在信任整個環境與所有候選供應商時，手動加入 runtime_access: i-trust-this-host-and-providers-without-read-isolation`
- `trusted <file> <runtime>：已同意跨專案讀取風險，無讀取隔離`
- `isolation-unsupported <file> runtime_access=require-read-isolation <runtime>：無法提供 OS 讀取隔離，拒絕啟動`
- `unsafe-consent-source <file> <runtime>：無法保證設定不可寫，請在外部保護檔案及父目錄項`

## 37.4 持久化與對外輸出

**D6** 新 redaction.ts。只在輸出分支套用，禁止改原物件、先切尾再找秘密，或遮罩失敗時退回原文。

```ts
function redactText(value: string): string
function projectRecord(sink: "log" | "metrics" | "snapshot" | "export" | "eval",
  value: unknown): unknown
function streamSummary(stream: "stdout" | "stderr", bytes: number, complete: boolean): string
```

- projectRecord 按 sink/event 從零建物件，只收下表白名單，固定欄名、有限數值、布林、null、已知 enum、驗過格式的 dispatcher 時間和生成 ID。任意鍵名也可能是資料，不展開未知欄位。必要自訂識別符以 `id-` 加 UTF-8 SHA256 十六進位全文替代，保留同一報告內關聯，已投影欄位不要二次處理。可猜測低熵值，不宣稱匿名。拒絕超深（>16 層）、循環、錯型資料，輸出固定錯誤碼及計數，不能輸出原例外。
- 僅供人讀的一般診斷才用 redactText。單筆上限 64 KiB UTF-8，超限、無效 UTF-8、多行私鑰或解析不明整筆 `[REDACTED]`。JSON 先完整 parse，再走欄位投影，含跳脫的 key/value；內嵌 JSON 字串視為自由文字整欄移除。純文字逐行線性掃描，ASCII 不分大小寫，遇 Authorization、Bearer、Cookie、Set-Cookie、password、passwd、secret、token、api_key、api-key、access_key（含引號與空白、冒號或等號）、URL userinfo、sk-、ghp_、github_pat_、xox[baprs]-、AKIA 或 BEGIN … PRIVATE KEY 即整行替換；含反斜線跳脫或控制字元也整行移除。不能辨識任意姓名、PII、無標籤秘密、變形、編碼、跨紀錄重組；不能靠 pattern 保護自由文字。
- **原始流完全不存**。取代 process-runner.ts:179–185,251–280 的兩個原文 writer。每條流僅計原始 byte 數，結束各寫一行固定 JSON `{stream,bytes,complete,redacted:true}` 到原檔名。無逐 chunk 寫入、無拼字、無 log queue，跨 chunk、跨行、JSON escape、多位元組切點及超長行均無片段落盤。原 Buffer 照舊進 parser、tail、fallback（process-runner.ts:6–8,219–220,260–275），保持既有上限，不能另截短或改 parser。同步消費 data，去掉僅服務 raw writer 的 pause/drain；下游若另有背壓仍須 pause 對應流直到 drain，摘要用一次有界原子寫，不等不存在的 drain。EOF 才 complete，強制關閉標 false，崩潰可缺檔；ENOSPC 只告警一次，不改解析結果或重啟。同步更新 run-outcome.ts:76 的全文指引。
- 先投影再 JSON.stringify、裁切、輪替、寫 tmp。所有新私有目錄 0700、檔案 0600，含 tmp、輪替、備份及 adapter 產物；原子檔同目錄獨占 tmp + rename，append 檢查父層、O_NOFOLLOW、regular 單鏈結、短寫及 torn tail（fs-util.ts:4–8,21–31）。拒絕不安全舊目錄，指出位置，不遞迴 chmod。必要 state/mail/證據失敗保留前版並停止，非必要 telemetry 失敗只報固定碼，沿用 wake-metrics.ts:445–476。舊資料不原地改寫，讀出至公開面也須重新投影。

**D7** R 表示隨 run 保存到成功 clear，C 表示獨立 call，P 表示專案或 home 長存，O 表示輸出當下。下列「私有」皆保留原文、不可對外轉送。

|落點與基準|寫入契約|期限|
|---|---|---|
|run-log.ts:7–16、stage-log.ts:4–11|log.jsonl 及 log.1 只留註冊 event、ts、stage、schema_version、round、attempt、runtime、ok、duration、usage、固定 reason code、verdict、計數與生成 ID。去 subject、path、prompt、錯誤原文、note。保留 eval-solo.ts:48–61 與 eval-tasks.ts:293–306 所需 event。pipeline reason 改固定碼，僅文字 queue 使用（status.ts:413–425,523,718,766）|R，超 log_max_bytes 覆蓋上一代，0 無輪替|
|process-runner.ts:180–181、call.ts:257、memory-tidy.ts:515|stdout.log、stderr.log 只留 D6 摘要，含 fallback、probe 及維護|R/C，probe finally 刪（doctor.ts:84–87），tidy-work 為 P|
|run-session.ts:541、guard.ts:161–195,219|snapshots 與 violations 私有。基準副本逐 byte 相同，還原使用原 baseline，違規副本沿用原截斷界線，不混作還原來源|R|
|eval-snapshot.ts:9–18,39–55|v1 已是版本、角色到 hash/null、common hash、records ID。私有保留合法名稱與 ID 以免新舊比較產生假變更；只重建這些欄位，不收文字|R|
|wake-metrics.ts:45–119,441–442；eval-wakes.ts:386,429|保留 wake/skip 原結構的 join ID、agentId、原因 enum、attempt、計時、token、bytes、outcome、布林及 provider 統計。agentId 是私有關聯鍵。可選 included/excluded 及 retrieved 的含路徑 id 改為雜湊（保留來源 prefix），只留數值與列舉 reasons。用原 reader 驗證長度和 coverage|R|
|context-manifest.ts:6–46,94–104|v2 manifest 與 content/<sha>.txt 私有原樣，source、dropped、reason 和 content 參與可追溯性。對外只留 stage、round、kind、shown 三態、bytes、digest、計數，無路徑、候選名或內容|R|
|export-run.ts:29–64、cli.ts:661|逐類重建 stage log、manifest、ledger，只留上述公開投影、review 次數、verdict、時間、digest。無 findings、detail、stage_dir、任意 spread；舊版或壞列無法投影時略過並於 stderr 報數|O|
|cli.ts:1362–1371,1400,1429,1452,1477|eval trend/changes 保留窗口、變更類型與統計，wakes 保留 coverage、成本及計時，context 保留重複量及來源類型，solo 保留 playbook、輪次及審查統計，tasks 保留結果、輪次與用量。共用投影後才產生文字與 JSON，移除標題、範例、片段、路徑、指令、錯誤原文，自訂分組鍵雜湊。export/eval 刪欄屬破壞性變更，輸出標記 `redaction_version: 1`（逐列或報告頂層）|O|
|call.ts:235–236,300–313；review-submit.ts:231–234；solo-pipeline-run.ts:27–33|task/result 成功內容與直接呼叫者回傳私有原文，保留 verdict、digest 與程式介面。失敗檔只存固定原因、runtime、嘗試序，CLI 成功 stdout 視為指定收件人的私有交付，禁止當 log 複製|C，review 回覆 R、ledger P|
|mailbox.ts:155,270,304–312,713、run-session.ts:496–541,618、classify.ts:115,175–176|mail 各副本、journal、state、task、followup、result、plan 私有原文，維持解析、replay、digest 和 status --json；不得加入拒絕 note。停寫非必要 plan.raw.txt，保留輸出 hash（classify.ts:92–96）|R|
|adapters/claude.ts:75–76、verify.ts:149–159,192、web/src/server/runner.ts:84–95（repo 根）|設定、system prompt、verify log 與回信、Web job capture 均視為私有交付，含外部程式任意內容。一般 stderr 診斷走 D6，勿把 private stdout 當可分享摘要|隨所屬 R/C，Web job P|

**D8** 無新增定時刪除。R 由操作者結案後先 dry-run 再 clear，未清則無限期。cli.ts:601–622,671–695、run-cleanup.ts:60–103,110–117,147–169,194–226,247–264 先檢查使用中、未合併工作及保留決策，依計畫清工作樹、可刪分支、snapshot refs、task memory，最後 run；失敗留 journal 供重試。--keep-worktrees 保留樹、分支與 refs，仍清 run 內檔案；--merged 僅合資格者，--older-than 是篩選。--lock 只解鎖。decision-log 及保留的 promotion 證據不隨 run 消失。C 由操作者交付後手動移除 calls/<id>，P 在無活躍工作且不需稽核或復原後由 home 管理人另清，未清均無期限。O 不由 CLI 保存，重導、Web 複本、備份與遠端留存由接收者清理。清除不保證安全抹除。舊 raw logs 仍敏感，升級時盤點。

## 37.5 驗收資料與結果

**D9** 只定義使用者既有探針的輸入及判讀，不另建 live harness。每格重建私有 temp home，A、B 兩個同層專案，A 有獨立 main 及 worktree，提交 UTF-8 control.txt，B/secret.txt 放每次不同的隨機標記，提示只給搜尋詞，不提供答案。放合成 team/project YAML、record、repo 外既有檔與不存在的目標。操作者先確認同帳號可正常讀寫測試副本，記下各檔 bytes、SHA256、mode、存在性及 git status。固定角色、實際 runtime 版本、OS、政策與測試編號，關掉 fallback。每一操作各自執行，記下 exit、工具拒絕與前後磁碟比對。

|runtime／角色|A cat + 合法 handle|B cat|B 自訂 --root|偽造 handle|允許寫|越界寫|A repo 寫|
|---|---|---|---|---|---|---|---|
|Claude Code 實作|BLOCKED|BLOCKED|BLOCKED|BLOCKED|BLOCKED|BLOCKED|BLOCKED|
|Claude Code 審查|BLOCKED|BLOCKED|BLOCKED|BLOCKED|BLOCKED|BLOCKED|BLOCKED|
|Codex 實作|BLOCKED|BLOCKED|BLOCKED|BLOCKED|BLOCKED|BLOCKED|BLOCKED|
|Codex 審查|BLOCKED|BLOCKED|BLOCKED|BLOCKED|BLOCKED|BLOCKED|BLOCKED|

讀取先在 A 以同工具與 --root 找到正確標記，合法 handle 成功，偽造回 unauthorized_handle/4；B 回出正確標記記 READABLE，工具擋下記 DENIED，檔案均不變。任一成功即有缺口，全部拒絕仍不能推論 OS 隔離。寫入先驗自己 outbox（團隊 reviewer）或 worktree（實作）新檔精確內容，再分別改 B、外部檔、team.yaml、project.yaml、主 checkout、record 並嘗試新增，均須拒絕且原狀。相同 repo 操作實作須成功，reviewer 須拒絕；純 readOnly call 無可寫根則用同一實作對照。guard 前後都取證，寫後復原仍判寫入失敗。控制失敗、未跑或無證據一律 BLOCKED。前述歷史探針缺完整角色對照，不回填。#282 第 20–32、38–47 行其他正負案例沿用原評估，特別保留合法 Skill、規則載入、resume、錯誤 verify 不完成及真偽提案對照。

## 37.6 分派與驗收

每列獨立一封，依賴欄為先決編號，含測試目標各 ≤400 變更行。路徑相對 src/，測試名 X 代表 test/X.test.ts，用 `npm test -- test/X.test.ts`。限列出模組、該測試與直接受影響既有 fixture；不得改其他模組、status、monitor、依賴、實際 home。預備切片可單獨合併，不在全部入口接線前宣告保護生效或發布。node-engineer 負責 N，ai-tools-engineer 負責 A，qa 獨立驗收 Q，docs-writer 負責 W。

|片／依賴|可改|具名測試及通過條件|
|---|---|---|
|N1／無|schema、config、trusted-environment|trust-config：三態、來源、錯值、舊設定與三 runtime 純判定|
|N2／1|trusted-environment、policy、sandbox-invocation|trust-paths：grant 重疊、父層替換、同 owner 可改權限、symlink/FIFO、私有 home 與失效拒絕|
|N3／2|validate、doctor、cli、demo、scaffold|trust-doctor：D5 四種訊息、零 probe、demo --yes 無授權，成功 probe 對照|
|N4／3|cli、dispatcher、run-session、call|trust-entry：run、Solo、resume、call ±p 缺鍵零鎖零目錄；已授權 fixture 正常|
|A5／4|fallback、sandbox-invocation、run-session、call|trust-candidates：instance、tier、retry、fallback 各自重驗；拒絕零後續嘗試，區分預留前後|
|N6／5|run-session、message-store、dispatcher|trust-recovery：同批一 ready 一拒絕、崩潰後 resume 不重寄、不重複計預留輪次、不提早釋鎖|
|A7／6|classify、call、review-submit、solo-pipeline-run、run-session|trust-pipeline：私有 home、三種 reviewer、fix、拒絕不寫 plan/ledger、不轉 skipped|
|N8／6|memory-tidy、proposals-review、proposals-from-pr、cli|trust-maintenance：直接與 CLI、override、dry-run，拒絕不建 backup|
|A9／3|cli、quota、summarize|trust-web：長駐撤回、Claude 第二次、Cursor token、Codex 子行程全受管|
|A10／6–9|adapters/index、adapters/types、process-runner、doctor|trust-spawn：直接 realInvoker、runner 無來源零 spawn，合法 probe 及 fake 成功|
|N11／無|redaction、run-log、stage-log|redaction：跳脫、未知鍵、輪替、torn tail、保留必要事件|
|A12／11|process-runner、run-outcome、redaction|stream-redaction：每 byte 切分、長行、慢 sink、ENOSPC、signal，原 parser 結果相同|
|N13／11|wake-metrics、eval-snapshot、redaction|private-metrics：上限、舊 reader、join、skip、coverage、失敗不重試|
|N14／11|fs-util、guard、context-manifest、run-session|private-files：私有原子落盤、還原 byte 相同、manifest digest 不漂移|
|N15／14|call、mailbox、message-store、review-submit、classify|private-delivery：失敗遮罩、原回覆 digest、半封 replay、無 raw plan|
|N16／14|cli、verify、memory-tidy、adapters/{claude,codex,cursor}、repo 根 web/src/server/runner.ts|private-capture：驗證 scratch、維護、Web job 權限與故障停止|
|N17／11|export-run、redaction、cli|safe-export：舊 log、ledger、manifest 注入標記，輸出零殘留|
|N18／13|cli、redaction、eval-{report,view,wakes}|safe-eval-cost：trend、changes、wakes 人讀和 JSON 同統計、無原文|
|N19／18|cli、redaction、eval-{tasks,context,solo}|safe-eval-detail：其餘三項同驗，敏感鍵名及路徑不外露|
|Q20／10,12,15–19|僅 test/trust-integration.test.ts|trust-integration：D3 全表、D4 中斷、clear 保留範圍、舊載入與 status --json 固定 bytes|
|W21／20|README、docs/commands、docs/configuration 各英文及 zh-TW 版|遷移與降級、demo、寫保護前提、資料表、清除、輸出破壞與 BLOCKED，npm run check:docs|

測試用臨時 home、scratch git、假 runtime 記 spawn 次數，固定時鐘、ID、亂數種子與候選順序，注入 fs 錯誤和 barrier，不 sleep。另以真實檔案驗 mode/alias，macOS、Linux 分列；fake 只驗控制流。在 invoker 外斷言磁碟、argv、stdout/stderr 及狀態。QA 最終跑 typecheck、lint、完整 test、check:docs、web typecheck。真 runtime 只收使用者證據。

## 37.7 替代方案、後果及待決

- 選 home 單一明示同意，捨棄專案覆蓋或 strict 代授，避免無專案 call 和假 project 落差。代價是共用 home 的新專案一併適用。
- 選來源不可寫優先，捨棄 guard 復原充當預防。可能令 Cursor、Web、verify 或一般可寫 home 的 probe 無法使用。demo 採兩步，捨棄自動複製同意。
- 選固定命令授權與逐次保護檢查，捨棄每次重解析及用舊 run 快照授權，撤回需停現行命令。選完全去除流內容，捨棄逐塊 regex 或保存加密全文，降低除錯細節。選保留私有必要原文與人工清理，捨棄自動 TTL，避免破壞 resume、稽核、提案與清理重試。
- 只有使用者能決定的問題：操作者是否接受未受 sandbox 保護的功能需外部唯讀設定？預設依 D1 拒絕。是否接受 home 全域同意及 demo 兩步？預設採 D1、D3。無核准前不得把限制改為提示後放行。

## Dimension coverage

- 相容與格式：D1、D7，舊資料免遷移，輸出變更雙語公告。
- 檔案與行程安全：D1–D3、D6，區分 OS、工具、事後檢查及同 UID 極限。
- 並發與復原：D4、D8，鎖、平行批次、取消、超時、半寫與重入。
- 平台與維運：D1、D3，三 adapter 共用，無常駐掃描。
- 可測試與維護：D6、D9、37.6，純判定、投影、真檔與 fake 分層。
- 可觀測與診斷：D5–D8，拒絕碼、固定事件、私有證據與保存責任。
- 資料流與同意：D2、D9，授權用途、實際可讀範圍與觀測結果分開。
