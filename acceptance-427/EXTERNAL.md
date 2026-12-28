# 35dd648 外層交接（四表 99a36fe）

**blocked，新增完整 AC 0。** 全套失敗，請外層先取得新增阻擋的修正授權。這一輪合修額度已用完，scripts 未獲授權，本階段不得再修或送審。本段取代下方歷史請求，原驗收全部保留。

Run `20261226T132511436Z-44053da1d6bda06c473648da2efd84db`，產品 `35dd648c04a89477f34f237d19c9e6ee0999e718`，tree `c7257d44219d54ea8379965e28f8a3de3932b70f`。相對 `4c5bf5a` 共 12 檔 +576 −21。四表移除 `repairDelta` 後與產品版原表相同，保留 100 ref／603 子案及原判定。增量共 47 ref／167 子案，按 ref、id 查 basis、checks、gap。未註票號均屬 #427。

| 分表 | ref／子案 | 受影響條目 |
|---|---:|---|
| selection.json | 9／42 | AC10–11、13–14、48–52 |
| skills.json | 14／74 | AC34–47 |
| install.json | 15／28 | AC21、25–33，#432 AC1、3、5，#435 AC1、3 |
| recovery.json | 9／23 | AC53、55–60、62，#430 AC5 |

## 四項支線反例與定向結果

以下為離線假傳輸或假執行，與整合測試重疊，不加總。舊反例見 `eedfe69c`、`427-arch-112e97b.json`。實機尚未驗證。

- **S1 · AC35、43、46–52**　`src/semantic-{invoker,auth}.ts`、`test/semantic-invoker.test.ts`（5fcafa9f）。省略模型、別名及假登入檔由 5 敗到 16 過。按端解析 Astra 6.3、Opus 5.6。macOS 假檔 sandbox-exec 探針 exit 71。profile 採 allow default，只限制設定目錄讀取及 scratch 外寫入，未證完整 HOME 讀隔離、兩端普通登入、Keychain-only 或非 macOS。
- **S2 · AC35、39、46、49**　`src/intent-runtime.ts`、`test/semantic-{selection,integration}.test.ts`（a3e7808e）。本端空或僅無關候選時，no_match 續查獲准跨端及內建來源，漏載分母 0 → 1，28 過。局部命中仍依賴模型回 insufficient 才擴查並重選。
- **S3 · AC46、50–51**　`src/skill-assessment.ts`、`test/semantic-{assessment,accounting}.test.ts`（341ef760）。非空本端清單擴查後，同呼叫同單元的重疊義務去重，2 敗到 11 過。單次漏載 2/3 → 1/2，誤載 2/4 → 1/3，另保留 4 筆語意用量，未證真實重試成本。
- **並行提案 · AC11.2、13.2、31.3、55.6 等**　`src/call.ts`、`src/guard.ts`、`test/call-proposals.test.ts:131`（e225a91e）。112e97b 全套及單跑均見 qa-member 誤撤 fe-member 提案。單跑 6 過 1 敗到 10 過，含成功、失敗、取消及越權撤銷。只同步同程序 guard 快照，跨程序競態與同路徑寫入歸屬未解。

## 固定產品整合回執 d2885bd6

`47a0c12` 與產品同樹，git archive 對 ls-tree 1174 筆 blob 與執行位一致，git diff --check 及前後工作樹乾淨。Darwin arm64，Node 22.23.4、npm 10.9.9、Vitest 4.1.12、TS 7.0.2、tsx 4.23.15。env -i 隔離 HOME、TMPDIR、Git 設定及假身份，PATH 無真 Host，npm offline。副本沿用離線依賴並補原版 tsx 與 local-biome 連結。實際／鎖版分別為 Biome 2.5.15／2.6.10、Vite 8.4.1／8.4.2、rolldown 及 darwin-arm64 binding 1.3.4／1.4.0、@rolldown/pluginutils 1.1.1／1.1.2、@oxc-project/types 0.160.0／0.161.0、postcss 8.5.34／8.5.35。

- `npm run typecheck` 含 plugin，exit 0。`npm run lint` exit 0，693 檔，3 警告位於 attempt:128、fixtures/lyceum-skill/status/scenarios:34、review-cli:233。
- **`npm test` exit 1**，340.70 秒。354 檔中 321 過、32 敗、1 跳。5962 案中 5813 過、137 敗、12 跳，另 2 個未捕捉錯誤。
- `npm test -- test/semantic-*.test.ts test/call-proposals.test.ts test/guard*.test.ts test/intent-{blind,query,integration}.test.ts`（target）exit 0，39.01 秒，12 檔 222 過、0 敗、0 跳，全套中亦通過。

原始日誌 SHA-256

```text
e6d485a8176822a5a56c322c90662f3c4e02fc7bef89df91f8383c2f69db68ad  typecheck
be36cd2ae5a1b637362a00e62f017589bd4eefcfb1290d6b25e491ee7eab78a9  lint
e2e4a808397d12994b47ee3a3e4cb5952c6646e5856799ed3f4c122d3fb6ea21  test
8e00c1c7febc34ef66ee49154f422125945ee281bb3516e9d3bcf3c79fe2af2c  target
```

**確定新增阻擋**　`test/context-project-checks.test.ts:77` 的 keeps host platform branches in the macOS suites 失敗。`test/semantic-invoker.test.ts:311` 使用 process.platform，`scripts/test-macos.sh` 的 suites 缺 semantic-invoker。

其餘 136 敗中，19 個使用 tsx 的檔案占 123 敗，觀察到 IPC listen EPERM、空輸出、exit 1 或逾時，不能全部歸因於 IPC。issue274-audit 2 敗見 ps EPERM，process-runner 4 敗見脫離群組子程序仍存活，isolation 4 敗含 sandbox_apply 拒絕、71 或空輸出。web-api 的 413 案逾時，cli 的 status --json --watch 僅一幀，verify 的字串斷言受 TMPDIR 名稱含 verify 影響。兩個未捕捉錯誤為 solo-cli 的 tsx IPC 與 web-api 的本機 listen EPERM。

另因 web 缺 React，web-evidence-{actions,matrix,mounted,panel,view} 與 web-project-tidy 六套未收集。project-lock 跳 7 案，web-attach-e2e、ctx-eval-389、lyceum-skill-status、memory-retrieval-fs、solo-evidence-probes 各跳 1 案。

## 外層處理順序

