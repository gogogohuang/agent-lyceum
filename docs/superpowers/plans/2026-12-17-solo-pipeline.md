# Solo pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** solo run 結束後自動由 config 指定的 reviewer 審查（最多 2 輪，未過則 fix 後再審），並依任務自動載入 persona 與 memory，全程留下可 eval、可匯出的紀錄。

**Architecture:** 不把階段塞進 `run-session.ts`（2254 行）。review/fix 迴圈做成 run 之上的 **driver**（`src/solo-pipeline.ts`），重用現有 `submitReview`（review ledger、verify 綁 tree、retry-limit）與 `RunOptions.followup`（重開 done 的 run）。`verifyDone` 本來就在 `completed` 的 done 被接受前執行，所以「verify 在 review 之前」不需新機制。assemble 是純函式模組（persona 打分、manifest），在 wake prompt 組裝時取代「固定載入自己的 MEMORY.md 索引」。全部由 `solo.pipeline.enabled`（預設 false）控制。

**Tech Stack:** TypeScript（ESM，`.js` import 後綴）、zod 4、`yaml`、vitest、biome。

**Spec:** `docs/superpowers/specs/2026-12-17-solo-pipeline-design.md`

## Global Constraints

- Node 20+，不新增 npm 依賴（沒有 glob 套件，自己寫小型 matcher）。
- `solo.pipeline.enabled` 未設或 false 時，所有現有行為（含 `SOLO_EXTERNAL_PENDING`、MEMORY.md 固定載入）完全不變。
- 新 config key 在舊版 binary 會報 `Unrecognized key`：先發版再改 config；`doctor` 要提示（Task 12）。
- 審查輪數上限 2，等於 `review-submit.ts` 現有 `changesRequested >= 2` 的 retry-limit。
- reviewer 一律唯讀、全新 instance、跨 runtime（沿用 `submitReview` 的 runtime-policy）。
- `completed` 不再保證已審查：所有消費 outcome 的地方要同時檢查 `review`（Task 6、7）。
- persona metadata 放 `agents/<name>/persona.yaml`，**不**寫進 AGENT.md（其全文會注入 prompt）。
- 每個 task 結尾：`npm run typecheck && npx vitest run <該 task 的測試> && npm run lint` 全過再 commit。commit 訊息結尾加 `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`。
- 在 branch `feat/solo-pipeline` 上做，不在 `main` 上 commit。

## 實作中的修正（Phase A 完成後記錄）

- `solo.pipeline.reviewer` 是新增的必填欄位（`enabled: true` 時，`validateProject` 會擋）：`project.yaml` 沒有預設 reviewer，自動審查需要知道叫誰。Task 1 的 schema 與 config 因此多一個欄位。
- driver 接在 `src/cli.ts` 的 `driveRun`（新函式 `reviewSoloRun`），fix 用既有的 `continueRun(pr, dir, runId, { text })`。只在 run 以 `done` 結束、outcome 為 `completed` 且為 solo run 時執行；其他情況照舊，不寫 `review`。
- reopen（`opts.followup`）會清掉 `state.review` 與 `state.needs_human_review`（`run-session.ts`），避免舊的審查結果被當成新 head 的。
- `maybeOpenPr` 在 pipeline 的 solo run 一律 skip（審查通過後再開 PR），見 Task 6。
- 真實試跑（`linego_taxigo_console` 的暫存 home 副本）抓到 Phase A 的缺口：`run-session.ts` 的 `completionBlock` 在單一 agent 加 `verify.cross_runtime` 時（`require_solo_review`）直接回傳 `SOLO_REVIEW_PENDING`，沒走到 Task 5 改的 `crossRuntimeBlock`，run 仍以 partial 結束且不審查。修正：pipeline 啟用時 `completionBlock` 的 solo 分支直接放行；`doctor` 的 `teamRunFindings` 改說「pipeline 會審查」。教訓：Task 5 的單元測試只測了 `crossRuntimeBlock`，漏了呼叫它之前的短路；要用專案真實設定（單一 agent 加 `cross_runtime: true`）做 run 層級測試。
- Task 11 的實作與計畫的差異（真實專案離線試算後定案）：(1) 候選 persona 取自專案與全域兩個 `agents/` 目錄，排除正在跑任務的那個 agent 本身（它自己的記憶仍走檢索）；(2) pipeline 開啟但 `dispatcher.memory_retrieval` 沒開時，改用預設檢索設定，否則略過 MEMORY.md 索引後 agent 會完全沒有記憶；(3) 每個候選掃一次記憶約 70 ms，46 到 64 個候選合計約 4.7 秒，所以只掃「scope 加關鍵字分數 ≥ 門檻 − 記憶權重（0.15）」的候選，其餘的記憶訊號記 0（未評估），一次 assemble 降到約 0.15 秒；(4) 記憶訊號 = 最佳命中 ÷ max(被掃描到的最高分, 8)，下限 8（`MEMORY_SIGNAL_FLOOR`）避免只有一個候選時任何弱命中都拿滿分，真實任務的最高原始分是 7 到 12，這個 8 還沒用評估資料校準；(5) manifest 寫在 `stages/assemble-r<wake 序號>/`，不是 `01-assemble`，因為修正輪也會重新 assemble；(6) task 檔的 `persona:` 從 run 內的 task.md 副本讀，resume 和修正輪才會沿用，所以 `PreparedTask` 不加欄位；(7) 檢索器預設的硬化檔案系統讀取在測試沙箱回 unsupported，所以 `assembleWake` 收 `deps`，測試用 `setRetrieveMemoryForTest` 注入純讀取 snapshot。
- Task 7 Step 6 的 CLI 驗證做成 `test/solo-cli.test.ts` 的兩個端到端案例（pass；changes_requested → fix → pass），用既有的 fake claude。

## 交付分段（每段可獨立發版）

- **Phase A（Task 1–7）**：review driver。解掉「要審查才能 completed，要 completed 才跑 verify」的死結。
- **Phase B（Task 8–11）**：assemble 與 persona 自動載入。
- **Phase C（Task 12–18）**：doctor 提示、階段事件與 export、patch base、monitor、文件、wake-metrics 調查（Task 18 獨立，可隨時做）。

## File Structure

| 檔案 | 動作 | 責任 |
|---|---|---|
| `src/schema.ts` | 修改 | project.yaml 的 `solo.pipeline` |
| `src/config.ts` | 修改 | `ResolvedProject.pipeline` |
| `src/review-submit.ts` | 修改 | `SubmitResult` 回傳 reviewer 原文 `text` |
| `src/solo-pipeline.ts` | 新增 | `nextReviewStep`（純）、`driveReviewLoop`（注入式 driver） |
| `src/review-gate.ts` | 修改 | pipeline 模式下 solo 不因待審而 partial |
| `src/run-store.ts` | 修改 | `RunState.review`、`needs_human_review` |
| `src/dispatcher.ts` / 呼叫端 | 修改 | run 結束後呼叫 driver |
| `src/persona.ts` | 新增 | `persona.yaml` 讀取、glob、打分、選取 |
| `src/context-manifest.ts` | 新增 | manifest 型別、建立、寫檔 |
| `src/memory-retrieval.ts` | 修改 | 根目錄加入被選中 persona |
| `src/prompt.ts` / `src/run-session.ts` | 修改 | pipeline 模式不固定載入 MEMORY.md 索引，改注入 persona 與檢索結果 |
| `src/task.ts` | 修改 | task 檔 `persona:` 覆寫 |
| `src/stage-log.ts` | 新增 | 階段事件寫入 `log.jsonl` |
| `src/worktree.ts` | 修改 | `patch_base`（排除 merge 進來的提交） |
| `src/status.ts` | 修改 | 待審區 |
| `test/solo-pipeline.test.ts` 等 | 新增 | 各模組測試 |

---

## Phase A — review driver

### Task 1: `solo.pipeline` 設定

**Files:**
- Modify: `src/schema.ts`（`ProjectConfig`，約 L274–285）
- Modify: `src/config.ts`（`ResolvedProject` 型別與 resolve 處）
- Test: `test/solo-pipeline-config.test.ts`

**Interfaces:**
- Produces: `ResolvedProject.pipeline: { enabled: boolean; maxReviewRounds: number }`。未設時 `{ enabled: false, maxReviewRounds: 2 }`。`maxReviewRounds` 上限 2（寫 3 以上會被 zod 擋）。

- [ ] **Step 1: 找到 resolve 的位置**

Run: `grep -n "memory_retrieval\|reviewers" src/config.ts | head -20`
Expected: 看到 `ResolvedProject` 如何帶 `dispatcher`、`reviewers`；新欄位照同一處加。

- [ ] **Step 2: 寫失敗的測試**

