# lyceum eval（輕量趨勢版）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 每個新 run 帶一份設定快照，並提供唯讀的 `agent-lyceum eval trend|changes` 顯示逐次改善趨勢。

**Architecture:** `eval-snapshot.ts` 在 run 開始時寫 `runs/<id>/eval-snapshot.json`；`eval-metrics.ts` 是純函式，讀 `state.json` 與快照算指標、視窗、變動分界；`cli.ts` 只負責接線與輸出。不重跑任務、不改 prompt、不新增模型呼叫。

**Tech Stack:** TypeScript、commander、vitest（`npm test`）、biome（`npm run lint`）、`npm run typecheck`。

**Spec:** `docs/superpowers/specs/2026-12-08-lyceum-eval-design.md`

## Global Constraints

- eval 指令只讀：執行前後 `runs/` 與 config 目錄不得有任何檔案變動。
- 視窗預設 10；樣本少於 5 的視窗顯示「樣本不足」，不輸出百分比或比較結論。
- 「乾淨完成」= `outcome === "completed"` 且 `end_reason === "done"`。
- 缺資料欄位（`verification`、`reviews`）標「無資料」，不當 0，不計入分母。
- 報告輸出必須含「相關，非因果」一句。
- 沒有快照的舊 run 標 `snapshot: missing`，不報錯。
- 快照不得進入任何 agent 的 prompt。

## Review Focus

- `state.json` 損毀或缺欄位的 run：略過並計數，不得讓整個指令崩潰。
- 專案沒有任何 run、或 `--playbook` 篩完是空集合：輸出「無資料」，退出碼 0。
- run 缺 `started_at` 或 `ended_at`：牆鐘時間標「無資料」，排序退到最後。
- AGENT.md 不存在（agent 沒有 persona 檔）：hash 記 `null`，不得拋錯。
- 連續多個 run 的快照完全相同：不得產生空的變動分界。
- 一次同時改 AGENT.md、records、版本：分界要把所有變動列在同一行，不拆成多個分界。

---

### Task 1: 設定快照模組

**Files:**
- Create: `src/eval-snapshot.ts`
- Test: `test/eval-snapshot.test.ts`

**Interfaces:**
- Consumes: `ResolvedProject`（`src/config.ts`，用 `agents[name].agentMd`、`paths`），`listRecords` 與 `effectiveActive`（`src/records.ts`），`commonFile`（`src/policy.ts:34`），package.json 的 version。
- Produces:
  - `interface EvalSnapshot { version: 1; lyceum_version: string; agents: Record<string, string | null>; common_md_sha256: string | null; records: { decisions: string[]; lessons: string[] } }`
  - `buildEvalSnapshot(project: ResolvedProject): EvalSnapshot`
  - `writeEvalSnapshot(runDir: string, snap: EvalSnapshot): void`（寫 `eval-snapshot.json`，已存在則不覆寫）
  - `readEvalSnapshot(runDir: string): EvalSnapshot | undefined`

- [ ] **Step 1: 寫失敗的測試**：用 `makeEnv`（`test/helpers.ts`）建專案，`buildEvalSnapshot` 的 `agents[lead]` 等於 AGENT.md 內容的 sha256；改一個字元後 hash 改變；AGENT.md 被刪除時該 agent 為 `null`；兩筆 active records 與一筆被 supersede 的，`records.lessons` 只含前兩筆的 id（排序）；`readEvalSnapshot` 對不存在或壞 JSON 回 `undefined`；`writeEvalSnapshot` 第二次呼叫不覆寫第一次內容。
- [ ] **Step 2: 執行確認失敗**：`npx vitest run test/eval-snapshot.test.ts` → FAIL（模組不存在）。
- [ ] **Step 3: 實作上述四個匯出**，檔案放 `src/eval-snapshot.ts`；hash 用 `node:crypto` sha256 hex；records 用 `effectiveActive(listRecords(project, kind)).map(r => r.id).sort()`；版本從 `package.json` 讀（沿用 `src/` 內現有取版本的方式，找不到則 `"unknown"`）。
- [ ] **Step 4: 執行確認通過**：同一指令 → PASS。
- [ ] **Step 5: Commit**：`git add src/eval-snapshot.ts test/eval-snapshot.test.ts && git commit -m "feat(eval): config snapshot per run"`