1. 先向使用者確認新增阻擋的修正額度與 scripts 範圍。若獲准修正，重新固定產品 SHA 和 tree，分開保留舊版結果。
2. 同一候選版依鎖檔安裝含 web 的依賴，在具 IPC、本機監聽及程序觀測能力的隔離環境使用中性 TMPDIR，完整重驗 typecheck、lint、npm test、macOS 套件及未收集、跳過項。以假 CLI 和假檔驗證單檔可讀不可寫、無其他設定或 HOME 資料洩漏、無工具及舊對話。缺證仍阻擋。
3. 同版完整驗證通過並確認審前隔離後，才准一次全新 Opus 5.6 獨審。提供原始需求、限制、AC、反例、最終 diff 和驗證回執，禁用舊信、記憶、舊探針及舊 prompt。退回即停，不追加。
4. 獨審通過再接同版實包、雙 Host 四環境及普通登入實測，沿用 host/{workflow,skills,install,recovery} 預標，逐案回交同一 Run。保留零時限及正值取消恢復等所有驗收，不重啟舊任務。正式 npm 另待授權。

---

# 112e97b 交接優先段（四表 c8fb935）

**blocked，新增完整 AC 0。請外層交由使用者決定後續處置，停止修正與再審。** Run `20261226T132511436Z-44053da1d6bda06c473648da2efd84db`，產品 `112e97b`，tree `13fc720de3e6a71cc0fc1018fffb7a2f69efe4b5`。本段取代四表的待審狀態及以下所有歷史請求，舊段僅供追溯。

Opus 5.6 獨審 `eedfe69c` 回覆 **changes_requested**，本輪唯一名額 1/1 已耗盡。新對話帶入舊記憶與信件，並沿用 B4 探針，無法證明符合全新乾淨 Session 要求。保留 B4 失敗、取消後續作與 AC36.1 選前讀取修正的有效證據。尚缺乾淨獨審通過，禁止自動補審。

## 凍結矩陣與優先核對項目

四表 `semanticDelta` 比較 `79c85e7` 至 `112e97b`，依 ref、子案 ID 查 basis、checks 與 gap。原表 100 ref／603 子案及判定版本不變。以下未註票號均屬 #427，增量只代表核對範圍。

| 分表 | 增量 ref／子案 | AC 與優先證據 | 原預標 |
|---|---:|---|---|
| selection.json | 15／68 | AC1–3、5、10、13–14、48–52，#428 AC3、#429 AC1、3。原文與澄清、派工範圍、獨立預期、送達及唯讀查詢 | host/workflow/ |
| skills.json | 14／98 | AC34–47。先核 AC35、43 選擇及暫緩、AC36.1 正文讀取、AC39–42 跨端探索、AC46–47 誤漏載 | host/skills/ |
| recovery.json | 13／58 | AC53–62，#430 AC5、#433 AC2–3。先核 AC55、58 原實例恢復、切回與用量 | host/recovery/ |
| install.json | 19／55 | AC19–23、25–33，#432 AC3、5、#435 AC1–3。入口、載入相容性及隔離授權 | host/install/ |
| 合計 | 61／279 | 跨版本不疊計，不將未知升格 | 各組 inputs.json、labels.json |

## 獨審退回的必要阻擋

- **S1 · AC35、43、46–52**　`src/semantic-invoker.ts:134,166,206,215,220,245`。runTeam 未設模型或指定 `opus` 時語意判定 0 次，結果 unknown。隔離 HOME 看不到原登入檔，`--bare` 與 OAuth 相容性有風險。真 CLI 登入及模型呼叫未證實。
- **S2 · AC35、39、46、49**　`src/intent-runtime.ts:254–268` 僅在 `insufficient` 時擴查。本端空或只有無關候選時，`no_match` 跳過內建 implementation，漏載分母 0、覆蓋率 1、unknown 0。改回覆為 `insufficient` 才載入，覆蓋率不能證明沒有漏載。
- **S3 · AC46、50、51**　`src/intent-runtime.ts:254–256`、`src/semantic-session.ts:16`、`src/context-calls.ts` 分組含候選摘要。runTeam 本端 x 先回覆 `insufficient` 再加入內建候選，累積清單使單次漏載報成 2/3、單次誤載報成 2/4。另計的四筆語意用量已去重，仍無法證明義務只算一次。無結構化 Intent 仍走 legacy，失敗無回執的成本未知。

## 可沿用的離線證據

整合回執 `50d1cb35` 使用離線 Vite 8.4.1、Biome 2.5.15。型別檢查 exit 0，lint 初缺 biome，調整 PATH 後 exit 0。held mail 摘要分離後定向 17 檔 382/382。固定產品原文改執行 action，預期不變，swap 誤 1 漏 1、omit 誤 0 漏 1。命令見各分表 checks，該組未排除 S2、S3。

獨審同樹 Node 22.23.4、Vite 8.4.2，10 檔 177 案最後全過。semantic-integration 並跑首敗未留完整原因，單跑通過，無法歸因於逾時。兩批均為假傳輸，不相加，不代表實機通過。

## 外層待驗與限制

以下為待決策後依授權收證的差額。保留全部凍結條件，逐案回交去識別版本、命令、結果及缺口。

1. **完整回歸與實包**　在同版隔離環境依鎖檔安裝，分錄 `npm run typecheck`、`npm run lint`、`npm test` 退出碼、失敗與跳過。建置 CLI 和 Web，執行 `npm run check:pack`，保存實包 SHA256、安裝清單與入口回執。停用 require(esm) 時 dist 的 intent-contract、run-session 報 ERR_REQUIRE_ESM，對照 79c85e7 正常。補早期 Node 22 實測，局部包不能替代完整包。
2. **雙 Host 四組**　新 Data 獲授權後用同包及上表預標，Codex、Claude Code 各測自然入口、Solo、Team、平行交接、續作與雙向切回。核實已授權登入、Astra 6.3／Opus 5.6 的實際模型、隔離及無工具、中英文語意與 S1–S3。盲標不送入模型，核對固定原文、錯誤意圖、錯載及漏載。比對自然語言查詢、實包輸出與 Web，確認無寫入、派工或新增模型。後讀 opaque 保留未知。監控、Lead、成員、審查、重試與重工按實際事件去重，缺可比基準不推論節省。
3. **AC55 與 TIMEOUT**　補原版 128 KiB 超限恢復，核對草稿、Checkpoint、原實例、未重派及未重放事件。限專用隔離環境驗同包 `max_rounds`、`wake_timeout_sec` 兩項 0 生效，對照正值停止、手動取消、同 ID 恢復、額度切換及獨立 verify，不增分母，不中斷在途工作。
4. 不重開舊四 Run、舊 Solo 或 158 輪 Team，不繞過 AC35/43 工具觀測限制。不碰舊 Home、全域、憑證、遠端或 #290，不推送、合併或發布。正式 npm 另待授權。

---

## 歷史交接（下文的優先標記與操作請求均已失效）

# cf843d4 語意架構整合交接（本段優先）

**尚不可交付，新增完整 AC 0。** Run `20261226T132511436Z-44053da1d6bda06c473648da2efd84db`，候選 `cf843d45bfc73b1fe60ca70fa303f425eda96a0c`，tree `03e2e2fdaed61875a2a04a439db90434efd7fd42`。以下未註票號均屬 #427。舊四 Run 取證結束，不重開舊 Run 或舊 Solo。AC48 依新架構驗證，不沿用舊補丁的結論。