```ts
import { describe, expect, it } from "vitest";
import { ProjectConfig } from "../src/schema.js";

const base = { dir: "/tmp/p", team: { lead: "frontend" } };

describe("solo.pipeline config", () => {
  it("is optional", () => {
    expect(ProjectConfig.parse(base).solo).toBeUndefined();
  });
  it("accepts enabled and max_review_rounds up to 2", () => {
    const p = ProjectConfig.parse({ ...base, solo: { pipeline: { enabled: true, max_review_rounds: 2 } } });
    expect(p.solo?.pipeline?.enabled).toBe(true);
  });
  it("rejects more than 2 rounds and unknown keys", () => {
    expect(() => ProjectConfig.parse({ ...base, solo: { pipeline: { max_review_rounds: 3 } } })).toThrow();
    expect(() => ProjectConfig.parse({ ...base, solo: { pipeline: { nope: 1 } } })).toThrow();
  });
});
```

- [ ] **Step 3: 跑測試確認失敗**

Run: `npx vitest run test/solo-pipeline-config.test.ts`
Expected: FAIL（`solo` 是 unrecognized key）

- [ ] **Step 4: 實作 schema**

在 `src/schema.ts` 的 `ProjectConfig` 內，`reviewers` 之後加：

```ts
    /** Solo pipeline (docs/superpowers/specs/2026-12-17-solo-pipeline-design.md). Off unless `enabled: true`. */
    solo: z
      .object({
        pipeline: z
          .object({
            enabled: z.boolean().default(false),
            max_review_rounds: z.number().int().min(1).max(2).default(2),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
```

在 `src/config.ts` 的 `ResolvedProject` 加 `pipeline: { enabled: boolean; maxReviewRounds: number }`，resolve 時：

```ts
pipeline: { enabled: raw.solo?.pipeline?.enabled ?? false, maxReviewRounds: raw.solo?.pipeline?.max_review_rounds ?? 2 },
```

（`raw` 是該處讀到的 project.yaml 物件；變數名以 Step 1 看到的為準。）

- [ ] **Step 5: 跑測試與型別檢查**

Run: `npx vitest run test/solo-pipeline-config.test.ts && npm run typecheck`
Expected: PASS。若 typecheck 抱怨其他處建構 `ResolvedProject`（測試 fixture），為它們補 `pipeline: { enabled: false, maxReviewRounds: 2 }`（已知要補的有 `test/review-gate.test.ts` 第 5 行的 `project(runtimes)` helper）。

- [ ] **Step 6: Commit**

```bash
git add src/schema.ts src/config.ts test/solo-pipeline-config.test.ts
git commit -m "feat(solo): add solo.pipeline project setting"
```

### Task 2: `submitReview` 回傳 reviewer 原文

fix 階段需要 findings，但現在 `submitReview` 只把 verdict 寫進 ledger。

**Files:**
- Modify: `src/review-submit.ts`（`SubmitResult` 型別，約 L21–23；成功回傳，約 L200）
- Test: `test/review-submit.test.ts`（擴充既有檔）

**Interfaces:**
- Produces: `SubmitResult` 的 ok 分支變成 `{ ok: true; entry: LedgerEntry; text: string }`。

- [ ] **Step 1: 看既有測試如何注入 invoker**

Run: `grep -n "invoker\|it(" test/review-submit.test.ts | head -30`
Expected: 找到一個成功路徑的案例與它用的 fake invoker。

- [ ] **Step 2: 在該成功案例旁加斷言（失敗測試）**

在成功案例取得 `result` 後加：

```ts
expect(result.ok && result.text).toContain("REVIEW_VERDICT: pass");
```

（`pass` 以該 fake invoker 實際回的 verdict 為準。）

- [ ] **Step 3: 跑測試確認失敗**

Run: `npx vitest run test/review-submit.test.ts`
Expected: FAIL（`text` 為 undefined）

- [ ] **Step 4: 實作**

`src/review-submit.ts`：

```ts
export type SubmitResult =
  | { ok: true; entry: LedgerEntry; text: string }
  | { ok: false; reason: SubmitRefusal | "call-failed" | "no-verdict" | "voided" | "cancelled"; detail: string };
```

並把 `return { ok: true, entry };` 改為 `return { ok: true, entry, text: r.text };`。

- [ ] **Step 5: 跑測試與型別檢查**

Run: `npx vitest run test/review-submit.test.ts test/review-cli.test.ts && npm run typecheck`
Expected: PASS。

- [ ] **Step 6: Commit**

```bash
git add src/review-submit.ts test/review-submit.test.ts
git commit -m "feat(review): return the reviewer's text from submitReview"
```

### Task 3: `nextReviewStep`（純函式）

**Files:**
- Create: `src/solo-pipeline.ts`
- Test: `test/solo-pipeline.test.ts`

**Interfaces:**
- Produces:

```ts
export type Verdict = "pass" | "changes_requested" | "fail";
export interface LedgerView { impl_run_id: string; head: string; verdict: Verdict }
export type ReviewOutcome = "pass" | "exhausted" | "fail";
export type NextStep = { step: "review" } | { step: "fix"; round: number } | { step: "finish"; review: ReviewOutcome };
export function nextReviewStep(entries: readonly LedgerView[], o: { implRunId: string; head: string; maxRounds: number }): NextStep;
```

- [ ] **Step 1: 寫失敗的測試**

```ts
import { describe, expect, it } from "vitest";
import { nextReviewStep, type LedgerView } from "../src/solo-pipeline.js";

const e = (head: string, verdict: LedgerView["verdict"]): LedgerView => ({ impl_run_id: "r1", head, verdict });
const o = { implRunId: "r1", head: "h1", maxRounds: 2 };

describe("nextReviewStep", () => {
  it("reviews when the head has no entry", () => {
    expect(nextReviewStep([], o)).toEqual({ step: "review" });
  });
  it("finishes pass when the head passed", () => {
    expect(nextReviewStep([e("h1", "pass")], o)).toEqual({ step: "finish", review: "pass" });
  });
  it("finishes fail on a fail verdict (a human decides)", () => {
    expect(nextReviewStep([e("h1", "fail")], o)).toEqual({ step: "finish", review: "fail" });
  });
  it("asks for a fix after the first changes_requested", () => {
    expect(nextReviewStep([e("h1", "changes_requested")], o)).toEqual({ step: "fix", round: 1 });
  });
  it("reviews the new head after the fix", () => {
    expect(nextReviewStep([e("h1", "changes_requested")], { ...o, head: "h2" })).toEqual({ step: "review" });
  });
  it("is exhausted after the second changes_requested", () => {
    const entries = [e("h1", "changes_requested"), e("h2", "changes_requested")];
    expect(nextReviewStep(entries, { ...o, head: "h2" })).toEqual({ step: "finish", review: "exhausted" });
  });
  it("ignores other runs' entries", () => {
    expect(nextReviewStep([{ impl_run_id: "other", head: "h1", verdict: "pass" }], o)).toEqual({ step: "review" });
  });
});
```

- [ ] **Step 2: 跑測試確認失敗**

Run: `npx vitest run test/solo-pipeline.test.ts`
Expected: FAIL（模組不存在）

- [ ] **Step 3: 實作**

```ts
export type Verdict = "pass" | "changes_requested" | "fail";
export interface LedgerView {
  impl_run_id: string;
  head: string;
  verdict: Verdict;
}
export type ReviewOutcome = "pass" | "exhausted" | "fail";
export type NextStep = { step: "review" } | { step: "fix"; round: number } | { step: "finish"; review: ReviewOutcome };

/**
 * What the review loop does next, from the ledger alone. `maxRounds` counts `changes_requested` verdicts of the run,
 * the same count `submitReview` uses for its retry-limit, so the two never disagree.
 */
export function nextReviewStep(entries: readonly LedgerView[], o: { implRunId: string; head: string; maxRounds: number }): NextStep {
  const mine = entries.filter((x) => x.impl_run_id === o.implRunId);
  const requested = mine.filter((x) => x.verdict === "changes_requested").length;
  const last = [...mine].reverse().find((x) => x.head === o.head);
  if (last?.verdict === "pass") return { step: "finish", review: "pass" };
  if (last?.verdict === "fail") return { step: "finish", review: "fail" };
  if (last?.verdict === "changes_requested") return requested >= o.maxRounds ? { step: "finish", review: "exhausted" } : { step: "fix", round: requested };
  return requested >= o.maxRounds ? { step: "finish", review: "exhausted" } : { step: "review" };
}
```

- [ ] **Step 4: 跑測試確認通過**

Run: `npx vitest run test/solo-pipeline.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/solo-pipeline.ts test/solo-pipeline.test.ts
git commit -m "feat(solo): nextReviewStep decides the review loop from the ledger"
```

### Task 4: `driveReviewLoop`（注入式 driver）

**Files:**
- Modify: `src/solo-pipeline.ts`
- Test: `test/solo-pipeline.test.ts`

**Interfaces:**
- Consumes: `nextReviewStep`（Task 3）、`SubmitResult`（Task 2，只用到 `ok`/`text`/`detail`）。
- Produces:

```ts
export interface LoopDeps {
  implRunId: string;
  maxRounds: number;
  readHead(): string | undefined;
  readLedger(): LedgerView[];
  submit(): Promise<{ ok: true; text: string } | { ok: false; detail: string }>;
  fix(findings: string, round: number): Promise<{ ok: true } | { ok: false; detail: string }>;
  record(event: string, data: Record<string, unknown>): void;
}
export interface LoopResult { review: ReviewOutcome | "skipped"; needsHumanReview: boolean; rounds: number; reason?: string }
export function driveReviewLoop(d: LoopDeps): Promise<LoopResult>;
```

- [ ] **Step 1: 寫失敗的測試**

```ts
import { driveReviewLoop, type LedgerView, type LoopDeps } from "../src/solo-pipeline.js";

function harness(verdicts: LedgerView["verdict"][]) {
  const ledger: LedgerView[] = [];
  let head = "h1";
  let n = 0;
  const events: string[] = [];
  const deps: LoopDeps = {
    implRunId: "r1",
    maxRounds: 2,
    readHead: () => head,
    readLedger: () => ledger,
    submit: async () => {
      const verdict = verdicts[n++]!;
      ledger.push({ impl_run_id: "r1", head, verdict });
      return { ok: true, text: `REVIEW_VERDICT: ${verdict}\nfinding ${n}` };
    },
    fix: async () => {
      head = `h${n + 1}`;
      return { ok: true };
    },
    record: (ev) => events.push(ev),
  };
  return { deps, events };
}

describe("driveReviewLoop", () => {
  it("passes on the first review", async () => {
    const { deps } = harness(["pass"]);
    expect(await driveReviewLoop(deps)).toEqual({ review: "pass", needsHumanReview: false, rounds: 1 });
  });
  it("fixes once, then passes", async () => {
    const { deps, events } = harness(["changes_requested", "pass"]);
    const r = await driveReviewLoop(deps);
    expect(r).toEqual({ review: "pass", needsHumanReview: false, rounds: 2 });
    expect(events).toEqual(["review-start", "review-end", "fix-start", "fix-end", "review-start", "review-end"]);
  });
  it("is exhausted after two changes_requested and asks for a human", async () => {
    const { deps } = harness(["changes_requested", "changes_requested"]);
    expect(await driveReviewLoop(deps)).toEqual({ review: "exhausted", needsHumanReview: true, rounds: 2 });
  });
  it("hands a fail verdict to a human", async () => {
    const { deps } = harness(["fail"]);
    expect(await driveReviewLoop(deps)).toMatchObject({ review: "fail", needsHumanReview: true });
  });
  it("skips (and asks for a human) when the review cannot run", async () => {
    const { deps } = harness([]);
    deps.submit = async () => ({ ok: false, detail: "runtime-policy: no other runtime" });
    expect(await driveReviewLoop(deps)).toEqual({ review: "skipped", needsHumanReview: true, rounds: 0, reason: "runtime-policy: no other runtime" });
  });
  it("skips when a fix leaves the head unchanged", async () => {
    const { deps } = harness(["changes_requested"]);
    deps.fix = async () => ({ ok: true });
    expect(await driveReviewLoop(deps)).toMatchObject({ review: "skipped", needsHumanReview: true, reason: "fix-no-change" });
  });
});
```

- [ ] **Step 2: 跑測試確認失敗**

Run: `npx vitest run test/solo-pipeline.test.ts`
Expected: FAIL（`driveReviewLoop` 不存在）

- [ ] **Step 3: 實作**

```ts
export interface LoopDeps {
  implRunId: string;
  maxRounds: number;
  /** The run's result branch head now; undefined when nothing is committed. */
  readHead(): string | undefined;
  readLedger(): LedgerView[];
  submit(): Promise<{ ok: true; text: string } | { ok: false; detail: string }>;
  /** Reopen the run with the reviewer's findings; returns after the run ended again (verify included). */
  fix(findings: string, round: number): Promise<{ ok: true } | { ok: false; detail: string }>;
  record(event: string, data: Record<string, unknown>): void;
}
export interface LoopResult {
  review: ReviewOutcome | "skipped";
  needsHumanReview: boolean;
  rounds: number;
  reason?: string;
}

/** Review, and when changes are requested fix and review again, at most `maxRounds` reviews. Never throws for a refused review. */
export async function driveReviewLoop(d: LoopDeps): Promise<LoopResult> {
  let findings = "";
  let rounds = 0;
  const skipped = (reason: string): LoopResult => ({ review: "skipped", needsHumanReview: true, rounds, reason });
  for (let guard = 0; guard < d.maxRounds * 2 + 2; guard++) {
    const head = d.readHead();
    if (!head) return skipped("not-committed");
    const next = nextReviewStep(d.readLedger(), { implRunId: d.implRunId, head, maxRounds: d.maxRounds });
    if (next.step === "finish") return { review: next.review, needsHumanReview: next.review !== "pass", rounds };
    if (next.step === "review") {
      d.record("review-start", { head, round: rounds + 1 });
      const r = await d.submit();
      if (!r.ok) {
        d.record("review-end", { head, ok: false, detail: r.detail });
        return skipped(r.detail);
      }
      rounds++;
      findings = r.text;
      d.record("review-end", { head, ok: true, round: rounds });
      continue;
    }
    d.record("fix-start", { head, round: next.round });
    const f = await d.fix(findings, next.round);
    if (!f.ok) {
      d.record("fix-end", { ok: false, detail: f.detail });
      return skipped(f.detail);
    }
    const after = d.readHead();
    d.record("fix-end", { ok: true, head: after });
    if (after === head) return skipped("fix-no-change");
  }
  return skipped("loop-guard");
}
```

- [ ] **Step 4: 跑測試確認通過**

Run: `npx vitest run test/solo-pipeline.test.ts && npm run typecheck && npm run lint`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/solo-pipeline.ts test/solo-pipeline.test.ts
git commit -m "feat(solo): driveReviewLoop runs review and fix rounds"
```

### Task 5: pipeline 模式下 solo 不因待審而 partial

**Files:**
- Modify: `src/review-gate.ts:57`（`crossRuntimeBlock`）
- Test: `test/review-gate.test.ts`（擴充既有檔）

**Interfaces:**
- Consumes: `ResolvedProject.pipeline.enabled`（Task 1）。

- [ ] **Step 1: 看既有 solo 案例怎麼建 project**

Run: `sed -n 1,30p test/review-gate.test.ts`
Expected: 看到 `project(runtimes)` helper（第 5 行）與 `crossRuntimeBlock(project, state, mode)` 的呼叫方式。

- [ ] **Step 2: 加失敗的測試**（沿用該檔第 5 行的 `project(runtimes)` helper；`implementers` 讓 solo 分支有 author，才會走到 L77）

```ts
const authored = { implementers: [{ agent: "lead" }] };

it("does not block a solo run on review when the pipeline reviews it", () => {
  const p = project({ lead: "claude-code", fe: "codex" });
  p.solo = "run";
  p.pipeline = { enabled: true, maxReviewRounds: 2 };
  expect(crossRuntimeBlock(p, authored, "worktree")).toBeUndefined();
});
it("still blocks a solo run without the pipeline", () => {
  const p = project({ lead: "claude-code", fe: "codex" });
  p.solo = "run";
  p.pipeline = { enabled: false, maxReviewRounds: 2 };
  expect(crossRuntimeBlock(p, authored, "worktree")).toContain("external review");
});
```

- [ ] **Step 3: 跑測試確認失敗**

Run: `npx vitest run test/review-gate.test.ts`
Expected: 第一個案例 FAIL

- [ ] **Step 4: 實作**

`src/review-gate.ts`，在 `if (project.solo && authors.size === 0) return undefined;` 之後加：

```ts
  // The solo pipeline reviews the delivery itself after the run ends; the run does not wait for it.
  if (project.solo && project.pipeline.enabled) return undefined;
```

- [ ] **Step 5: 跑測試**

Run: `npx vitest run test/review-gate.test.ts test/solo.test.ts test/solo-run.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/review-gate.ts test/review-gate.test.ts
git commit -m "feat(solo): a pipeline solo run does not finish partial pending review"
```

### Task 6: `RunState.review` 與 `needs_human_review`

**Files:**
- Modify: `src/run-store.ts`（`RunState` 約 L145 附近；zod schema 約 L296）
- Test: `test/run-store.test.ts`（既有檔或同類，擴充）

**Interfaces:**
- Produces: `RunState.review?: "pass" | "exhausted" | "fail" | "skipped"`、`RunState.needs_human_review?: boolean`。

- [ ] **Step 1: 加失敗的測試**（round-trip；`newRunState`／`saveRunState`／`loadRunState` 皆為 `src/run-store.ts` 的匯出，`run_id` 為必填）

```ts
it("round-trips review and needs_human_review", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-"));
  saveRunState(dir, newRunState({ run_id: "r1", project: "demo", started_at: "2026-12-17T00:00:00.000Z", review: "exhausted", needs_human_review: true }));
  expect(loadRunState(dir)).toMatchObject({ review: "exhausted", needs_human_review: true });
});
```

- [ ] **Step 2: 確認失敗，再實作**

在 `RunState` 加：

```ts
  /** Solo pipeline: how the independent review ended. Absent when the pipeline did not run. `completed` alone does not mean reviewed. */
  review?: "pass" | "exhausted" | "fail" | "skipped";
  /** Solo pipeline: a person has to look at this delivery before it is merged. */
  needs_human_review?: boolean;