### Task 2: 新 run 開始時寫入快照

**Files:**
- Modify: `src/run-session.ts`（新 run 建立 `state = newRunState({...})` 之後、第一次 wake 之前，約 `src/run-session.ts:378-395` 之後；resume 分支不寫）
- Test: `test/eval-snapshot-run.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `buildEvalSnapshot`、`writeEvalSnapshot`。
- Produces: 每個新建 run 的 `runs/<id>/eval-snapshot.json`。

- [ ] **Step 1: 寫失敗的測試**：沿用 `test/` 內既有以假 adapter 跑完一個 run 的測試寫法（參考 `test/status.test.ts`／`test/cli.test.ts` 的 helper），跑完後 `readEvalSnapshot(runDir)` 不為 `undefined` 且 `agents` 的 key 等於專案 agent 名稱；`resume` 同一個 run 後快照內容不變（以 sha256 比對檔案）。
- [ ] **Step 2: 執行確認失敗**：`npx vitest run test/eval-snapshot-run.test.ts` → FAIL。
- [ ] **Step 3: 在新 run 分支呼叫 `writeEvalSnapshot(runDir, buildEvalSnapshot(project))`**；寫入失敗只記入 run 的 `notes`，不得讓 run 失敗。
- [ ] **Step 4: 執行確認通過**，再跑 `npm test` 確認既有測試未壞。
- [ ] **Step 5: Commit**：`git commit -m "feat(eval): write snapshot when a run starts"`

### Task 3: 指標、視窗、變動分界（純函式）

**Files:**
- Create: `src/eval-metrics.ts`
- Test: `test/eval-metrics.test.ts`

**Interfaces:**
- Consumes: `RunState`（`src/run-store.ts`）、Task 1 的 `EvalSnapshot`、`readMessage`（`src/mailbox.ts`，讀 `mail/outbox/<lead>/sent/*.md` frontmatter 的 `playbook`）。
- Produces:
  - `interface EvalRun { id: string; startedAt?: string; clean: boolean; outcome?: string; endReason?: string; rounds: number; outputTokens: number; wakes: number; failedWakes: number; wallMs?: number; playbook: string; snapshot?: EvalSnapshot }`
  - `loadEvalRuns(runsDir: string, lead: string): { runs: EvalRun[]; skipped: number }`（依 `startedAt` 升冪，缺值排最後；壞 state 計入 `skipped`；`playbook` 取第一封有 `playbook` 的 lead 外寄信，沒有則 `"unknown"`）
  - `interface WindowStat { from: string; to: string; n: number; cleanRate?: number; medianRounds?: number; medianTokens?: number; insufficient: boolean }`
  - `windows(runs: EvalRun[], size = 10, minSample = 5): WindowStat[]`（不重疊、由舊到新；最後一個不足 `size` 的視窗照算，`n < minSample` 時 `insufficient: true` 且三個統計為 `undefined`）
  - `interface ChangePoint { atRunId: string; changed: string[]; before: WindowStat; after: WindowStat }`
  - `changePoints(runs: EvalRun[], size = 10, minSample = 5): ChangePoint[]`（相鄰兩個「有快照」的 run 若 agents hash、`common_md_sha256`、records、`lyceum_version` 任一不同即為分界；`changed` 列出所有變動項如 `agent:frontend`、`records:lessons+2`、`version`；前後各取最多 `size` 個同 `playbook` 的 run）

- [ ] **Step 1: 寫失敗的測試**（用記憶體組好的 `EvalRun` 陣列，不碰檔案）：
  - `windows` 25 筆、size 10 → 3 個視窗，第 3 個 `n=5` 不是 insufficient、`n=4` 時是 insufficient 且 `cleanRate` 為 `undefined`；
  - `cleanRate` 計算：`clean=true` 的比例，兩個視窗各自獨立；
  - `changePoints`：快照相同的連續 run 產生 0 個分界；同時改 AGENT.md 與 records 只產生 1 個分界且 `changed` 含兩項；沒有快照的 run 被跳過、不產生分界；
  - `loadEvalRuns`：用 `write`（`test/helpers.ts`）在暫存目錄寫 3 個 state.json（其中一個是壞 JSON）→ `runs.length === 2`、`skipped === 1`；缺 `started_at` 的排最後。
- [ ] **Step 2: 執行確認失敗**：`npx vitest run test/eval-metrics.test.ts` → FAIL。
- [ ] **Step 3: 實作上述匯出**；`clean = state.outcome === "completed" && state.end_reason === "done"`；`failedWakes = (state.wakes ?? []).filter(w => w.ok === false).length`；`outputTokens = state.output_tokens ?? 0`；中位數用排序取中（偶數取較低者）。
- [ ] **Step 4: 執行確認通過**。
- [ ] **Step 5: Commit**：`git commit -m "feat(eval): run metrics, windows and change points"`

### Task 4: `eval` 指令與文件

**Files:**
- Modify: `src/cli.ts`（在 `status` 之後新增 `eval` 指令群，沿用 `proposals` 的子指令寫法 `src/cli.ts:784-840`；若 `HELP_LAYERS`（`src/cli.ts:1154` 附近）需要登記指令名稱就一併加入）
- Create: `src/eval-report.ts`（把 `WindowStat`／`ChangePoint` 格式化成文字與 JSON）
- Modify: `docs/commands.md`（新增 `eval` 小節，並在 `README.md` 指令表加一行）
- Test: `test/eval-cli.test.ts`

**Interfaces:**
- Consumes: Task 3 的全部匯出；`ResolvedProject.paths.runs`、`project.lead`。
- Produces:
  - `formatTrend(stats: WindowStat[], skipped: number): string`
  - `formatChanges(points: ChangePoint[], skipped: number): string`
  - 指令：`eval trend [-p <project>] [--playbook <t>] [--window <n>] [--json]`、`eval changes [-p <project>] [--playbook <t>] [--window <n>] [--json]`。

- [ ] **Step 1: 寫失敗的測試**：
  - `formatTrend`：`insufficient` 的視窗輸出含「樣本不足」且不含 `%`；輸出必含「相關，非因果」；有 `skipped > 0` 時顯示略過數；
  - `formatChanges`：`changed` 全列在同一行；沒有分界時輸出「沒有設定變動」；
  - CLI（用既有 `test/cli.test.ts` 的執行方式）：對只含舊 run（無快照）的專案，`eval trend` 退出碼 0；專案沒有 run 時輸出「無資料」且退出碼 0；`--playbook nosuch` 同上；
  - 只讀：指令前後對整個 `runs/` 樹做檔案路徑加 sha256 清單，兩份相等。
- [ ] **Step 2: 執行確認失敗**：`npx vitest run test/eval-cli.test.ts` → FAIL。
- [ ] **Step 3: 實作** `src/eval-report.ts` 兩個函式與 `cli.ts` 的子指令；`--window` 非正整數時以錯誤訊息結束（退出碼 1）；`--json` 直接輸出 `WindowStat[]`／`ChangePoint[]` 加 `skipped`。
- [ ] **Step 4: 文件**：`docs/commands.md` 說明兩個指令、指標定義（乾淨完成）、樣本門檻 5 與「相關，非因果」限制；同步更新 spec §5.1：playbook 不寫入快照，改由 eval 讀取時從 lead 外寄信推導。
- [ ] **Step 5: 全部驗證**：`npm run typecheck && npm run lint && npm test` → 全數通過。
- [ ] **Step 6: Commit**：`git commit -m "feat(eval): trend and changes commands"`

---

## Self-Review 紀錄

- Spec 覆蓋：§5.1 快照 → Task 1、2；§5.2 指標 → Task 3；§5.3 指令 → Task 4；§5.4 同類錯誤粗略版本（列出 partial／max_rounds／idle 的 run 與其 records）**未納入任務**，已標為本版刪減，見下。§7 驗收的四項各有對應測試（舊 run 不報錯、快照 hash、樣本不足、只讀）。
- 偏離 spec：playbook 由 eval 讀取時推導，不放快照（快照在 run 開始時寫，當時 lead 尚未派任務）。Task 4 Step 4 同步改 spec。
- §5.4 刪減理由：它只是列表，沒有指標；`eval changes` 的前後視窗已能指出該回頭看哪些 run。若要補，另開一個小任務。