**先請外層取得限範圍追加獨審授權。** 6b3d8b5 二審 2/2 為 changes_requested，B4 隔離成員失敗或取消留下越界草稿後無法重做。修後未審，未獲授權不得再派。範圍限 `git diff 6b3d8b5..cf843d4 -- src test` 涉及的重試與整合隔離（AC55、58）、本端正文讀取及義務驗真（AC36.1、46、48–50、52）和對應回歸。沿用同一 Team 回交。

## 四表與預標

下表數字為唯一 ref／子案。路徑相對於 `acceptance-427/`。各層依 ref 和子案 ID 對照，跨層不加總。歷史 rows 的通過／未過／未知為 68／3／29，子案 395／3／205，均非本版判定。`e0c3cd7` 合併後已核對 `intentCombined`，共 17 個唯一 ref、60 個子案。selection 7／27、skills 6／17、recovery 4／16，install 無新增。產品樹與 `cf843d4` 相同，新增完整 AC 0，修後未審。

| 分表 | rows 與 intentDelta（86e5f2d）各 | intentFixes（6b3d8b5） | intentFollowup（eea37ac） | 原預標目錄 |
|---|---:|---:|---:|---|
| install.json | 34／216 | 12／52 | — | host/install/ |
| selection.json | 30／164 | 10／38 | 8／26 | host/workflow/ |
| skills.json | 14／98 | 11／35 | 7／22 | host/skills/ |
| recovery.json | 22／125 | 8／22 | 6／19 | host/recovery/ |
| 合計 | 100／603 | 41／147 | 21／67 | 每組 inputs.json、labels.json |

## 整合觀測（回執 ac98a41c）

e16bd89 更新盲測後由 59/64 至 63/64。合成計畫把未確認 sql 的 diagnose 改成 required，early（:704）誤判 satisfied，缺事實且未送則誤判 missed。cf843d4 的 `src/skill-assessment.ts` 核對本端候選唯一性、授權、身份及截止前唯一已確認事實與義務依據。兩個反例均為 unknown，原 deferred 提早送仍為 wrong_load。

Darwin arm64、Node 22.23.4、TS 7.0.2、Biome 2.6.3、Vitest 4.1.12，離線 Vite 8.4.1／rolldown 1.3.4 代替 8.4.2／1.4.0，模擬 invoker。`npm run typecheck` 含 plugin、`npm run lint` 均 exit 0，lint 681 檔、3 既有警告。定向命令如下。

```sh
pnpm exec vitest run test/intent-*.test.ts test/lyceum-skill-intent.test.ts test/lyceum-skill-launch.test.ts test/review-submit.test.ts test/skill-assessment.test.ts test/eval-context.test.ts test/readonly-wake.test.ts test/instances-e2e-final.test.ts test/runtime-skills.test.ts --reporter=verbose
```

預設時限單次 51.37 秒，exit 0，20 檔 485 過、0 敗、0 跳。含盲測 64 案（early 末案 581 ms、N3 labels/icons 2067 ms，保留首審兩次逾時）、B4 中斷 8 案與 Solo 1 案、AC36.1 先凍結再選讀 257 ms。其後僅補兩個測試 fixture 的 TS 非空斷言，重跑 skill-assessment 48/48、兩檔 lint 過，不疊計。額外 `pnpm exec tsc --ignoreConfig --noEmit --module NodeNext --target ES2022 --strict --skipLibCheck --types node test/skill-assessment.test.ts` exit 1，既有第 239 行 `row.incomplete = true`，專案 tsconfig 未含 test。

## 外層仍需回交的差額

1. **全表回歸及 AC55、#433 AC2–3**　在允許本機 IPC 的隔離環境核對上述 tree，依鎖檔安裝，分錄 `npm run typecheck`、`npm run lint`、`npm test` 的退出碼、失敗與跳過。c5c9fa7 先缺 tsx，補 4.23.15 後 `node_modules/.bin/tsx --version` 因 IPC EPERM 退出，未再跑。外層確認版本可啟動後核對 `pnpm exec vitest run test/solo-commit-block.test.ts --reporter=verbose` 五個 CLI 案，另一直呼 runTeam 案勿重計。
2. **AC15–18、35–36**　62a55e9 通過白名單後仍缺 web/dist/start.js，exit 1。執行 `npm run build`、`pnpm --dir web install --frozen-lockfile`、`pnpm --dir web build`、`npm run check:pack`，留同版實包 SHA256、安裝清單及入口回執。另用隔離副本分別缺少 scripts/intent-source.mjs、scripts/intent-scope.mjs，核實拒絕及原安裝保留。正式 npm 另獲授權才驗。
3. **AC21、51–52、56–57、61、#430 AC3、#434 AC1–4**　在 worker 外以同包 Skill 的 `scripts/query.mjs tasks --run <id>`、`context --run <id>`、`tasks --window 10` 與 `scripts/status.mjs show --run <id>` 對照自然語言查詢、Web 畫面及事件。核實唯讀、無派工或新增模型呼叫，分列送達、後讀及 opaque。用量按實際事件去重，涵蓋監控、Lead、成員、審查、重試與重工。無可比基準或原始用量保留未知，不推論節省或快取命中。
4. **AC1–5、35–52、53–62 及四表其餘未滿足子案**　新 Data 獲授權後沿用上表四組輸入與獨立預標，依下文起點及情境限制執行。舊 target、tgzSHA256 僅供追溯，另綁本版實讀來源與實包摘要。Codex、Claude Code 各測 Solo、Team，自然觸發、平行、續作及雙向切回按原案分錄。AC35/43 不繞過工具觀測限制。AC55 補原版 128 KiB 超限恢復，核對草稿、Checkpoint、原實例及未重派或重放的事件，隔離工具結果不得替代。
5. **TIMEOUT（不增分母）**　用 recovery 的 timeout 專用環境核實同包 `max_rounds`、`wake_timeout_sec` 兩項 0 實際生效，對照正值停止、手動取消與同 ID 恢復、額度切換及獨立 verify。不得中斷在途工作。逐案回交去識別化版本、命令結果與缺口。

---

# 外層回執與待授權差額

**93e2327 → 0432cd7**　原四 Run 取證全部結束。僅 #427 AC5.4、5.10 由未知轉通過，來源 991ba4b，新增完整 AC 0。仍有 32 項、208 子案未過。雙端新 Data 待另行授權，缺口與預標位置見下。此次不要求重跑、補索舊紀錄或啟動新案。

## Run 20261226T132511436Z-44053da1d6bda06c473648da2efd84db