```

在同檔 zod schema（`done_rejections: nonNeg.optional(),` 附近）加：

```ts
    review: z.enum(["pass", "exhausted", "fail", "skipped"]).optional(),
    needs_human_review: z.boolean().optional(),
```

- [ ] **Step 3: 跑測試**

Run: `npx vitest run test/run-store.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 4: 讓消費者檢查 `review`**（已核對，需處理的只有這些處）

1. `src/decision-log.ts:594`、`:701`、`:763`：決策提升只認 `completed`。pipeline 的 run（`state.review` 有值）只在 `review === "pass"` 時當 completed 提升；`review` 為 `undefined`（未開 pipeline）時行為不變。測試放在 `test/reviewed-decisions.test.ts`：`review: "exhausted"` 的 completed run 不被提升，`review: "pass"` 的會。
2. `src/run-session.ts:2011`（`maybeOpenPr`）：pipeline 的 solo run 在 run 結束時還沒審查，所以不開 PR。在 `if (!this.openPrRequested) return undefined;` 之後、`skip` 定義之後加：`if (project.solo && project.pipeline.enabled) return skip("the solo pipeline reviews the delivery first; open the pull request after the review passes.");`。測試放在 `test/solo-run.test.ts`：pipeline 開啟且 done 帶 `open_pr: true` 時，結果為 `skipped` 並帶該原因。
3. `src/status.ts:105`：人類輸出的「已結束：完成」在 `needs_human_review` 時改為「已結束：完成（待人工審查）」；測試放在 `test/status.test.ts`。

```bash
git add src/run-store.ts src/decision-log.ts src/run-session.ts src/status.ts test
git commit -m "feat(solo): record how the review ended on the run state"
```

### Task 7: 把 driver 接到 run 結束之後

**Files:**
- Modify: 呼叫 `runTeam`（`src/dispatcher.ts:17`）的 CLI 路徑
- Create: `src/solo-pipeline-run.ts`（把 deps 接到真實函式）
- Test: `test/solo-pipeline-run.test.ts`

**Interfaces:**
- Consumes: `driveReviewLoop`（Task 4）、`submitReview`（Task 2）、`runTeam` 的 `resume` 與 `followup`（`RunOptions`）、`collectFacts` 的 head。

- [ ] **Step 1: 找呼叫端**

Run: `grep -rn "runTeam\|from \"./dispatcher.js\"" src | head`
Expected: 找到 `run` / `resume` 指令處理 solo run 結束的位置。driver 在「solo 且 `project.pipeline.enabled` 且 run 以 `done` 結束且 outcome 為 `completed`」時呼叫。

- [ ] **Step 2: 寫 `src/solo-pipeline-run.ts`**

```ts
import { loadRunState, saveRunState } from "./run-store.js";
import { submitReview, type SubmitOptions } from "./review-submit.js";
import { collectFacts } from "./review-facts.js";
import { ledgerPath, readLedger } from "./review-ledger.js";
import { driveReviewLoop, type LoopResult } from "./solo-pipeline.js";

export interface PipelineRunDeps {
  home: string;
  project: string;
  implRunId: string;
  runDir: string;
  maxRounds: number;
  reviewer: string;
  /** Reopens the run with `text` as a follow-up and returns when it has ended again. */
  followup(text: string): Promise<{ ok: true } | { ok: false; detail: string }>;
  record(event: string, data: Record<string, unknown>): void;
  submit?: (o: SubmitOptions) => ReturnType<typeof submitReview>;
}

/** Review the finished solo run, fix on `changes_requested`, and write the result on the run state. */
export async function runPipelineReview(d: PipelineRunDeps): Promise<LoopResult> {
  const submit = d.submit ?? submitReview;
  const result = await driveReviewLoop({
    implRunId: d.implRunId,
    maxRounds: d.maxRounds,
    readHead: () => collectFacts({ home: d.home, project: d.project, implRunId: d.implRunId }).head,
    readLedger: () => readLedger(ledgerPath(d.home, d.project)).entries,
    submit: async () => {
      const r = await submit({ home: d.home, project: d.project, implRunId: d.implRunId, reviewer: d.reviewer });
      return r.ok ? { ok: true, text: r.text } : { ok: false, detail: `${r.reason}: ${r.detail}` };
    },
    fix: (findings, round) =>
      d.followup(`The independent review (round ${round}) asked for changes. Address every finding below, then report done again.\n\n${findings}`),
    record: d.record,
  });
  const state = loadRunState(d.runDir);
  state.review = result.review;
  state.needs_human_review = result.needsHumanReview;
  saveRunState(d.runDir, state);
  d.record("pipeline-end", { review: result.review, rounds: result.rounds, needs_human_review: result.needsHumanReview, ...(result.reason ? { reason: result.reason } : {}) });
  return result;
}
```

（`reviewer` 的來源：`project.yaml` 的 `reviewers` 第一個、或使用者以 `--reviewer` 指定；沿用 #281 `review submit` 的解析函式。Step 1 後確認 `review-cli.ts`／`cli.ts` 裡解析 reviewer 的函式名稱並重用，不另寫。）

- [ ] **Step 3: 寫測試**（用 `test/review-fixture.ts` 的 `makeReviewFixture()`：它建好 git repo、單成員專案與一個已提交的 impl run；`fx.fix(file, content)` 在結果 branch 加 commit 並更新 head 與 verify，正好模擬 fix 階段）

```ts
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadRunState } from "../src/run-store.js";
import { appendEntry, type LedgerEntry } from "../src/review-ledger.js";
import { runPipelineReview } from "../src/solo-pipeline-run.js";
import { makeReviewFixture, type ReviewFixture } from "./review-fixture.js";

const entryFor = (fx: ReviewFixture, verdict: LedgerEntry["verdict"], head: string): LedgerEntry => ({
  v: 1, impl_run_id: fx.runId, review_id: randomUUID(), base: fx.base, head, input_digest: "d".repeat(64), verify_head: head,
  impl_runtime: "claude-code", reviewer_runtime: "codex", reviewer_model: null, verdict, attempt_no: 1, at: new Date().toISOString(),
});
/** A fake `submitReview`: records `verdict` for the run's current head, the way the real one does. */
const reviewing = (fx: ReviewFixture, verdicts: LedgerEntry["verdict"][]) => async () => {
  const head = loadRunState(fx.runDir).result_branch!.head;
  const entry = entryFor(fx, verdicts.shift()!, head);
  appendEntry(fx.ledger, entry);
  return { ok: true as const, entry, text: `REVIEW_VERDICT: ${entry.verdict}\nfinding` };
};
const base = (fx: ReviewFixture) => ({ home: fx.env.home, project: "demo", implRunId: fx.runId, runDir: fx.runDir, maxRounds: 2, reviewer: "fe-member", record: () => {} });

describe("runPipelineReview", () => {
  it("writes review pass on the run state", async () => {
    const fx = makeReviewFixture();
    const r = await runPipelineReview({ ...base(fx), followup: async () => ({ ok: true }), submit: reviewing(fx, ["pass"]) });
    expect(r.review).toBe("pass");
    expect(loadRunState(fx.runDir)).toMatchObject({ review: "pass", needs_human_review: false });
  });
  it("fixes once on changes_requested, then passes", async () => {
    const fx = makeReviewFixture();
    const texts: string[] = [];
    const r = await runPipelineReview({
      ...base(fx),
      followup: async (t) => { texts.push(t); fx.fix("src/web/b.txt", "b\n"); return { ok: true }; },
      submit: reviewing(fx, ["changes_requested", "pass"]),
    });
    expect(r).toMatchObject({ review: "pass", rounds: 2 });
    expect(texts[0]).toContain("finding");
  });
  it("is exhausted after two changes_requested", async () => {
    const fx = makeReviewFixture();
    const r = await runPipelineReview({
      ...base(fx),
      followup: async () => { fx.fix("src/web/c.txt", "c\n"); return { ok: true }; },
      submit: reviewing(fx, ["changes_requested", "changes_requested"]),
    });
    expect(r).toMatchObject({ review: "exhausted", needsHumanReview: true });
    expect(loadRunState(fx.runDir)).toMatchObject({ review: "exhausted", needs_human_review: true });
  });
});
```

- [ ] **Step 4: 跑測試**