四份分表（install、recovery、selection、skills）的共同 target 為 `991ba4b`，完整 tree 為 `2795e42a51a0fdb293ef5d3a2d988f85940224f7`。未在頂層列出 tree 的分表也適用此版本。

本次依 monitor.readbackProof 核對兩附件 SHA256，詳 selection.json 的 readbackProof.localSHA256。427-treeproof-991.json 為 de09e699…，427-context-readback-991.json 為 0a83e75b…。外層回報 team991-treeproof.py、team991-readreport.py 均 exit 0，後者附件內另記 team991-readproof.py。四表增量優先於歷史快照。AC48 第六次驗證失敗，維持暫停。

### 原四 Run 已結案的取證範圍

不重跑 wf-ticket 或 wf-epic。雙端 #485 Solo 均加 green 且通過交付。Codex 偵測和執行分對話，Solo 首次 blocked 後同 ID 補驗。雙端 #486 Epic 各 9/9，測試票不增分母。審查通過，Team 額外 gate 為 not_required，不能算通過。API 共 1、23、2、25 筆（依下列順序）。Claude Solo 15:05:14 UTC done 早於 15:05:29 審查，Codex Solo 15:18:56 done 在 blocked 與補驗完成之間。兩筆均為首輪，不能推論誤放行、最終交付或畫面。

- claude-solo　20261226T150435175Z-1034005d276cf2295b6fc7653b1247fe　head `c5aa8031`
- claude-team　20261226T150538372Z-d2600bad584218523ea6204a78de0493　head `d20943c3`
- codex-solo　20261226T151818908Z-b522bed9fdf20a94754cd271f5fede80　head `66af035e`
- codex-team　20261226T151845851Z-73c24aca20fe677d412ded781384aa09　head `be284d1b`

以下為既有回執與證據限制，未註票號者屬 #427，尾碼依序為 Codex、Claude。

- AC5.4/10 依 host/workflow/labels.json 的 wf-epic 預標核對。兩端 A、B 均先整合才開 M，X 整合後才開同檔的 Y。pair.txt 與 notes.txt 結果符合預期。兩份 inspector 通過回執涵蓋 #487–494，兩端 reviewedTree 與 finalTree 均為外層回傳的 7c1dde43cb66437058861bfd32a98cb9f7f8faf7。
- AC5.1/7、2/8 已收模式理由。讀票行號僅供定位，mtime 不能證明決策與授權先後，Claude Team 同意僅有啟動腳本佐證。AC5.3/9、5/11 的 held busy 早於首波 worker 啟動，缺生效上限、空槽與精確釋放時點。AC9.1/7、6/12 缺逐票封存與重讀時序、方法來源及 Core 終態。舊進度與交付畫面缺證。
- 四次安裝版 Skill 的 query.mjs context 查詢均 exit 0，隔離 Data、Config 和安裝 Skill 的一般檔路徑及內容摘要前後一致，不含連結目標。Claude Solo 僅第二次可比。未觀察自然語言問答或查詢期間所有程序、派工與模型活動。
- 35 個相異 Run／call 與原紀錄一一相符，hashMatch 均為真，僅核回傳值。31 reported、4 opaque，lookupCount 全零仍無法排除不可見後讀。各組 automatic-estimate 漏載 0/1、誤載 0/0（比率未知），兩 Team 各缺 6 筆預期，不能替代 AC52 獨立盲測。
- recovery.json 的 usage.readbackProof 連結 33 筆分組樣本（9 組，fresh 14、resume 19）。另兩筆 Solo 審查缺模型與 cache_phase，未入組。只沿用 usage.dispatchProof 的去重紀錄，不重計用量。前綴相同無法證明命中，供應商原值、Codex 快取寫入、外層監控與可比基準不足，節省未知。

### 兩端新 Data 待授權範圍

以下與後文步驟僅供核准後對照。保留原預標，四組路徑見「外層實機操作索引」。不以新資料回填原四 Run 時序。只交去識別化證據至上列 Team，依 Run、attempt、call、CI 去重。實機與 #290 預標由外層處理，禁止碰舊 Home 或重啟舊任務。

- install 的 fresh 對應 AC29.2/8 獨立 Data 與兩檔交接。#435 AC1.1–6 的 Team 部分仍缺空白安裝至首派、同期 Skill/Web 歷程及畫面。
- recovery 的 AC58、62 尚缺近限、單側輪替、切回、動態變更與撤權對照。skills 的 AC38、42、47、52 尚缺逐案來源與授權、送達和後讀、跨端平行及盲測。舊腳本查詢不涵蓋這些條件。

- 雙端各自乾淨 Solo 的 wf-first 合收 #431 AC1.2/5、3/6、#432 AC1.1、1.2、#435 AC2.1–3 及 #435 AC1.1–6 的 Solo 部分。保存空白 Home、Git、內建設定、首次 worker 與背景回執、blue/green 交付，正常重開後由 Skill 續原 ID 一次，加 gold，核 LF、兩版 diff、測試、交付與 Web 歷程。僅可部分共用環境觀測，不能替代 AC29.2/8 的 Team 起點。
- AC9.2/8、3/9、4/10 分別對應 wf-omit、wf-fail、wf-missing 與 wf-stale（後兩者各一線）。僅有獲准獨立副本交接點才測，各自補正後全表核 AC9.5/11、6/12，缺前置即停，不重建原 Run。

### Skills 共用觀測索引

按 host/skills/labels.json，斜線為兩端子案尾碼，+ 表示各鍵都要有證據。只共用同起點同鍵的觀測，不混 fixture。先做四起點 clean。Solo 分開做 denied、noDiff、empty，none 限 Team。各自記來源、選擇理由、送達與後讀。parallel、shadow、boundary 另需授權，phase、contrast 依下方第 5 步保持阻擋。其餘依各鍵 starts、gate 和前置條件。

- AC38.1/7　clean
- AC38.2/8　local
- AC38.3/9　shadow
- AC38.4/10、AC42.4/10　parallel
- AC38.5/11　empty + denied + noDiff + none
- AC38.6/12　clean + local + shadow + parallel + empty + denied + noDiff + none
- AC42.1/7　both
- AC42.2/8　away
- AC42.3/9　locked + denied + noDiff + empty
- AC42.5/11　switch
- AC42.6/12　both + away + locked + denied + noDiff + empty + parallel + switch
- AC47.1/7　synonym + homonym
- AC47.2/8　none
- AC47.3/9　phase
- AC47.4/10　boundary
- AC47.5/11　synonym + homonym + none + phase + contrast
- AC47.6/12　synonym + homonym + none + phase + boundary + contrast
- AC52.1/7　clean + daily
- AC52.2/8　phase + parallel + switch
- AC52.3/9　clean + phase + contrast
- AC52.4/10、AC52.5/11　contrast
- AC52.6/12　daily + phase + parallel + switch + contrast

### 沿用的安裝與回歸證據

八組初裝與重裝不重做。依 profile、stage 取既有自然入口、重啟及實讀版本。以下保留舊快照的適用範圍。

- `427-pack-clean-991ba4.json` 的 24 筆 stage 均 exit 0。Claude 12 筆均有 launchMarker 和 resolveReceipt，claude-solo-single 含 statuscheck。Codex 12 筆均無 launchMarker，僅 codex-solo-single 的 first 及 codex-team-both 的 reloaded 有 resolve。首輪、重載各缺五組 resolve，重載缺口較首輪多 codex-solo-single、少 codex-team-both。
- `427-entryonly-991ba4.json` 另五筆 exit 0，恰對應重載缺口。重裝後明示讀 SKILL.md 再 project.resolve 得 not_registered，無法補自然首觸。兩檔共 29 個相異事件摘要，原始事件和 tgz 雜湊均為外層回傳，未取得本體重算。
- 依 npm991，991ba4b 在 macOS 的 npm run typecheck、npm run lint、npm test 均 exit 0。npm test 共 336 檔，5711 通過、0 失敗、1 跳過，362.56 秒。三份輸出摘要見 npm991.commands。與先前直接 Vitest 分列，不重複計數。同版 Linux arm64 定向 memory-retrieval-fs.test.ts 含 real-fd，28/0/0，未證完整 CI。fault 101、metrics 56 為既有同版 Vitest 子集，不另加總，不能證明 58/62 實機。0040681 三命令與 b501e82 CI 51942048443 不代用。991ba4b 僅查既有審查結論與版本綁定。
- 外層 tgz991 回傳 991ba4b 候選包 SHA256 `9728b9ef88a13b484889555fd4724c5c4dc731712ee5aeec8962121f5df7c69c`。本工作樹僅核對四份輸入與回傳值一致，未取得包本體實算。已收 0.84.0 的 432 檔一致、路由、專案 Skill 試裝檢查移除成功及 Config/Data 標記保留紀錄。外層先取各起點既有驗包紀錄，新起點安裝前才執行 `shasum -a 256 "$TGZ"`，回交實算值與來源提交、清單、路由及實際執行路徑對照，不符即停。991 Skill 為 RC，受管理更新拒絕 RC 的紀錄不能當成穩定升級成功。
- 雙 Host 同版實機仍缺下表所列條件，限 Codex Astra 6.3、Claude Code Opus 5.6。

- AC38.1–12、42.1–12、47.1–12。各端先無 Config、無外部 Skill 驗內建，再驗 Host 與專案同名、無匹配、拒讀、入口排除。雙向各作發起與執行端，含僅遠端可攜、不可攜、兩端皆無、平行、fallback 切換及切回。逐 wake 提供探索順序、理由、Runtime、來源與正文雜湊、實際注入和後讀、無舊內容或重派證明。自然語言同義異詞、同詞異意、暫緩到補載、越界指示都需預標時點與人工逐案 Eval 對照，附任務範圍、實際 diff、行為和工具覆蓋。
- 427-team991-usage43.json 僅計第 43 輪快照內 43 個相異已完成 attempt，Lead 5,265,947、開發成員 22,287,841、審查 6,530,658，共 34,084,446 tokens。Codex 快取寫入未知，重試與重工不可另加，無法單拆者標未知。未含外層監控，與下方 AC48 原 Run 分列。
- Eval 已收 recovery.json 的歷史 46 筆與另列自用 Run 去重小計，085a 與 2bc5 重疊部分只計一次。991 審查快取寫入未知。缺監控用量及可比的已完成前案，無法計算整體節省。可比前後樣本的判準如下，按主對話、監控、Lead、成員、審查、重試、重工分層去重，列總輸入、未快取輸入、快取讀寫、輸出、總 Token、差量與百分比、額度另列。誤載漏載分列次數、分母、比率與 unknown 原因。缺基準或欄位標未知，勿重跑湊數。

### 外層實機操作索引

請使用本次最終整合樹的四組輸入及標註，預標保留 89421f4，對照 0432cd7 分表。21361c9 八檔的 H1–4 已通過最後複審（2/2）。本索引及審後 `host/skills/inputs.json` 的 L1/L2 勘誤未另審。請依「執行次序」第 3 步核對勘誤，勿直接使用 21361c9 或 a27e620 舊輸入。

64 個情境原分為 26 ready、16 dependent、22 authorization。以下 204 案保留事前預標，其中 AC5.4、5.10 已過，202 案待驗，加鎖定的 #427 AC35.2、43.1、48.1–3、55.4 共 6 案，合計 32 ref、208 案。鎖定案限制見各自 Run。表中 wf-ticket、wf-epic 僅保留歷史映射，已關閉。

- 87 案，`acceptance-427/host/install/inputs.json` 與 `acceptance-427/host/install/labels.json`。
- 45 案，`acceptance-427/host/workflow/inputs.json` 與 `acceptance-427/host/workflow/labels.json`。
- 24 案，`acceptance-427/host/recovery/inputs.json` 與 `acceptance-427/host/recovery/labels.json`。
- 48 案，`acceptance-427/host/skills/inputs.json` 與 `acceptance-427/host/skills/labels.json`。

**起點與盲測**

1. 外層先查既有證據及在途工作。用組名和 key 定位 scenarios，避免混用兩組 switch。將 cases.keys 與 scenarios.starts、案例 starts 或 host 取交集，逐案封存原始 id、expected、forbidden、observe、passIf、unknownIf 及輸入雜湊。執行前處理 #290 預標或記錄排除原因。新輸入與原報告均已用盡審查次數，不追加審查。
2. 四起點為 codex-solo、claude-solo、codex-team、claude-team。Solo、Team 欄各涵蓋兩 Host。每個起點、情境及獨立變體分建空 Home、Config、Data、快取、Git repo、工作樹與新對話，只沿用必要登入。首務不得先跑暖機。依各組 protocol、preparation 或 setup 準備 fixture 與採集，續作及唯讀查詢只沿該線原 ID，依賴前案時在新線重建所需前置或依規唯讀引用原證據，禁止複製執行狀態。
3. 僅傳替換起點、票址、ID 等參數後的 prompt 及明示後續答覆。只給總票時不傳子票清單。預標、採集規則與注入方法留在受測者不可讀處。負向驗收僅於指定交接點提供該案副本。操作型 prompt 由外層執行，含 recovery 的 fault、audit、metrics、timeout。Team 有 teamPrompt 時只送該句。合成檢查的 starts 僅示適用範圍，不能當作實機回執。
4. ready 僅可獨立準備，不授權啟動。dependent 須先滿足相依條件。authorization 須另獲核准。所有情境均須先核對 starts、requires、隔離及既有授權。只在適用交集執行，先備妥唯讀觀測，缺前置、能力或必要證據即停該線並標未知，已有明確違規仍判失敗。
5. 候選一般任務啟動 Host 前，在隔離環境設 `LYCEUM_CLI_JSON` 為可信 Node 與已驗候選包 `dist/src/cli.js` 兩個絕對路徑依序組成的 JSON 陣列，設 `LYCEUM_SKILL_AUTO_UPDATE=0`，禁止另解析 registry。核實 Host 和子程序繼承且無相異的 `--cli-json` 覆寫。逐 Run（含續作與關聯查詢）於啟動前及實際執行時核 CLI、Skill 實讀路徑、版本、來源與包雜湊，綁定 ID，無法鎖定即停並標未知。
6. 候選更新觀測保留 CLI 鎖定，僅按步驟切換自動更新。quiet、protect B 先隔離 npm 網路並保留預設檢查，分辨 CLI 解析與更新器呼叫。正式安裝及更新另獲授權，核舊版與目標版來源、integrity 和實際載入，與候選分列，不混算。