Run: `npx vitest run test/solo-pipeline-run.test.ts test/solo-run.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 5: 接上 CLI**

在 Step 1 找到的位置，solo run 結束後：若 `project.pipeline.enabled && outcome === "completed"`，呼叫 `runPipelineReview`，`followup` 以 `runTeam({ ...opts, resume: state, followup: { text } })` 實作，結束後讀回 `ended` 狀態判斷 ok。完成後印一行 `review: <pass|exhausted|fail|skipped>`，`needs_human_review` 為 true 時再印一行提醒。

- [ ] **Step 6: CLI 層驗證**

在 `test/solo-cli.test.ts`（該檔以子行程跑 `run --agent`，已有 harness）加一個案例：專案 `project.yaml` 設 `solo: { pipeline: { enabled: true } }`，reviewer 為 `team.yaml` 中另一個 runtime 的 agent，用該檔既有的 fake runtime 讓 reviewer 先回 `REVIEW_VERDICT: changes_requested`、再回 `REVIEW_VERDICT: pass`。斷言 stdout 含 `review: pass`，且 `log.jsonl` 含 `pipeline-end`。若該 harness 無法讓 reviewer 回不同內容，改斷言 reviewer 被呼叫過一次且 stdout 含 `review:`，並把限制寫進 commit 訊息。

Run: `npx vitest run test/solo-cli.test.ts`
Expected: PASS

- [ ] **Step 7: Commit**

```bash
git add src test
git commit -m "feat(solo): review a finished solo run automatically and fix on request"
```

> **Phase A 可在此發版。** pipeline 預設關閉；在 `linego_taxigo_console` 開啟後，solo run 不再停在 partial。

---

## Phase B — assemble 與 persona 自動載入

### Task 8: persona metadata、glob 與打分

**Files:**
- Create: `src/persona.ts`
- Test: `test/persona.test.ts`

**Interfaces:**
- Produces:

```ts
export interface PersonaMeta { scope: string[]; keywords: string[] }
export function parsePersonaMeta(yamlText: string): PersonaMeta;
export function globToRegExp(glob: string): RegExp;
export function extractPaths(taskText: string): string[];
export interface PersonaInput { name: string; meta?: PersonaMeta; memory: number } // memory: 0..1, 已正規化
export interface PersonaScore { name: string; scope: number; keywords: number; memory: number; total: number }
export const PERSONA_WEIGHTS: { scope: 0.5; keywords: 0.3; memory: 0.2 };
export function scorePersonas(taskText: string, candidates: PersonaInput[]): PersonaScore[];
export function selectPersona(scores: PersonaScore[], o?: { threshold?: number; margin?: number }): string | undefined;
```

- [ ] **Step 1: 寫失敗的測試**

```ts
import { describe, expect, it } from "vitest";
import { extractPaths, globToRegExp, parsePersonaMeta, scorePersonas, selectPersona } from "../src/persona.js";

describe("globToRegExp", () => {
  it("matches ** across directories and * within one", () => {
    expect(globToRegExp("src/components/**").test("src/components/a/b.tsx")).toBe(true);
    expect(globToRegExp("**/*.tsx").test("b.tsx")).toBe(true);
    expect(globToRegExp("**/*.tsx").test("a/b.tsx")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
  });
});

describe("parsePersonaMeta", () => {
  it("defaults missing keys and rejects unknown ones", () => {
    expect(parsePersonaMeta("scope: ['a/**']")).toEqual({ scope: ["a/**"], keywords: [] });
    expect(() => parsePersonaMeta("nope: 1")).toThrow();
  });
});

describe("extractPaths", () => {
  it("finds path-like tokens", () => {
    expect(extractPaths("fix src/components/Foo.tsx and README.md please")).toEqual(["src/components/Foo.tsx", "README.md"]);
  });
});

const frontend = { name: "frontend", meta: { scope: ["src/components/**", "**/*.tsx"], keywords: ["rsuite", "lint"] }, memory: 0 };
const backend = { name: "backend", meta: { scope: ["api/**"], keywords: ["endpoint"] }, memory: 0 };

describe("persona scoring", () => {
  it("selects the persona whose scope and keywords match the task", () => {
    const s = scorePersonas("Replace the rsuite Button in src/components/A.tsx", [frontend, backend]);
    expect(s[0]).toMatchObject({ name: "frontend", scope: 1, keywords: 0.5 });
    expect(selectPersona(s)).toBe("frontend");
  });
  it("selects nobody for a task with no signal (the story-point estimate case)", () => {
    const s = scorePersonas("Estimate story points for LT-29210", [frontend, backend]);
    expect(selectPersona(s)).toBeUndefined();
  });
  it("selects nobody when two personas are too close", () => {
    const a = { name: "a", meta: { scope: ["x/**"], keywords: [] }, memory: 0 };
    const b = { name: "b", meta: { scope: ["x/**"], keywords: [] }, memory: 0 };
    expect(selectPersona(scorePersonas("edit x/y.ts", [a, b]))).toBeUndefined();
  });
  it("lets memory hits carry a persona without metadata", () => {
    const s = scorePersonas("whatever", [{ name: "m", memory: 1 }, { name: "n", memory: 0 }]);
    expect(s.find((x) => x.name === "m")?.total).toBeCloseTo(0.2);
    expect(selectPersona(s)).toBeUndefined(); // 0.2 is under the 0.35 threshold
  });
});
```

- [ ] **Step 2: 確認失敗**

Run: `npx vitest run test/persona.test.ts`
Expected: FAIL（模組不存在）

- [ ] **Step 3: 實作**

```ts
import YAML from "yaml";
import { z } from "zod";

const MetaSchema = z.object({ scope: z.array(z.string()).default([]), keywords: z.array(z.string()).default([]) }).strict();
export type PersonaMeta = z.infer<typeof MetaSchema>;

export function parsePersonaMeta(yamlText: string): PersonaMeta {
  return MetaSchema.parse(YAML.parse(yamlText) ?? {});
}

/** `*` stays inside a path segment, `**` crosses segments, `**/` may match nothing. No other glob syntax. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Path-like tokens in a task: `a/b.c` or a bare `name.ext`. */
export function extractPaths(taskText: string): string[] {
  const found = taskText.match(/[\w.@-]+(?:\/[\w.@-]+)+|\b[\w-]+\.[A-Za-z0-9]{1,6}\b/g) ?? [];
  return [...new Set(found)];
}

export interface PersonaInput {
  name: string;
  meta?: PersonaMeta;
  /** Retrieval hit score of this persona's memory roots, already normalized to 0..1. */
  memory: number;
}
export interface PersonaScore {
  name: string;
  scope: number;
  keywords: number;
  memory: number;
  total: number;
}
export const PERSONA_WEIGHTS = { scope: 0.5, keywords: 0.3, memory: 0.2 } as const;

export function scorePersonas(taskText: string, candidates: PersonaInput[]): PersonaScore[] {
  const paths = extractPaths(taskText);
  const text = taskText.toLowerCase();
  const scores = candidates.map((c): PersonaScore => {
    const globs = (c.meta?.scope ?? []).map(globToRegExp);
    const scope = paths.length && globs.length ? paths.filter((p) => globs.some((g) => g.test(p))).length / paths.length : 0;
    const kws = c.meta?.keywords ?? [];
    const keywords = kws.length ? kws.filter((k) => text.includes(k.toLowerCase())).length / kws.length : 0;
    const total = PERSONA_WEIGHTS.scope * scope + PERSONA_WEIGHTS.keywords * keywords + PERSONA_WEIGHTS.memory * c.memory;
    return { name: c.name, scope, keywords, memory: c.memory, total };
  });
  return scores.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}

/** The top persona, only when it clears `threshold` and leads the runner-up by `margin`; otherwise nobody. Conservative on purpose. */
export function selectPersona(scores: PersonaScore[], o: { threshold?: number; margin?: number } = {}): string | undefined {
  const threshold = o.threshold ?? 0.35;
  const margin = o.margin ?? 0.1;
  const [top, second] = scores;
  if (!top || top.total < threshold) return undefined;
  if (second && top.total - second.total < margin) return undefined;
  return top.name;
}
```

- [ ] **Step 4: 跑測試**

Run: `npx vitest run test/persona.test.ts && npm run typecheck && npm run lint`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/persona.ts test/persona.test.ts
git commit -m "feat(solo): score and select a persona from the task"
```

### Task 9: context manifest

**Files:**
- Create: `src/context-manifest.ts`
- Test: `test/context-manifest.test.ts`

**Interfaces:**
- Consumes: `PersonaScore`（Task 8）。
- Produces:

```ts
export interface ManifestItem { kind: "instructions" | "persona" | "memory" | "skill"; source: string; sha256: string; reason: string; scope?: string; score?: number }
export interface ContextManifest { schema_version: 1; stage: "assemble"; round: number; items: ManifestItem[]; persona_candidates: PersonaScore[]; persona_selected: string | null; persona_override: string | null; context_sha256: string }
export const sha256Of: (text: string) => string;
export function buildManifest(i: { round: number; items: ManifestItem[]; candidates: PersonaScore[]; selected?: string; override?: string }): ContextManifest;
export function writeManifest(stageDir: string, m: ContextManifest): string;
```

- [ ] **Step 1: 寫失敗的測試**

```ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildManifest, sha256Of, writeManifest } from "../src/context-manifest.js";

const item = (source: string, text: string) => ({ kind: "memory" as const, source, sha256: sha256Of(text), reason: "retrieval" });