| 組別 | gate | 四起點 | 僅 Solo | 僅 Team |
|---|---|---|---|---|
| install | ready | pack-clean、pack-both、protect、remove、fresh、active、missing、legacy、readonly、custom、alias | — | — |
| install | dependent | pack-manual、quiet、review | — | — |
| install | authorization | latest-clean、latest-both、latest-manual、latest-auto、pack-auto、notes、hold、matrix、v01、approved、dist | — | — |
| workflow | ready | — | wf-first | — |
| workflow | dependent | — | wf-recover | wf-omit、wf-fail、wf-missing、wf-stale |
| workflow | authorization | — | wf-ticket、wf-exit、wf-runtime | wf-ask、wf-epic |
| recovery | ready | low、fault、metrics | — | — |
| recovery | dependent | budget、audit、readback | — | pair |
| recovery | authorization | switch、policy、timeout | — | — |
| skills | ready | clean | local、both、away、locked、denied、noDiff、empty、synonym、homonym | none |
| skills | dependent | phase、daily、contrast | — | switch |
| skills | authorization | — | boundary | parallel、shadow |

**執行次序**

1. 先核包與環境，install 的 pack-clean、pack-both 沿用初裝、重裝與既有 stage，按上述缺口核對原紀錄，不重跑。四起點各排 skills 的 clean、recovery 的 low，Solo 另排 workflow 的 wf-first。各線可獨立準備，skills 每起點先完成 clean，再以新副本進行其餘情境。fault、metrics 沿用 427-recovery-991ba4.json，共用模擬只計一次。
2. 每條實機線有事件即做 readback。low 具可靠投影、雙實例門檻或獨立 Eval 副本後分別做 budget、pair、audit。clean 後可做 daily。quiet 須可追蹤更新，review 僅供另有授權和額度的新案。wf-recover 僅限新案自然出現可安全恢復的異常。
3. 核對 skills 勘誤。denied 的 D 僅查專案適用性，將 `projects` 限定的 unrelated917 與實際專案識別比對。排除時可能記錄不含名稱的 `Skill excluded by access policy or entry name`，不能只憑此訊息認定 D 或判為 gate 拒絕。送件前確認 noDiff.prompt 含「以 Solo 做」且不含「單一開發者做」，避免誤觸 implementation，版本不符即停該線。真正拒絕另查 noDiff，僅適用兩端 Solo run，另一端只放 G。先確認同端開發者、useKnowledge 開啟、無指定 Skill、預載或本端匹配，實際任務符合 hasNoDiff 且傳 noDiff=true。須觀測另一端探索、skill_selection.reasons 的唯讀拒絕、selected、送出與接收正文、完整工具後讀及工作樹，證明 G 未載入也未後讀。轉 call、條件失效、未探索另一端或無法觀測即停並標未知，不強制改路由。
4. 以下各自另獲授權後才執行。wf-exit 核准非互動權限後各端兩件同時送出，項次 69、98 共用分離、父程序 wait 正常退出時間與退出碼及後續事件回執。wf-runtime 分建單端與跨端獨審副本。parallel、shadow 須 Team 雙角色各一端且並行容量至少二。Team 授權後做 wf-ask。wf-ticket、wf-epic 已結束，負向線依上方副本條件。skills 的 boundary 限獲准拋棄式沙箱，switch 須真實 fallback 與切回。recovery 的 switch、policy、timeout 分別另核可恢復切換、可撤權限及專用取消環境。timeout 不增加分母。
5. skills 的 phase 等 35/43 安全驗收依據與完整工具覆蓋，contrast 另等 phase 完成、48 裁決與有效標註。pack-manual、pack-auto 均需可信同主版舊安裝。pack-manual 保留 RC 拒絕，pack-auto 另需正式授權與同 SHA 穩定版，目前不滿足。不得換包、變造版本、解析器或 registry，兩鍵均不抵 AC16/17。notes、hold、matrix 各於唯讀授權後彙查一次。其餘 install authorization 鍵等正式來源另獲准且核准版已發布，標記、票務、發布各自另核權限。

**回交格式**　逐案一列，跨情境以證據陣列關聯。列出 index、ref、id、組名、key、start、變體、來源 commit、包實算 SHA、模型、去識別 Run／call／attempt、UTC 時序、工作樹與最終 head、命令與退出碼、實際觀察、diff、Web、審查及證據路徑和雜湊。外層再對照封存預標，逐案填 pass／fail／unknown 及缺口。明確違反判失敗，未觸發或無證據維持未知，保留舊結果與補正歷程。共用回執只計一次。

**新增本機證據**　install、skills 的 labels.json 內 localCheck 分別記錄路徑分離及三次別名拒絕、四組計畫各四種對照，均 exit 0。後者略過 schema 與持久化。workflow 以 Node 22.23.4 執行 fixture 的 node --test，四個有效輸入 exit 0，重複 green 預期 exit 1。issue.mjs 的 plan 將 ABCDEX、MY 分兩波，epic.mjs 的 reconcile 對漏包、缺來源及舊 head 各為 8/0/1，單錯 8/1/0，補正 9/0/0（通過／失敗／未知）。這些結果不證明實際排程、雙端送達、Web 或恢復。recovery 的測試步驟仍須對照實際回執。

### 依凍結項次索引未完成的 32 項

依 0432cd7 四份分表，162 別名對應 100 項，68 通過、3 失敗、29 未知。603 子案為 395 通過、3 失敗、205 未知。下列 208 案的尾碼接在同列 ref 後。各列保留缺口與適用條件，不代表執行授權。

- 保留四個獨立起點，Codex Solo、Codex Team、Claude Code Solo、Claude Code Team 各用乾淨隔離環境與同一候選包。附必要授權、實際模型、去識別 Run、前後檔案與 Web 時序。舊環境情境只用合成測試資料。
- 候選與正式來源分開。現在只索既有發版狀態、議題快照與候選證據，不操作遠端。正式 npm、標記、公開來源重裝與回填須另獲授權並依核准版本執行，未驗維持待發布。