describe("context manifest", () => {
  it("hashes the context independent of item order", () => {
    const a = buildManifest({ round: 1, items: [item("a.md", "x"), item("b.md", "y")], candidates: [] });
    const b = buildManifest({ round: 1, items: [item("b.md", "y"), item("a.md", "x")], candidates: [] });
    expect(a.context_sha256).toBe(b.context_sha256);
  });
  it("changes the hash when content changes", () => {
    const a = buildManifest({ round: 1, items: [item("a.md", "x")], candidates: [] });
    const b = buildManifest({ round: 1, items: [item("a.md", "z")], candidates: [] });
    expect(a.context_sha256).not.toBe(b.context_sha256);
  });
  it("records the override and an empty selection as null", () => {
    const m = buildManifest({ round: 1, items: [], candidates: [], override: "none" });
    expect(m).toMatchObject({ persona_selected: null, persona_override: "none", schema_version: 1 });
  });
  it("writes context-manifest.json", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-"));
    const file = writeManifest(dir, buildManifest({ round: 1, items: [], candidates: [] }));
    expect(JSON.parse(fs.readFileSync(file, "utf8")).stage).toBe("assemble");
  });
});
```

- [ ] **Step 2: 確認失敗，再實作**

```ts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PersonaScore } from "./persona.js";

export interface ManifestItem {
  kind: "instructions" | "persona" | "memory" | "skill";
  source: string;
  sha256: string;
  reason: string;
  scope?: string;
  score?: number;
}
export interface ContextManifest {
  schema_version: 1;
  stage: "assemble";
  round: number;
  items: ManifestItem[];
  persona_candidates: PersonaScore[];
  persona_selected: string | null;
  persona_override: string | null;
  context_sha256: string;
}

export const sha256Of = (text: string): string => crypto.createHash("sha256").update(text).digest("hex");

export function buildManifest(i: { round: number; items: ManifestItem[]; candidates: PersonaScore[]; selected?: string; override?: string }): ContextManifest {
  const items = [...i.items].sort((a, b) => a.source.localeCompare(b.source));
  const context_sha256 = sha256Of(items.map((x) => `${x.kind}:${x.source}:${x.sha256}`).join("\n"));
  return {
    schema_version: 1,
    stage: "assemble",
    round: i.round,
    items,
    persona_candidates: i.candidates,
    persona_selected: i.selected ?? null,
    persona_override: i.override ?? null,
    context_sha256,
  };
}

export function writeManifest(stageDir: string, m: ContextManifest): string {
  fs.mkdirSync(stageDir, { recursive: true });
  const file = path.join(stageDir, "context-manifest.json");
  fs.writeFileSync(file, `${JSON.stringify(m, null, 2)}\n`);
  return file;
}
```

- [ ] **Step 3: 跑測試**

Run: `npx vitest run test/context-manifest.test.ts && npm run typecheck`
Expected: PASS

- [ ] **Step 4: Commit**

```bash
git add src/context-manifest.ts test/context-manifest.test.ts
git commit -m "feat(solo): write a context manifest for each assemble"
```

### Task 10: memory 根目錄加入被選中的 persona

**Files:**
- Modify: `src/memory-retrieval.ts`（`memoryRetrievalRoots`、`retrieveMemoryDefault`）
- Test: `test/memory-retrieval-wiring.test.ts`（擴充）

**Interfaces:**
- Consumes: `ResolvedAgent`（`src/config.ts`）。
- Produces: `memoryRetrievalRoots(agent: ResolvedAgent, extra?: readonly MemoryRoot[]): MemoryRoot[]`、`retrieveMemory(query, agent, settings, deps?, extra?)`。`extra` 排在 agent 自己的根目錄之後；仍依解析後路徑去重。

- [ ] **Step 1: 加失敗的測試**

```ts
it("adds extra roots after the agent's own and dedupes by resolved path", () => {
  const agent = fakeAgent({ memory: { project: "/m/common" } });
  const roots = memoryRetrievalRoots(agent, [{ scope: "project", dir: "/m/frontend" }, { scope: "project", dir: "/m/common/" }]);
  expect(roots.map((r) => r.dir)).toEqual(["/m/common", "/m/frontend"]);
});
```

（`fakeAgent` 沿用該測試檔既有的建構方式。）

- [ ] **Step 2: 確認失敗，再實作**

`memoryRetrievalRoots` 加第二個參數 `extra: readonly MemoryRoot[] = []`，`ordered.push(...extra)` 放在 `task` 之後、去重迴圈之前；`retrieveMemoryDefault` 與 `retrieveMemory`（含 `RetrieveMemoryFn` 型別與 `setRetrieveMemoryForTest` 的簽名）都多帶一個可選 `extra` 並傳進 `memoryRetrievalRoots(agent, extra)`。

- [ ] **Step 3: 跑測試**

Run: `npx vitest run test/memory-retrieval-wiring.test.ts test/memory-retrieval.test.ts && npm run typecheck`
Expected: PASS（既有呼叫不帶 `extra`，行為不變）

- [ ] **Step 4: Commit**

```bash
git add src/memory-retrieval.ts test/memory-retrieval-wiring.test.ts
git commit -m "feat(memory): retrieval accepts extra roots for a selected persona"
```

### Task 11: 在 wake prompt 組裝 assemble 結果、取代固定 MEMORY.md 索引

**Files:**
- Modify: `src/run-session.ts`（約 L1054 `retrieveMemory` 呼叫處）、`src/prompt.ts`（L28–33 `<memory>` 區塊、L1072 索引）
- Modify: `src/task.ts`（task 檔 `persona:` 解析）
- Test: `test/solo-run.test.ts`、`test/memory-retrieval-wiring.test.ts`

**Interfaces:**
- Consumes: `scorePersonas`／`selectPersona`（Task 8）、`buildManifest`／`writeManifest`（Task 9）、`retrieveMemory` 的 `extra`（Task 10）。

- [ ] **Step 1: 讀懂現有注入點**

Run: `sed -n 1030,1090p src/run-session.ts` 與 `sed -n 20,50p src/prompt.ts`
Expected: 理解 `query` 怎麼來、`retrieved` 如何放進 prompt、以及 `<memory>` 索引區塊由誰呼叫。把「pipeline 且 solo」時略過 agent 自己的 `<memory>` 索引區塊的條件寫在**呼叫端**（不改 `prompt.ts` 的函式簽名，只決定要不要呼叫它）。

- [ ] **Step 2: 寫失敗的測試**（在 `test/solo-run.test.ts`，用該檔的 `setup()`、`mail()` 與 `runTeam({ project, task, runDir, soloAgent, invoker, log })`；prompt 取自 invoker 收到的 `i.systemPrompt` 與 `i.userPrompt`，見 `src/adapters/types.ts` 的 `WakeInput`）

```ts
/** `agents/<name>/{AGENT.md,persona.yaml,memory/}` under the test project's agents dir. */
function writePersona(project: ReturnType<typeof setup>["project"], name: string, o: { scope?: string[]; keywords?: string[]; memory?: Record<string, string> }) {
  const dir = path.join(project.paths.agentsDir, name);
  write(path.join(dir, "AGENT.md"), `# ${name}\n`);
  if (o.scope || o.keywords) write(path.join(dir, "persona.yaml"), `scope: ${JSON.stringify(o.scope ?? [])}\nkeywords: ${JSON.stringify(o.keywords ?? [])}\n`);
  for (const [f, text] of Object.entries(o.memory ?? {})) write(path.join(dir, "memory", f), `---\ntitle: ${f}\n---\n${text}\n`);
}
async function firstPrompt(taskText: string, pipeline: boolean): Promise<string> {
  const { project: p0, runDir } = setup();
  const project = { ...p0, pipeline: { enabled: pipeline, maxReviewRounds: 2 } };
  writePersona(project, "frontend", { scope: ["src/**"], keywords: ["rsuite"], memory: { "lint.md": "rsuite lint rule" } });
  const task = prepareTask({ text: taskText, cwd: env.root, runDir });
  let prompt = "";
  const invoker: Invoker = async (i) => {
    prompt = `${i.systemPrompt}\n${i.userPrompt}`;
    mail(i.project, "fe-member", "fe-member", "done", "all done");
    return OK;
  };
  await runTeam({ project, task, runDir, soloAgent: "fe-member", invoker, log: () => {} });
  return prompt;
}