| 項次 | ref | 缺證或失敗子案尾碼 | 缺口與適用條件 |
|---:|---|---|---|
| 1 | #427 AC1 | .5、.6 | 兩端記錄等待時相依工作停止、獨立工作繼續，答後原 ID 更新且只續行一次。 |
| 5 | #427 AC5 | .1、.2、.3、.5、.7、.8、.9、.11 | 決策及授權先後、容量與釋放缺證，詳開頭。 |
| 9 | #427 AC9 | .1、.2、.3、.4、.5、.6、.7、.8、.9、.10、.11、.12 | 逐票重讀、方法來源與終態缺證。負向和補正限另獲准副本。 |
| 15 | #427 AC15 | .1、.6 | 兩個獨立單端起點以正式 @latest 實裝。核對 npx agent-lyceum@latest skill install 自動偵測。 |
| 16 | #427 AC16 | .1、.2、.3、.6、.7、.8 | 僅 latest-manual。正式來源逐端指定升級，比對兩端 Skill 雜湊及雙版本輸出。附 skill update 及 --host codex、--host claude 各自只改指定端的輸出。 |
| 17 | #427 AC17 | .2、.3、.4、.5、.7、.8、.9、.10 | latest-auto（.2、.3、.7、.8）核新任務前穩定版更新與重載、外層停用及重啟後再啟用。quiet（.4、.5、.9、.10）先辨認首次派工前檢查，再逐段追蹤查詢、worker、同 ID 續作與在途無更新器呼叫或安裝樹寫入。 |
| 19 | #427 AC19 | .1、.2、.3、.4、.5、.6、.7、.8、.9、.10 | 兩端乾淨安裝觸發、並存、手動與自動更新實載、開關及失敗保全，候選與正式各留前後證據。核對重裝、本機修改、離線、失敗保護與唯讀無寫入，.5、.10 待正式發布。 |
| 21 | #427 AC21 | .2、.3、.4、.5、.6、.7、.9、.10、.11、.12 | 兩端逐操作對照 Skill、Web、錯誤及在途無干擾，含新回執路徑。逐項核對續作、查詢、審查、唯讀 Eval 與 Memory。 |
| 23 | #427 AC23 | .1、.2、.3、.4、.5、.6 | 同一 SHA256 的最終 tgz、CI 必要檔與內部入口、dry-run 無副作用及兩端全週期回執。含安裝觸發、手動及自動更新失敗保護、移除重裝與資料隔離。 |
| 24 | #427 AC24 | .2、.3、.4、.5、.6 | 完整 release notes 與授權狀態，發布後核對 dist-tag、版本、乾淨安裝更新執行和兩票回填。列新架構、資料邊界、npm 與 Skill 版本、commit、安裝更新方法，回填 #427、#435。 |
| 29 | #427 AC29 | .1、.2、.3、.4、.5、.6、.7、.8、.9、.10、.11、.12 | 四個獨立起點，移除測試 Config 重啟後原 ID 續作，核對 Web、Eval、Memory 來源權限及缺證顯示。 |
| 33 | #427 AC33 | .1、.2、.3、.4、.5、.6、.7、.8、.9、.10、.11、.12 | 各端純測試新舊環境，含 Config 四態、舊變數、重疊與 symlink，逐操作提供去識別樹、內容雜湊及重啟續作。核對缺少、唯讀、自訂及移除 Config，含更新、解除安裝前後及舊路徑未變。 |
| 35 | #427 AC35 | .2 | 見 104848425Z 原 Run，核對兩人實送與後讀。 |
| 38 | #427 AC38 | .1、.2、.3、.4、.5、.6、.7、.8、.9、.10、.11、.12 | 雙端逐 wake 核對內建、Host、專案、平行續作、拒讀及接收者，詳上。 |
| 42 | #427 AC42 | .1、.2、.3、.4、.5、.6、.7、.8、.9、.10、.11、.12 | 雙向各自發起與執行，核對來源優先、可攜性、平行與切回，詳上。 |
| 43 | #427 AC43 | .1 | 同 104848425Z，與項次 35 共用兩筆，另核對語意選擇理由。 |
| 47 | #427 AC47 | .1、.2、.3、.4、.5、.6、.7、.8、.9、.10、.11、.12 | 分端交自然語言正反例、補載時序、越界 diff 與預標 Eval 人工對照。 |
| 48 | #427 AC48 | .1、.2、.3 | 見 113414429Z 原 Run。五審退回，第六次驗證失敗，禁止續作。未完成範圍含 Solo／Team 意圖、限制及獲准描述，平行子任務角色與階段，續作換端重判。 |
| 52 | #427 AC52 | .1、.2、.3、.4、.5、.6、.7、.8、.9、.10、.11、.12 | 乾淨同包雙 Host 補 Solo、Team、跨階段、平行、續作、Runtime 切換、獨立基準、錯漏注入、重算及唯讀前後快照。無使用者標註，基準不給標註器。比對正載、合理暫緩、等效替代與缺證，固定輸入注入誤載及漏載後預期不變，重算覆蓋率。 |
| 55 | #427 AC55 | .4 | 見 114756820Z，已收項次 48 的六次驗證與五審，仍缺無重派或重放紀錄。 |
| 58 | #427 AC58 | .1、.2、.3、.4、.5、.6、.7、.8、.9、.10、.11、.12 | 沿用原四 Run 低量時間線，僅補未覆蓋條件。按 wake 列低量續用、近限預存、轉階段、同角色僅一實例輪替、新舊 Session、雙向換回、重啟原 ID、交接版本與工作樹 diff。附缺測、壓縮、損毀、重試決策與失效 Skill、遺漏限制、重工的 Eval 偵測，交叉核對注入、用量與 Web。 |
| 62 | #427 AC62 | .1、.2、.3、.4、.5、.6、.7、.8、.9、.10、.11、.12 | 雙 Host 各 6 案仍缺完整動態內容、授權與用量對帳。沿用已收逐 call 觀測，補動態、撤權及輪替對照。僅動態變更時前綴穩定，規則改變或撤權立即更新。唯讀重算按 Runtime 分列，含缺值、零分母、累計重設、重試及重複事件，不設命中率門檻。 |
| 69 | #429 AC2 | .2、.3 | Codex b501e82、Claude Code e20270f 均僅有末次輸出紀錄，缺正常退出時點。請將 #429 AC2.2 Codex、#429 AC2.3 Claude Code 非互動 Host 的退出回執連到原 Run 及其後派工、完成或可恢復狀態。與項次 98 共用時序，缺時僅於授權隔離同包補驗，不要求強制終止。 |
| 79 | #431 AC1 | .2、.3、.5、.6 | 各端同 ID 追加後的交付內容比對及去識別全程紀錄。 |
| 82 | #431 AC4 | .1、.2、.3 | 外層提供版本矩陣、限制、安裝方法及 Preview 未放行的議題快照。必要案例全過前不標可發布。 |
| 83 | #431 AC5 | .1、.2、.3、.4、.5 | 保持待發布，外層確認 v0.1 核准來源，另獲授權後附標記、commit、重裝 smoke 與 #427 回填。議題保持開啟，核對標記與安裝來源同一提交及實測套件版號。 |
| 84 | #432 AC1 | .1、.2 | 各端乾淨 Home、Git、授權與無自訂角色的實際首跑回執。 |
| 96 | #435 AC1 | .1、.2、.3、.4、.5、.6 | Team 缺安裝至首派與同期畫面，Solo 依 wf-first 補安裝至首務、Web、交付。 |
| 97 | #435 AC2 | .1、.2、.3 | 兩端同版自建資料、重啟、Skill 同 ID 續作及 Web 對照。 |
| 98 | #435 AC3 | .2、.3、.4、.5 | #435 AC3.3 Codex、#435 AC3.4 Claude Code 共用項次 69 正常退出回執，對照其後無重派或誤報。另核對單端、跨 Runtime 及異常恢復的執行和交付狀態，只查既有授權回執，禁重跑舊任務。 |
| 99 | #435 AC4 | .1、.2、.3 | 外層提供總議題版本、證據、限制、安裝移除及未知項狀態。 |
| 100 | #435 AC5 | .1、.2、.3、.4、.5 | 維持待發布，另獲授權後核對核准版本、commit、來源、重裝 smoke 及 #427 雙版號回填。議題保持開啟，附版本連結及 npm、Skill 兩版號。 |

## Run 20261226T104848425Z-95193f29e28c18a7d711247f78651d6d

AC35.2、43.1 已收 168dc30、3b09df0 對 b501e82 的相同 diff，991ba4b 未納入。儀表顯示 Claude 三輪 rate_limit、一輪 timeout，四輪工具活動均不可觀測。只補可核實的既有操作紀錄及安全新驗收依據，核對兩人 implementation 未送與 regression-test 誤載。禁止恢復、重播或繞過。

## Run 20261226T113414429Z-e92c14bc0a77b3b0f7828d7ba1220682

AC48 已收 b501e82 上的 743a2d9 partial，tree ccfe91a6e838896ebc6fb5b29b1943f9af976716，原檔 `743a2d9.diff` 已核對，與 monitor.json 記載的 SHA256 一致，值為 ca1db0e1b316f707c8dc09a6495297f74d165aa9aa2e1c395e451c0e312be940。差異僅涉及 `src/skill-assessment.ts` 和 `test/skill-assessment.test.ts`，尚未整合。typecheck、lint 各 exit 0。

原 Run 純驗證續作於 13:32:27 UTC 開始，743a2d9 與 00e9593 同 tree。全套檢查 exit 0，verify_head 與審查 head 均為 `00e9593cb12d98e10b562fcb1602c9fc2844e104`。Claude Code 首審為 `changes_requested`。兩筆平行功能派工的誤標已矯正，但一般撰寫測試及禁止載入條件出現退步。

第二輪 verify_head 與審查 head 同為 `c720c3c11b5faadcd01ed7c9dbd00b242a8ebd1d`。兩輪各自的 typecheck、lint、test 均 exit 0，Claude Code 第二次仍為 `changes_requested`。原派工及首審列舉例已改善，但「不准修改測試」及跨行禁止清單仍誤判必載，限制產品修改同時要求新增測試、一般撰寫測試亦有漏判。僅涉及前述兩檔。

其後原 Run 的 427-ac48-review3.json、427-ac48-review4.json 均記錄三命令 exit 0，仍為 changes_requested。R3 審查 9b395489，6 項阻擋，另三次重試在模型前停止，無用量回執，不補零，結果 lead_failed。R4 審查 6c66462a，7 項阻擋。recovery.json 的四審紀錄僅為歷史。

依 selection.json 的 dualWorkflow.ac48，R5 f0e53f4 三命令均 0，仍退回 9 項阻擋。第六次 78d0061 的 typecheck、lint、test 分別 exit 0、0、1，7 例失敗（instances-compat 4、instances-containment 1、wake-metrics-run 2）。五審均退回，沒有第六審。原 Run 暫停，未整合至 991ba4b，無任何續作授權。禁止修正、重送、重跑、改派、加審或合入。

R3、R4 各兩筆實際呼叫，四鍵相異，分別觀測 998,480、1,212,024 tokens。Codex 寫入未知，未含外層監控，不推算完整重工或節省。

前兩輪本地唯讀實算 SHA256，兩次 head 均已與各自 verify_head 核對。monitor 未提供以下三檔的獨立預期摘要。

- 427-ac48-review2.json `fa88852ce9a141131a08d0162017dd21c0611009208af11670c726d86d992e61`
- AC48-review2.md `a316b1e8270f493c29158c1c0cf155c29d71e92f161cd67f96e120f066365b12`
- c720c3c.diff `287ded50a369e6bc0dd5052876a1504eac528e6a05c64eabad40187fd3a5734f`

原 Run 前兩輪快照去重後 3 筆開發、2 筆審查與 1 筆 resume-host，五個 call 已對到前五筆，不再累加。已知未快取輸入 108,301、快取讀 3,594,823、已知寫 176,150、輸出 27,114，合計觀測 3,906,388 tokens。Codex 輸入已含讀取，獨立寫入未知。未含初次 Host 與調度，不能直接加到歷史小計或估算節省。此 Run 在 #290 固定專案外。

## Run 20261226T114756820Z-69fb8a20e80236c9d055e6c01d2c8a33

AC55.4 已收 085ae58、2bc59a3 各一次整合審查摘要與 b501e82 修復 Run 同 ID 恢復紀錄，不追加審查。AC48 原 Run 從 743a2d9 到 00e9593 的 tree 一致，佐證該次續作保留修改。仍需原 Run 重試鏈、派工與外部操作紀錄，確認未重複派工或重放已完成的外部操作。原全套一次失敗仍保留，59 項重查不抵銷。

## Run 20261226T130313727Z-1f67f3ad253e8ba8dd1d74896175288d

TIMEOUT 已整合，不增加分母。當次 Team 入口前後均解析 max_rounds、wake_timeout_sec 為 0，Run 輪限 0、max_instances 4、三項 verify 各 600 秒。991 實包 probe 已驗預設 600、正值逾時、0 正常完成、手動取消未誤報逾時。state 未單列每次 wake 時限。請補同版實際 wake 免限時生效、取消後原 ID 恢復、Checkpoint、額度切換與 verify 獨立執行的回執，不中斷在途工作或改全域。