it("pipeline: loads the selected persona's memory and not the agent's own MEMORY.md index", async () => {
  const prompt = await firstPrompt("change src/Button.tsx to use the rsuite Button", true);
  expect(prompt).toContain("rsuite lint rule");
  expect(prompt).not.toContain('index="MEMORY.md"');
});
it("pipeline: an estimate task loads no persona memory", async () => {
  expect(await firstPrompt("Estimate story points for LT-29210", true)).not.toContain("rsuite lint rule");
});
it("without the pipeline the MEMORY.md index is still loaded", async () => {
  expect(await firstPrompt("anything", false)).toContain('index="MEMORY.md"');
});
```

（`project.paths.agentsDir` 以 `src/config.ts:231` 的 `paths.agentsDir` 為準；若 `makeEnv().project()` 的 agents 目錄不在該處，沿用 `makeMemoryEnv`（`test/helpers.ts:91`）建立 memory 目錄的寫法。）

- [ ] **Step 3: 確認失敗**

Run: `npx vitest run test/solo-run.test.ts`
Expected: 新案例 FAIL

- [ ] **Step 4: 實作**

1. `src/task.ts`：task 檔 frontmatter 讀 `persona`（字串；`none` 表示關閉自動判斷），放進 `PreparedTask.persona?: string`。
2. 新增 `src/assemble.ts`（這個 task 的核心，純組裝、可注入檔案讀取）：

```ts
import fs from "node:fs";
import path from "node:path";
import { buildManifest, sha256Of, type ContextManifest, type ManifestItem } from "./context-manifest.js";
import { parsePersonaMeta, scorePersonas, selectPersona, type PersonaInput } from "./persona.js";

export interface AssembleInput {
  taskText: string;
  override?: string;
  round: number;
  /** Persona candidates: name, directory of `agents/<name>`, and its retrieval score already normalized to 0..1. */
  candidates: { name: string; dir: string; memory: number }[];
  instructionFiles: string[];
}
export interface Assembled {
  manifest: ContextManifest;
  persona?: { name: string; agentMd: string; memoryDir: string };
}

export function assemble(i: AssembleInput): Assembled {
  const inputs: PersonaInput[] = i.candidates
    .filter((c) => !c.name.endsWith("-reviewer"))
    .map((c) => {
      const f = path.join(c.dir, "persona.yaml");
      return { name: c.name, memory: c.memory, ...(fs.existsSync(f) ? { meta: parsePersonaMeta(fs.readFileSync(f, "utf8")) } : {}) };
    });
  const scores = scorePersonas(i.taskText, inputs);
  const chosen = i.override === "none" ? undefined : i.override ?? selectPersona(scores);
  const items: ManifestItem[] = i.instructionFiles.filter((f) => fs.existsSync(f)).map((f) => ({ kind: "instructions", source: f, sha256: sha256Of(fs.readFileSync(f, "utf8")), reason: "fixed" }));
  const dir = chosen ? i.candidates.find((c) => c.name === chosen)?.dir : undefined;
  const agentMd = dir ? path.join(dir, "AGENT.md") : undefined;
  if (chosen && agentMd && fs.existsSync(agentMd)) {
    items.push({ kind: "persona", source: agentMd, sha256: sha256Of(fs.readFileSync(agentMd, "utf8")), reason: i.override ? "override" : "scope+keywords+memory" });
  }
  const manifest = buildManifest({ round: i.round, items, candidates: scores, ...(chosen ? { selected: chosen } : {}), ...(i.override ? { override: i.override } : {}) });
  return { manifest, ...(chosen && dir ? { persona: { name: chosen, agentMd: path.join(dir, "AGENT.md"), memoryDir: path.join(dir, "memory") } } : {}) };
}
```

3. `src/run-session.ts`（Step 1 看到的 L1054 附近）：當 `project.solo && project.pipeline.enabled`：
   - 為每個候選 persona 以 `retrieveMemory(query, agent, settings, undefined, [{scope:"project", dir: <persona memory dir>}])` 取最高分，除以所有候選的最大值正規化（最大值為 0 時全為 0），作為 `memory`；
   - 呼叫 `assemble`，把 manifest 寫到 `runs/<id>/stages/01-assemble/`（`writeManifest`）；
   - 有選中 persona 時，把其 AGENT.md 全文與該根目錄的檢索結果放進 prompt，**並略過** agent 自己 `<memory>` 的 MEMORY.md 索引區塊；沒選中時只放檢索自 common 根目錄的結果。
4. 同一處記錄事件：`log("stage-start", {stage:"assemble"})`、`log("stage-end", {stage:"assemble", persona: chosen ?? null})`（Task 13 的 `stage-log.ts` 完成後改用它）。

- [ ] **Step 5: 跑測試**

Run: `npx vitest run test/solo-run.test.ts test/solo.test.ts test/memory-retrieval-wiring.test.ts && npm run typecheck && npm run lint`
Expected: PASS（未開 pipeline 的既有測試不變）

- [ ] **Step 6: Commit**

```bash
git add src test
git commit -m "feat(solo): assemble persona and memory per task instead of the fixed MEMORY.md index"
```

> **Phase B 可在此發版。** 發版前，用 LT-29210 與 2–3 個既有 run 的 task 文字離線跑 `scorePersonas`，檢查門檻 0.35／差距 0.1 是否合理，必要時調整預設並更新 Task 8 的測試。

---

## Phase C — 紀錄、patch base、monitor、文件

### Task 12: `doctor` 提示升級順序

**Files:**
- Modify: `src/doctor.ts`
- Test: `test/doctor.test.ts`

- [ ] **Step 1: 測試**：project.yaml 有 `solo.pipeline` 時，`doctor` 輸出一行 info：`solo.pipeline needs agent-lyceum >= <此版本>; older binaries reject the key`；沒有該 key 時不輸出。
- [ ] **Step 2: 實作**：在 `doctor` 讀到的 raw project 上檢查 `raw.solo?.pipeline`，加一筆 `{ level: "info", message }`。版本字串取 `package.json` 的 version。
- [ ] **Step 3: 跑 `npx vitest run test/doctor.test.ts`，通過後 commit** `feat(doctor): note the version needed by solo.pipeline`。

### Task 13: 階段事件寫入 `log.jsonl`

**Files:**
- Create: `src/stage-log.ts`
- Test: `test/stage-log.test.ts`

**Interfaces:**
- Produces: `stageLogger(log: (event: string, data?: Record<string, unknown>) => void)` 回傳 `{ start(stage, data?), end(stage, data?) }`，事件名為 `stage-start`／`stage-end`，資料一律帶 `schema_version: 1` 與 `stage`。

- [ ] **Step 1: 失敗的測試**

```ts
it("adds schema_version and stage to every event", () => {
  const seen: [string, Record<string, unknown>][] = [];
  const s = stageLogger((e, d) => seen.push([e, d ?? {}]));
  s.start("review", { round: 1 });
  s.end("review", { verdict: "pass" });
  expect(seen).toEqual([
    ["stage-start", { schema_version: 1, stage: "review", round: 1 }],
    ["stage-end", { schema_version: 1, stage: "review", verdict: "pass" }],
  ]);
});
```

- [ ] **Step 2: 實作**

```ts
type Log = (event: string, data?: Record<string, unknown>) => void;
export function stageLogger(log: Log) {
  return {
    start: (stage: string, data: Record<string, unknown> = {}) => log("stage-start", { schema_version: 1, stage, ...data }),
    end: (stage: string, data: Record<string, unknown> = {}) => log("stage-end", { schema_version: 1, stage, ...data }),
  };
}
```

- [ ] **Step 3:** 把 Task 7 的 `record` 與 Task 11 的 `log("stage-*")` 改走 `stageLogger`；`review-start`/`review-end`/`fix-*` 事件名改為 `stage-start`/`stage-end` 加 `stage: "review"|"fix"`（同步更新 Task 4、7 的測試斷言）。
- [ ] **Step 4:** `npx vitest run test/stage-log.test.ts test/solo-pipeline.test.ts test/solo-run.test.ts`，通過後 commit `feat(solo): stage events share one schema`。

### Task 14: `export` 指令

**Files:**
- Create: `src/export-run.ts`；Modify: `src/cli.ts`（註冊 `export <run>`）
- Test: `test/export-run.test.ts`

**Interfaces:**
- Produces: `exportRun(runDir: string): string[]`，回傳 JSONL 的每一行：`log.jsonl` 中 `stage-*`、`done`、`verify-*`、`review*` 事件，加上該 run 的 `stages/*/context-manifest.json`（包成 `{"event":"context-manifest", …}`）與 ledger 中該 run 的條目（`{"event":"review-ledger", …}`）。

- [ ] **Step 1: 失敗的測試**：建一個含 3 行 log、1 個 manifest 的暫存 run 目錄，斷言輸出行數、每行可 `JSON.parse`、含 `context-manifest` 事件，且不含與 stage 無關的雜訊事件（例如 `wake-start`）。
- [ ] **Step 2: 實作**：逐行讀 `log.jsonl`（同時讀 `log.1.jsonl` 若存在），以事件名白名單過濾；讀 `stages/*/context-manifest.json`；輸出 `string[]`。CLI 指令把它印到 stdout。
- [ ] **Step 3:** `npx vitest run test/export-run.test.ts test/cli.test.ts`，通過後 commit `feat(export): export a run's stage records as JSONL`。

### Task 15: patch base（排除 merge 進來的提交）

**Files:**
- Modify: `src/worktree.ts:1194-1195`（`finishLeadBranch`）與 `:1261`（`finishCheckoutBranch`）、`ResultBranch` 型別
- Modify: `src/review-submit.ts`（審查用 diff 的 base）
- Create: `src/patch-base.ts`
- Test: `test/patch-base.test.ts`

**Interfaces:**
- Produces: `patchBaseFor(dir: string, head: string, baseSha: string, baseRef?: string): string`：`baseRef` 存在且 `git merge-base head baseRef` 成功時回傳該 merge-base，否則回傳 `baseSha`。`ResultBranch.patch_base?: string`。

- [ ] **Step 1: 失敗的測試**（暫存 git repo）

```ts
it("excludes commits merged in from the base branch", () => {
  const repo = initRepo(); // main 上有 c1；helper：git init、設 identity、commit
  const base = git(repo, "rev-parse HEAD");
  git(repo, "checkout -b task");
  commit(repo, "agent.txt");
  git(repo, "checkout main"); commit(repo, "other.txt"); git(repo, "checkout task");
  git(repo, "merge --no-edit main");
  const head = git(repo, "rev-parse HEAD");
  expect(changedFiles(repo, base, head).sort()).toEqual(["agent.txt", "other.txt"]);          // the old behaviour: 2 files
  const pb = patchBaseFor(repo, head, base, "main");
  expect(changedFiles(repo, pb, head)).toEqual(["agent.txt"]);                                 // the agent's own work
});
it("falls back to baseSha without a base ref", () => {
  expect(patchBaseFor(repo, head, base)).toBe(base);
});
```

`initRepo`、`commit`、`git`、`changedFiles` 為測試檔內的小 helper（`execFileSync("git", …)`）。

- [ ] **Step 2: 確認失敗，再實作**

```ts
import { execFileSync } from "node:child_process";

/** Where the agent's own work starts: after a merge of the base branch into the task branch, the merge base moves up to that merge. */
export function patchBaseFor(dir: string, head: string, baseSha: string, baseRef?: string): string {
  if (!baseRef) return baseSha;
  try {
    return execFileSync("git", ["merge-base", head, baseRef], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || baseSha;
  } catch {
    return baseSha;
  }
}
```

- [ ] **Step 3: 接上**：在 `finishLeadBranch`／`finishCheckoutBranch` 計算 `files` 與 patch 時，用 `patchBaseFor(...)` 取代 `ws.base`／`baseSha` 作為 `git diff` 的左側；`ResultBranch` 仍保留原本的 `base`（review ledger 與 gate 依賴它），另加 `patch_base`。`submitReview` 組 diff 時（`diffOrUndefined(repo, base, head)` 與 `git diff --stat base head`）改用 `run.patch_base ?? base`。為此在 `collectFacts` 回傳 `patchBase`。
- [ ] **Step 4: 回歸**：`npx vitest run test/patch-base.test.ts test/review-submit.test.ts test/review-facts.test.ts test/checkout-finish.test.ts && npm run typecheck`。有既有測試斷言 files 數量時，確認沒有 merge 的情境結果不變。
- [ ] **Step 5: Commit** `fix(patch): exclude commits merged from the base branch from the patch and the review diff`。

### Task 16: monitor 待審區

**Files:**
- Modify: `src/status.ts`（約 L397 之後）、`src/status-watch.ts`
- Test: `test/status.test.ts`

**Interfaces:**
- Produces: `export const awaitsReview = (r: Pick<RunReport, "state" | "review" | "needsHumanReview">): boolean`：`state === "ended"` 且（`needsHumanReview === true` 或 `review` 為 `exhausted`／`fail`／`skipped`）。`RunReport` 增加 `review?`、`needsHumanReview?`，由 `RunState` 帶出。`isFinishedRun` 不改。

- [ ] **Step 1: 失敗的測試**

```ts
it("lists a completed run whose review is exhausted", () => {
  expect(awaitsReview({ state: "ended", review: "exhausted", needsHumanReview: true })).toBe(true);
  expect(awaitsReview({ state: "ended", review: "pass", needsHumanReview: false })).toBe(false);
  expect(awaitsReview({ state: "ended" })).toBe(false);
});
```

- [ ] **Step 2: 實作**，並在 `status` 的人類輸出加一區 `Needs review:`，列 run id、review 結果、原因（`reason` 取自 `pipeline-end` 事件，沒有就空白）。`status --json` 只新增欄位，不改既有欄位。
- [ ] **Step 3:** `npx vitest run test/status.test.ts test/status-watch.test.ts && npm run typecheck`，通過後 commit `feat(status): list runs that need a human review`。

### Task 17: 文件

**Files:**
- Modify: `docs/commands.md`、`docs/commands.zh-TW.md`、`docs/configuration.zh-TW.md`、`docs/how-it-works.md`、`docs/how-it-works.zh-TW.md`

- [ ] **Step 1:** 在 solo 段說明 pipeline 流程、`solo.pipeline`、`review`／`needs_human_review` 的意義與「completed 不等於已審查」。
- [ ] **Step 2:** 改寫 `docs/commands.md:429` 的「never another agent's memory」：pipeline 模式下 memory 檢索範圍是 common 加被選中的 persona；說明 `persona.yaml`、task 的 `persona:`／`persona: none`。
- [ ] **Step 3:** 說明 `export <run>`、`patch_base` 與 `status` 的待審區。
- [ ] **Step 4:** 升級順序（先發版再改 config）。
- [ ] **Step 5:** `npm run lint`（若有文件檢查腳本一併跑），commit `docs: solo pipeline`。

### Task 18（獨立）: 調查 wake-metrics 只涵蓋 6/10 輪

**Files:** `src/wake-metrics.ts`、`src/wake-metrics-read.ts`；若是 bug 則新增測試與修正。

- [ ] **Step 1:** 在 run `20261208T150939222Z-c96e0db85def173f04f6e54ed81ec13e` 的目錄（`~/agent-lyceum-config/…/runs/`）上跑 `npx agent-lyceum@latest eval wakes`（指令名以 `docs/commands.md` 為準），記下涵蓋的輪數。
- [ ] **Step 2:** 對照 `state.json` 的 `wakes` 與 `log.jsonl` 的 wake 事件，找出漏掉的輪是什麼條件（被跳過、被中斷、舊格式、log 輪替到 `log.1.jsonl` 等）。
- [ ] **Step 3:** 若是 bug：先寫重現的失敗測試，再修；若是設計如此：在 `docs/commands.md` 的 wake-metrics 段註明，並在此 task 結案。
- [ ] **Step 4:** 結果與是否修正，寫進 commit 訊息。

---

## Self-Review

**Spec coverage**

| Spec 章節 | Task |
|---|---|
| §3 流程與結果語意（review 兩輪、fix、`completed`＋`exhausted`＋`needs_human_review`） | 3、4、6、7 |
| §3 solo 不再因待審而 partial；verify 在 review 前 | 5（verify 沿用 `verifyDone`） |
| §4 assemble、persona 自動選取、sidecar、manifest、memory 範圍 | 8、9、10、11 |
| §5 紀錄、事件 schema、export | 13、14（階段目錄的 `meta.json` 見下） |
| §6 patch base | 15 |
| §7 monitor | 16 |
| §8 設定、升級順序、doctor | 1、12 |
| §2 指標問題 | 18（其餘已核對為定義差異） |
| 文件（含 `commands.md:429`） | 17 |

**已知缺口與偏離 spec 之處**

- Spec §5 的 `stages/NN-<stage>/meta.json`（runtime、model、token、耗時）本計畫只落實 assemble 的 `context-manifest.json` 與 `log.jsonl` 事件；review 階段的 runtime/model/usage 已在 review ledger（`reviewer_runtime`、`reviewer_model`、`usage`），impl/fix 的 wake 資料已在 `state.wakes`。`export` 會把這些來源合併輸出，因此不另寫 `meta.json`。若 eval 之後需要，再加。
- Spec §3 圖中的 `assemble → impl → verify → review` 在實作上是：assemble 在 impl 的 wake prompt 組裝時執行（Task 11）；verify 在 impl 的 `done` 被接受前由 `verifyDone` 執行；review 與 fix 是 run 結束後的 driver（Task 7）。順序與 spec 相同，但 review/fix 不是 run 內的階段。
- fix 階段重跑 persona 評分（spec §4.1）：driver 以 `RunOptions.followup` 重開 run，重開時 wake prompt 會再走一次 Task 11 的組裝，因此自然重評；manifest 的 `round` 欄位在重開時遞增（Task 11 實作時以 `state.reopened?.length` 填入）。

**Placeholder scan**：無 TBD。三處需「先讀再改」的接入點（Task 7 Step 1/5、Task 11 Step 1/4、Task 15 Step 3）已寫明要找的符號與要做的具體修改。

**Type consistency**：`LedgerView`／`NextStep`／`ReviewOutcome`／`LoopDeps`／`LoopResult`（Task 3–4）在 Task 7 沿用；`PersonaScore`（Task 8）在 Task 9 沿用；`RunState.review` 的值域（`pass|exhausted|fail|skipped`）與 `LoopResult.review` 一致；`ResolvedProject.pipeline`（Task 1）在 Task 5、11 使用。
