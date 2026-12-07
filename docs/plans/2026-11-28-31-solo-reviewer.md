# solo run 內接 reviewer 實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `run --agent <impl> --reviewer <name>` 讓實作、審查、退回修正留在同一個 run，不喚醒 lead。

**Architecture:** dispatcher 在實作者的 `done` 通過完成契約與 `verify` 之後，把這封 `done` 移出 outbox，再寄一封 `read_only: true` 的 `task` 給 reviewer。reviewer 只能回一封帶 `verdict` 的 `reply`。`pass` 才沿用現有的結束、`Reviewed-by` 與 `open_pr`。`changes_requested` 把意見留在實作者的 inbox，並讓下一次喚醒帶上原來的 session。純規則放在新的 `src/solo-review.ts`；`run-session.ts` 只負責在現有 settle 裡插入這個階段。

**Tech Stack:** TypeScript ESM、Node `fs`、Commander、Vitest（假 invoker，與 `test/solo-run.test.ts` 相同）、Biome。不新增依賴。

**來源:** [issue #189](https://github.com/gogogohuang/agent-lyceum/issues/189)。PR #190 的草稿 spec 被本計畫的決議取代；實作時依本計畫寫 `docs/specs/31-solo-reviewer.md`，不要把草稿裡「待確認」的句子原樣抄進去。

## Global Constraints

- Node >=20，macOS 與 Linux；不新增依賴。
- 不帶 `--reviewer` 的 solo run、team run、`call` 行為不變。既有 `test/solo-run.test.ts`、`test/solo-cli.test.ts`、`test/review-gate-run.test.ts` 保持通過，不斷言被改寫來遷就新流程。
- 第一版只有這一個旗標。不做 `project.yaml` 預設 reviewer、多位 reviewer、`call` 接 reviewer、對已結束的 run 事後補審（`resume` 不新增 `--reviewer`）。
- 退回上限固定 2。超過之後 outcome 是 `partial`，exit `2`（`exitCodeForOutcome` 既有行為）。
- 不強制 reviewer 用不同 runtime。相同時在啟動印一行 warn，審查仍進行。
- 舊 run 狀態必須可讀。沒有 `solo_review` 的 run 不進這個階段。
- 帶 reviewer 的新 run 寫 `schema_version: 5`。`CHECKOUT_SCHEMA_VERSION` 維持 4。舊版讀到 5 會拒絕，這是刻意的。
- 每個 Task 一個 commit。每個 commit 只跑 `npm run typecheck` 與該 Task 點名的測試。完整 `npm test && npm run lint && npm run check:docs` 只在 Task 9 跑。
- 發版不在本計畫內。

## 本計畫採用的答案

issue #189 裡尚未逐項確認的項目，以及評估時查出、草稿 spec 沒寫到的點，都在這裡定案。

| # | 採用 |
|---|---|
| D-01 | 旗標名 `--reviewer`。沒有 `--agent`、與 `--agent` 同名、不是專案成員：拒絕，exit `1`。不是成員的句子與 `soloProject` 相同：`Agent "<name>" is not a member of project "<project>" (members: …).` 只存在於 `team.yaml` 時，後面接同一句「改用 `call`」提示。 |
| D-02 | `RunState.solo_review` 記下 reviewer 與本段計數。`resume` 只讀 state，不接受新的 reviewer。 |
| D-03 | 實作者仍是 solo lead（不能寄信、不能 `ask`）。reviewer 用自己的 prompt，不走 `buildSoloSystemPrompt`。每次審查一封 parked done 寫一筆 `solo_review.record`（審查來源、wake id、勝出後的 reply id 與 verdict、已欠與已寄的提醒、phase `pending`、`judged` 或 `settled`）。初審、提醒、退回後的再審各是一次 reviewer wake：claim 時建立 `outbox/<reviewer>/<claim id>/`，把該 claim id 寫進 `record.wake`（`bound: true`）。prompt 與這次喚醒的可寫郵件路徑只指向這個目錄；reviewer 除此以外維持唯讀，guard 還原其他寫入。`prior` 不再寫入。舊 state 的 `prior` 仍可載入，但採納不看它。`bound` 不是 `true`，或檔案不在這個目錄（共用 outbox、較早 wake 的目錄、晚到的檔），都不採納，歸檔後沒有作用。同一目錄的第二封拒絕。resume 看這筆記錄，以及這個 wake 的目錄裡有沒有有效 reply。attempt 已是 `output_ready`、claim 仍是 `claimed`、而且沒有仍在 `started` 的 attempt 時，先把 claim 標成 ready 再路由，有效的 pass 留下。仍是 `started` 的 attempt 不升級，它的輸出不採納。沒有 `solo_review` 的 team 列不寫 `id` 或 `consumed`。 |
| D-04 | 順序：完成契約 → `verify`（有指令時）→ 送審。有 `solo_review` 時跳過 `crossRuntimeBlock`。沒有 `solo_review` 的 solo run 仍走現在的閘門，包含混合 runtime 時被退回再變成 `partial`。 |
| D-05 | 只有契約通過且 outcome 仍是 `completed` 才送審。`partial`／`blocked`／`failed`、verify 退回、verify 用盡後降成 `partial`，都直接結束。 |
| D-06 | 送審前不另做一次 commit。成員 worktree 本來就由 `snapshotBase` 從 lead 的工作區切出，未提交的變更也在裡面。`Reviewed-by` 仍在 `finishLead` 寫上。 |
| D-07 | `pass`：同一輪 settle 結束 run，exit `0`。`state.reviews` 沿用現有記錄。`open_pr` 只在這時生效。公開報告含這封 reply 的本文，以及 `Review verdict: pass.`。移到 `read/` 發生在 `review:settled` 之後，所以崩潰在該點時 reply 仍在 inbox，resume 重寫同一份再歸檔。終局 outcome、清掉 `pending_source`、`record.phase` 改成 `settled` 是同一次寫入。採納的 pass 只來自目前這筆 record 的 wake 目錄。attempt 已 `output_ready` 而 claim 尚未標成 ready 時，resume 先對齊再路由：這封 pass 留下，不再喚醒 reviewer。 |
| D-08 | `changes_requested` 且本段退回未滿 2：`done` 維持移出 outbox，reply 留在實作者 inbox，下一次喚醒帶原 session。勝出的 reply 寫進 record 之後，同一 wake 的另一封（含崩潰後仍留在 outbox 的 `pass`）不再結算。新的 `done` 開一筆新 record，並重跑契約、verify、審查。新的 reviewer wake 只採納自己目錄裡的 reply；較早 wake 的目錄與共用 outbox 裡的檔案不採納。提醒次數不因這份新報告歸零。 |
| D-09 | 本段已退回 2 次，下一次仍是 `changes_requested`：`partial`，exit `2`，`endReason = "done"`，清掉 `pending_source`，並把這封 reply 移到 `read/`。未解決的 reply 本文在 `review:settled` 之前寫進 `result.md`。崩潰在該點時，resume 從暫存報告與仍在 inbox 的 reply 重寫同一份，再移到 `read/`。狀態顯示本段的 `changes_requested`，不是「審查中」。這封 reply 必須在目前 wake 的目錄裡。 |
| D-10 | `verdict: fail` 不退回，直接 `partial`，`endReason = "done"`，清掉 `pending_source`，並把這封 reply 移到 `read/`。reply 本文寫進 `result.md` 與 `done-<n>.md`，和第三次 `changes_requested` 一樣。歸檔在 `review:settled` 之後。resume 從 record 與仍在 inbox 或 `read/` 的 reply 重寫同一份，不靠 `transition`。這封 reply 必須在目前 wake 的目錄裡。 |
| D-11 | 沒有 verdict（沒寄信、缺 reply 必備標題、沒有 `verdict`、寄給別人、寄了 `done`）：提醒是一封 `type: task`、`read_only: true`。欠下的提醒（`owed`）在 claim 提交前記下，所以崩潰在 `claim:marked`、計數還沒增加時，resume 仍會寄出。reviewer 已跑完、信還沒路由（`wake:ready`）時，resume 先依那個 ready claim 補上欠的提醒，再消費它的信。已計數、信還沒寄出的提醒，resume 用同一個序號重寄。提醒上限是本段的，不是每一份報告：修訂後的報告沿用 `sent`，`floor` 是開筆時已計的次數，只有 `sent > floor` 才重寄提醒。`nudges < 2` 才寄；已是 2 時這輪就結束，並把 `terminal: no-verdict` 寫進 record：`endReason = "done"`、`doneOutcome = "partial"`、note 含 `verdict`，並清掉 `pending_source`。一寫下這個終局就停止，不要落到 `idle`。崩潰在 `review:settled` 之後，resume 看到 `terminal: no-verdict` 就再關一次。phase 已是 `judged`、有 note、沒有 reply、沒有 verdict、也沒有 `terminal`，而且提醒次數已用盡的舊 v5，resume 收成 `done` / `partial`，不再喚醒。phase 仍是 `pending` 的沒有 verdict 不是這個形狀，仍然寄提醒。reopen 才把次數歸零。拒絕 reviewer 的信用 `reject(reason, false)`，不另寄 `type: failure`（那會讓下一次喚醒可寫，`integrateMember` 還會收進改動）。喚醒失敗走現有 retry／fallback；用盡後 `agent_failed`、outcome `failed`、exit `1`。審查 task 留在未讀，`resume` 重送。 |
| D-12 | runtime 相同只 warn。`verify.cross_runtime` 不因本功能改寫；只在這個 run 有 `solo_review` 時不呼叫 `crossRuntimeBlock`。 |
| D-13 | 送審與修正的喚醒都算進 `max_rounds`。`pending_source` 還在時，`max_rounds`、`agent_failed`、`cancelled`、`idle` 都把暫存報告寫進 `result.md`，note 另含 `review did not finish`。`max_rounds` 的 outcome 是 `partial`。 |
| D-14 | `plan.mode === "shared"`（非 git、沒有 commit、reftable）拒絕 `--reviewer`，exit `1`。這種目錄的唯讀喚醒只記錄改動、不還原。worktree 與 checkout 允許。 |
| D-15 | reviewer 不寫提案。`readOnlyPolicy` 本來就不把提案目錄放進可寫路徑。guard 在本批有 reviewer 時，只還原能歸給這個 run 自己的前綴的提案改動。別的 run 或 call 的前綴不動。另一個還在跑的 run 留下、又對不上這個 run 前綴的改動，維持 `guard-unattributable-cross-run`（保留、重新基準、不寄信）。只有實作者在跑的批次維持 spec 30。 |
| D-16 | 退回次數與「沒給 verdict」次數各用各的欄位，不共用 `done_rejections`。reopen 時兩者歸零，並刪掉 `record` 與 `transition`，新段不沿用上一筆。上一段的 `pass` 不讓這一段跳過審查。新的採納一律追加一列，絕不把 id 寫進已經存在、沒有 id 的舊列，也不用時間戳決定。replay 若看到 reviewer、verdict、subject 都對得上的那一列舊列，認得它已經記過，不再追加第二列。`Reviewed-by` 只取本段（`at` 不早於最後一次 reopen）的紀錄。schema 維持 5。沒有 `record` 的舊 v5 仍可載入，並用原來的 `transition` 走完。不帶 `--reviewer` 的 follow-up 任務信不包 `<user_task>`。契約不完整的第二封 `done` 不喚醒 reviewer，這在 `b72ce3f` 就已如此；`does not wake the reviewer for an invalid second done` 是這個既有行為的回歸控制。 |
| D-17 | reviewer 的提醒是新的 read-only task，session 依現況丟掉。實作者在帶 `solo_review` 的 run 裡，每次 `result.ok` 且有 `result.sessionId` 都寫入 `state.sessions`，並把 `session_mail` 改成這封信的 tag，不看 `agent.resume`（`fe-member` 沒有 `resume: true`，現行第 994 行因此不會存）。`keep_session` 為真時，`dropAgentSessions` 和 `retainSessionsForMail` 都不呼叫，並把已存的 session id 傳給這次喚醒。旗標在該次 `result.ok` 之後才刪。 |

## 流程

```mermaid
sequenceDiagram
  participant D as dispatcher
  participant I as 實作者
  participant R as reviewer
  D->>I: 原始任務
  I->>D: done，outcome completed
  Note over D: 契約通過，verify 通過，不跑 crossRuntimeBlock
  D->>D: 先寫暫存報告與 pending_source，再把 done 移出 outbox
  D->>R: task，read_only
  R->>D: reply，verdict
  alt pass
    D->>D: 結束，Reviewed-by，必要時才 open_pr
  else changes_requested 且未滿 2 次
    D->>I: reply 留在 inbox，下一次喚醒帶原 session
  else fail、第 3 次 changes_requested、或提醒 2 次仍無 verdict
    D->>D: partial，exit 2
  end
```

## File Structure

| 檔案 | 責任 |
|---|---|
| `src/solo-review.ts` | 參數檢查、shared 拒絕、狀態形狀、reviewer 寄出的信怎麼分類、本段 reviews 的篩選 |
| `src/solo.ts` | `soloReviewProject`：實作者維持一人團隊，reviewer 只能寄給實作者 |
| `src/prompt.ts` | `buildReviewerSystemPrompt`；`project.reviewer` 不走 solo 提示 |
| `src/run-store.ts` | `solo_review`、`STATE_SCHEMA_VERSION = 5`，checkout 仍是 4 |
| `src/run-session.ts` | 暫存 `done`、送審、verdict、退回時保留 session、`max_rounds` 的 note |
| `src/mailbox.ts` | reviewer 的 outbox 只放行一封合格 reply |
| `src/guard.ts` | 本批含 reviewer 時還原提案區 |
| `src/cli.ts` | `--reviewer`、preflight 兩人、同 runtime 的 warn |
| `src/status.ts` | 有審查時多一行；沒有時 JSON 鍵與現在相同 |
| `web/src/types.ts`、`web/src/client/view.ts`、`web/src/client/ProjectView.tsx` | 同一行審查狀態 |
| `docs/specs/31-solo-reviewer.md`、`docs/specs/README.md`、命令與 how-it-works、中英 README | 使用者看得到的說明 |

不改 `src/review-gate.ts` 的函式本體。跳過閘門是 `run-session` 在有 `solo_review` 時不呼叫它。

## Interfaces

後面的 Task 都用這些名字與型別。

```ts
export const SOLO_REVIEW_SCHEMA_VERSION = 5;
export const MAX_REVIEW_SEND_BACKS = 2;
export const MAX_REVIEW_NUDGES = 2;

export interface SoloReviewState {
  reviewer: string;
  send_backs: number;
  nudges: number;
  /** 移出 outbox 的那封 done。有值表示正在等 reviewer，實作者不會被喚醒。 */
  pending_source?: string;
  /** 下一次實作者喚醒要帶上已存的 session。喚醒成功後才刪。 */
  keep_session?: true;
  /** 已經用來收尾的 reviewer reply id。resume 不再判一次。 */
  consumed_reply?: string;
}

/** 人話的拒絕理由。通過時回 undefined。 */
export function rejectSoloReviewArgs(input: {
  agent?: string;
  reviewer?: string;
  projectName: string;
  members: readonly string[];
  globalAgents?: readonly string[];
}): string | undefined;

/** shared 回一句拒絕理由；worktree 與 checkout 回 undefined。 */
export function reviewerWorkspaceBlock(mode: "shared" | "worktree" | "checkout"): string | undefined;

export type ReviewerMail =
  | { kind: "verdict"; verdict: "pass" | "changes_requested" | "fail" }
  | { kind: "no-verdict" };

export function classifyReviewerMail(input: {
  type: string;
  to?: string;
  verdict?: string;
  body: string;
  implementer: string;
}): ReviewerMail;

/** `at` 早於本段起點的 review 不進 Reviewed-by，也不能當成這一段已通過。 */
export function reviewsInSegment<T extends { at: string }>(reviews: readonly T[], segmentStart: string): T[];
```

`ResolvedProject` 新增選用欄位 `reviewer?: string`。只有 `soloReviewProject` 會設。`RunOptions` 新增 `soloReviewer?: string`；`resume` 忽略它，改讀 `state.solo_review.reviewer`。

`rejectSoloReviewArgs` 的句子（測試用完整字串）：

| 情況 | 回傳 |
|---|---|
| 沒有 reviewer | `undefined` |
| 有 reviewer、沒有 agent | `` `--reviewer` needs `--agent <name>`. `` |
| 兩者同名 | `` `--reviewer` must name a different member than `--agent`. `` |
| 不是成員，也不在 global | `` Agent "qa" is not a member of project "demo" (members: fe-member, lead). `` `projectName` 用呼叫端的專案名。成員名單用傳入的 `members`，呼叫端不要自己排序 |
| 不是成員、但是 global | 上一句，後面空一格再接 `` "qa" is in the global library: use `agent-lyceum call qa` to run it outside the project. `` |

`reviewerWorkspaceBlock("shared")` 回：

`` `--reviewer` needs a git worktree or the project checkout. This run shares the project folder, so a reviewer's edits cannot be put back. ``

同 runtime 的 warn（CLI 印到 stderr，審查仍開始）：

`` warn   fe-member and qa-member use the same runtime (claude-code). The review still runs. ``

`max_rounds` 打在審查中途時，`outcome_note` 含 `review did not finish`。

## 測試裡的兩個人

`makeEnv()` 已有 `fe-member` 與 `qa-member`。實作者用 `fe-member`，reviewer 用 `qa-member`。要混合 runtime 時，照 `test/review-gate-run.test.ts` 把 `qa-member` 的 runtime 改成 `codex`。會跑完整 run 的測試先 `initGitRepo(env.repo)`，否則 `planWorkspace` 是 shared，`RunSession` 會在喚醒前拒絕。

reply 的本文用 `withSections("reply", subject)`（`test/helpers.ts`，`test/review-gate-run.test.ts` 已這樣用）。`done` 用 `FULL_DONE`。

---

### Task 1：參數、shared、狀態版本

**Files:**

- Create: `src/solo-review.ts`
- Modify: `src/run-store.ts`（`STATE_SCHEMA_VERSION`、`CHECKOUT_SCHEMA_VERSION`、`SoloReviewState`、`WireState`）
- Modify: `test/instances-store.test.ts`、`test/checkout-state.test.ts`（只改 schema 常數斷言）
- Test: `test/solo-review.test.ts`（新）

**Interfaces:**

- Consumes: 無
- Produces: 上面 Interfaces 裡除了 `classifyReviewerMail` 以外的匯出。`classifyReviewerMail` 在 Task 3。

- [ ] **Step 1: 寫會失敗的測試**

`test/solo-review.test.ts`：

```ts
import { describe, expect, it } from "vitest";
import { rejectSoloReviewArgs, reviewerWorkspaceBlock, reviewsInSegment, SOLO_REVIEW_SCHEMA_VERSION } from "../src/solo-review.js";
import { CHECKOUT_SCHEMA_VERSION, STATE_SCHEMA_VERSION } from "../src/run-store.js";

describe("solo review args", () => {
  const members = ["fe-member", "lead"];
  const base = { projectName: "demo", members };

  it("accepts a run with no reviewer", () => {
    expect(rejectSoloReviewArgs({ ...base, agent: "fe-member" })).toBeUndefined();
  });

  it("names the missing flag, the same person, a stranger, and a global-only agent", () => {
    expect(rejectSoloReviewArgs({ ...base, reviewer: "qa-member" })).toBe("`--reviewer` needs `--agent <name>`.");
    expect(rejectSoloReviewArgs({ ...base, agent: "fe-member", reviewer: "fe-member" })).toBe(
      "`--reviewer` must name a different member than `--agent`.",
    );
    expect(rejectSoloReviewArgs({ ...base, agent: "fe-member", reviewer: "qa" })).toBe(
      'Agent "qa" is not a member of project "demo" (members: fe-member, lead).',
    );
    expect(rejectSoloReviewArgs({ ...base, agent: "fe-member", reviewer: "qa", globalAgents: ["qa"] })).toBe(
      'Agent "qa" is not a member of project "demo" (members: fe-member, lead). "qa" is in the global library: use `agent-lyceum call qa` to run it outside the project.',
    );
  });

  it("refuses a shared folder and accepts a worktree or a checkout", () => {
    expect(reviewerWorkspaceBlock("shared")).toContain("cannot be put back");
    expect(reviewerWorkspaceBlock("worktree")).toBeUndefined();
    expect(reviewerWorkspaceBlock("checkout")).toBeUndefined();
  });

  it("keeps only reviews from this segment, and leaves checkout at schema 4", () => {
    const reviews = [
      { at: "2026-11-28T00:00:00.000Z", verdict: "pass" },
      { at: "2026-11-28T02:00:00.000Z", verdict: "changes_requested" },
    ];
    expect(reviewsInSegment(reviews, "2026-11-28T01:00:00.000Z")).toEqual([reviews[1]]);
    expect(reviewsInSegment(reviews, "")).toEqual(reviews);
    expect(SOLO_REVIEW_SCHEMA_VERSION).toBe(5);
    expect(STATE_SCHEMA_VERSION).toBe(5);
    expect(CHECKOUT_SCHEMA_VERSION).toBe(4);
  });
});
```

- [ ] **Step 2: 跑測試，確認失敗**

Run: `npx vitest run test/solo-review.test.ts`

Expected: FAIL，`../src/solo-review.js` 不存在。

- [ ] **Step 3: 實作**

`src/solo-review.ts` 照 Interfaces 與句子表。`reviewsInSegment`：`segmentStart` 是空字串時整列都算本段；否則留 `at >= segmentStart`。

`src/run-store.ts`：

- `STATE_SCHEMA_VERSION` 改成 `5`。
- `CHECKOUT_SCHEMA_VERSION` 改成字面 `4`，不再等於 `STATE_SCHEMA_VERSION`。註解寫明 v5 只給帶 reviewer 的 run。
- `RunState` 加 `solo_review?: SoloReviewState`。
- `WireState` 加 `solo_review: z.object({ reviewer: z.string(), send_backs: z.number().int().min(0), nudges: z.number().int().min(0), pending_source: z.string().optional(), keep_session: z.literal(true).optional(), consumed_reply: z.string().optional() }).optional()`。

`newRunState` 仍寫 schema 2。升到 5 是 Task 5 在有 reviewer 時做。

- [ ] **Step 4: 跑測試**

`test/instances-store.test.ts` 的「reads up to v4」改成讀到 v5，並斷言 `CHECKOUT_SCHEMA_VERSION` 是 4、`newRunState` 仍是 2。`test/checkout-state.test.ts` 的「a v5 state is refused」改成：這個版本讀 v5；`assertSupportedVersion(5, 4, …)` 仍丟錯（舊版讀到 v5 會拒絕）；`assertSupportedVersion(6, 5, …)` 丟錯；`assertSupportedVersion(5, 5, …)` 不丟。checkout run 仍寫成 4 的其餘斷言不要改成 5。

Run: `npm run typecheck && npx vitest run test/solo-review.test.ts test/run-store.test.ts test/instances-store.test.ts test/checkout-state.test.ts`

Expected: PASS。舊狀態仍可讀。

- [ ] **Step 5: Commit**

```bash
git add src/solo-review.ts src/run-store.ts test/solo-review.test.ts test/instances-store.test.ts test/checkout-state.test.ts
git commit -m "$(cat <<'EOF'
feat: check solo reviewer arguments before a run starts

EOF
)"
```

---

### Task 2：衍生專案與 reviewer 提示

**Files:**

- Modify: `src/solo.ts`、`src/config.ts`（`ResolvedProject.reviewer?`）、`src/prompt.ts`
- Test: `test/solo-review.test.ts`（加案例）

**Interfaces:**

- Consumes: Task 1 無須直接呼叫；`soloProject`
- Produces: `soloReviewProject(project, implementer, reviewer): ResolvedProject`。它先呼叫 `soloProject(project, implementer)`，再把 `reviewer` 設上，並把該成員改成 `canMessage: [implementer]`、`canAskUser: false`、`canEditAgentMd: false`。`buildReviewerSystemPrompt(project, agent): string`。

- [ ] **Step 1: 寫會失敗的測試**

在 `test/solo-review.test.ts` 加一個 `describe`。用 `makeEnv()` 取得 `env.project()`。

```ts
it("keeps the implementer solo and lets the reviewer mail only that person", () => {
  const project = soloReviewProject(env.project(), "fe-member", "qa-member");
  expect(project.solo).toBe("run");
  expect(project.lead).toBe("fe-member");
  expect(project.reviewer).toBe("qa-member");
  expect(project.agents["fe-member"]).toMatchObject({ canMessage: [], canAskUser: false, canEditAgentMd: false });
  expect(project.agents["qa-member"]).toMatchObject({ canMessage: ["fe-member"], canAskUser: false, canEditAgentMd: false });
});

it("tells the reviewer to send one verdict reply, and still tells the implementer they work alone", () => {
  const project = soloReviewProject(env.project(), "fe-member", "qa-member");
  const reviewer = buildSystemPrompt(project, project.agents["qa-member"]!);
  const author = buildSystemPrompt(project, project.agents["fe-member"]!);
  expect(reviewer).toContain("reviewing **fe-member**");
  expect(reviewer).toContain("verdict: pass");
  expect(reviewer).toContain("changes_requested");
  expect(reviewer).toContain("fail");
  expect(reviewer).toContain("## Open items");
  expect(reviewer).not.toContain("type: done");
  expect(author).toContain("working alone");
  expect(author).toContain("send `type: done` again");
});
```

`buildSystemPrompt` 在 `project.solo` 時目前一律走 solo 提示。這個測試會失敗在 reviewer 的提示仍寫著 `working alone` 與 `type: done`。

- [ ] **Step 2: 跑測試，確認新案例失敗**

Run: `npx vitest run test/solo-review.test.ts -t "implementer solo"`

Expected: FAIL，`soloReviewProject` 尚未 export。第二個案例一起跑也可以。

- [ ] **Step 3: 實作**

`soloReviewProject` 在 `soloProject` 之後覆寫 reviewer 的三個權限並設 `reviewer`。實作者的 `canMessage` 維持 `[]`。

`buildSystemPrompt`：`project.solo && agent.name === project.reviewer` 時回 `buildReviewerSystemPrompt`，其餘 solo 維持 `buildSoloSystemPrompt`。

reviewer 提示要寫明：

- 你是 `agent.name`，正在審查 `project.lead` 的工作，目錄是 `repoDirFor`。
- 這個喚醒是唯讀的。改過的路徑會被還原。
- 結束時只在自己的 outbox 放一封 `type: reply`、`to:` 為實作者、frontmatter 有 `verdict: pass | changes_requested | fail` 的信。本文要有 `## Changes`、`## Verification`、`## Open items`、`## Risks`（`src/format.ts` 的 `REQUIRED_SECTIONS.reply`）。
- `pass` 表示你做過檢查。唯讀喚醒寫不了 build cache；做不到的檢查寫在 reply 裡。
- 不寄 `done`、不 `ask`、不改 `AGENT.md`、不寫提案或 records。

實作者的 solo 提示加一句：審查退回時，inbox 會有一封 reply，修好後再寄一次 `type: done`。這句用 `send \`type: done\` again`，測試就鎖得住，也不必出現 `reviewing`。

不要把 `## Proposals` 放進這份提示。`proposalRules` 只留給 solo 提示。

- [ ] **Step 4: 跑測試**

Run: `npm run typecheck && npx vitest run test/solo-review.test.ts test/solo.test.ts`

Expected: PASS。`test/solo.test.ts` 的 solo 提示沒有 `reviewing`。

- [ ] **Step 5: Commit**

```bash
git add src/solo.ts src/config.ts src/prompt.ts test/solo-review.test.ts
git commit -m "$(cat <<'EOF'
feat: give a solo run's reviewer its own prompt

EOF
)"
```

---

### Task 3：路由器只放行一封 verdict

**Files:**

- Modify: `src/solo-review.ts`（`classifyReviewerMail`）、`src/mailbox.ts`
- Test: `test/solo-review-mail.test.ts`（新）

**Interfaces:**

- Consumes: `classifyReviewerMail`
- Produces: 每一次 `routeOutboxes` 呼叫裡，`project.reviewer === sender.name` 時只投遞第一封 `kind: "verdict"` 的 reply。其餘 `reject(reason, false)`，理由含 `only one reply with a verdict`，不寄 `failure`。缺 `REQUIRED_SECTIONS.reply` 的標題也算 `no-verdict`，不走「退回兩次後帶警告投遞」。reviewer 的 verdict reply 不呼叫 `earlierDuplicate`。

- [ ] **Step 1: 寫會失敗的測試**

用 `makeEnv()`、`soloReviewProject(env.project(), "fe-member", "qa-member")`，再 `bindRunProject` 到一個 run 目錄（照 `test/solo-run.test.ts` 的 `runDir`）。對 `qa-member` 的 outbox 各寫一封信，呼叫現有的 `routeOutboxes`。

案例：

1. `type: reply`、`to: fe-member`、`verdict: pass`、本文是 `withSections("reply", "looks good")`：`delivered` 有這一封，`verdict` 是 `pass`。
2. 同一封把 `verdict` 拿掉：`rejected` 的理由含 `only one reply with a verdict`，`delivered` 是空的。
3. `type: done`：同樣拒絕。
4. `to:` 寫成 `lead`：同樣拒絕。
5. `verdict: ship`：同樣拒絕。
6. 同一輪兩封都合格：第一封投遞，第二封拒絕，理由含同一句。
7. `fe-member` 的 `done` 仍可投遞（`route.done` 有值）。這個案例確保實作者沒被新規則牽連。
8. 合格 reply 缺 `## Open items`：拒絕，理由含 `only one reply with a verdict`，reviewer 的 inbox 沒有 `type: failure`。
9. 先投遞一封 `verdict: changes_requested`、本文用 `withSections("reply", "same text")`，再投遞一封本文相同、`verdict: pass` 的 reply：第二封仍在 `delivered`。

- [ ] **Step 2: 跑測試，確認失敗**

Run: `npx vitest run test/solo-review-mail.test.ts`

Expected: FAIL。沒有 `verdict` 的 reply 目前會被當成一般信投遞。

- [ ] **Step 3: 實作**

`classifyReviewerMail` 多收 `body: string`。`type === "reply"`、`to === implementer`、`verdict` 是那三個值之一、而且 `missingSections("reply", body)` 是空的，才是 `verdict`。其他都是 `no-verdict`。

`routeOutboxes` 在處理 `project.reviewer` 的 outbox 時先分類，而且跳過 `earlierDuplicate`。`no-verdict` 與這一次呼叫裡第二封以後的 verdict 都 `reject(reason, false)`。理由固定含 `only one reply with a verdict`。不要寄 `failure`，也不要走一般的缺標題放行。第一封合格 reply 走原本的投遞，讓 `run-session` 既有的 `state.reviews` 記錄還用得上。「第一封」只算這一次 `routeOutboxes`，下一輪的新 reply 可以再投遞。

- [ ] **Step 4: 跑測試**

Run: `npm run typecheck && npx vitest run test/solo-review-mail.test.ts test/mailbox.test.ts`

Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/solo-review.ts src/mailbox.ts test/solo-review-mail.test.ts
git commit -m "$(cat <<'EOF'
feat: accept only one verdict reply from a solo reviewer

EOF
)"
```

---

### Task 4：reviewer 寫不成提案

**Files:**

- Modify: `src/guard.ts`（`checkProposals`）
- Test: `test/guard-proposals.test.ts`（只加案例）

**Interfaces:**

- Consumes: `project.reviewer`、既有 `checkProposals`
- Produces: 本批 `running` 含 `project.reviewer` 時，提案區的新增與修改都還原。本批只有實作者時，spec 30 的自家前綴規則不變。

- [ ] **Step 1: 寫會失敗的測試**

沿用 `test/guard-proposals.test.ts` 的建檔方式。專案改成 `soloReviewProject(..., "fe-member", "qa-member")`。

1. `running` 是 `[qa-member]`，提案檔名是這個 run 的短 id 前綴、`status: proposed`：檢查後檔案不在，違規的 `action` 是 `removed`。
2. `running` 是 `[fe-member]`，同一種檔：檔案留下。這是 spec 30 的既有允許。
3. 沒有 `project.reviewer` 的 solo 專案，既有案例不要改。

- [ ] **Step 2: 跑測試，確認新案例失敗**

Run: `npx vitest run test/guard-proposals.test.ts -t "reviewer"`

Expected: FAIL。reviewer 寫的前綴檔目前會被留下，因為 guard 只認前綴。

- [ ] **Step 3: 實作**

`checkProposals` 在 `other.length` 的 unattributed 分支之前：若 `this.project.reviewer` 有值且 `running` 裡有這個名字，這筆改動還原，不進 `unattributed`。只有實作者的批次走原本的前綴規則。`project.reviewer` 未設定時，函式與現在相同。加一個案例：`other.length > 0` 且 running 含 reviewer 時，提案檔仍被移除。

- [ ] **Step 4: 跑測試**

Run: `npm run typecheck && npx vitest run test/guard-proposals.test.ts`

Expected: PASS，含既有案例。

- [ ] **Step 5: Commit**

```bash
git add src/guard.ts test/guard-proposals.test.ts
git commit -m "$(cat <<'EOF'
feat: revert proposals a solo reviewer writes

EOF
)"
```

---

### Task 5：pass 留在同一個 run

**Files:**

- Modify: `src/run-session.ts`、`src/run-store.ts`（新 run 有 reviewer 時寫 schema 5）
- Test: `test/solo-review-run.test.ts`（新）

**Interfaces:**

- Consumes: `soloReviewProject`、`SoloReviewState`、`SOLO_REVIEW_SCHEMA_VERSION`、Task 3 的投遞
- Produces: `RunOptions.soloReviewer`。有這欄時，實作者的 `completed` done 在契約與 verify 通過後不結束 run；reviewer 被喚醒一次；`verdict: pass` 後 `endReason === "done"`、`outcome === "completed"`、`state.reviews` 有一筆 `pass`。`schema_version` 是 5。

- [ ] **Step 1: 寫會失敗的測試**

`test/solo-review-run.test.ts`。`initGitRepo(env.repo)`。`runTeam({ project, task, runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker, log: () => {} })`。

invoker 依 `i.agent.name`：

- `fe-member`：把 `FULL_DONE` 的 `done` 寫進自己的 outbox。記錄 `i.systemPrompt`。
- `qa-member`：斷言 `i.policy` 存在（唯讀政策），`i.systemPrompt` 含 `reviewing **fe-member**`，然後寫一封 `verdict: pass` 的 reply 給 `fe-member`，本文用 `withSections("reply", "pass")`。

斷言：

- 喚醒順序是 `["fe-member", "qa-member"]`。
- `summary.outcome` 是 `completed`，`summary.endReason` 是 `done`。
- `loadRunState(runDir).schema_version` 是 `5`。
- `loadRunState(runDir).reviews` 有一筆 `reviewer: "qa-member"`、`verdict: "pass"`。
- `loadRunState(runDir).solo_review.reviewer` 是 `qa-member`，沒有 `pending_source`。
- 實作者的 system prompt 含 `working alone`。

- [ ] **Step 2: 跑測試，確認失敗**

Run: `npx vitest run test/solo-review-run.test.ts`

Expected: FAIL。現在實作者的 `done` 會直接結束，`qa-member` 不會被喚醒。

- [ ] **Step 3: 實作**

建構時：`soloReviewer` 有值就 `soloReviewProject`，並設 `state.solo_review = { reviewer, send_backs: 0, nudges: 0 }`。`schema_version = SOLO_REVIEW_SCHEMA_VERSION` 要寫在 `run-session.ts` 裡把 checkout run 設成 4 的那行之後，否則帶 reviewer 的 checkout 會被蓋回 4。`resume` 已有 `solo_review` 時沿用，不再讀 `soloReviewer`。

`plan.mode === "shared"` 且有 reviewer：在寫 state 之前丟出 `reviewerWorkspaceBlock` 的那句。git 測試不會走到這裡。

settle 裡，有 `state.solo_review` 時先看 `route.done` 的 `sourceIdOf` 是不是已存的 `pending_source`。是的話跳過契約、閘門與 verify，只補下面的移檔與 `deliverOnce`。這封 done 的契約通過、outcome 是 `completed`、verify 沒有把它退回或降級時：

1. 不呼叫 `crossRuntimeBlock`。
2. 不設 `endReason`，先不寫 `result.md`，不設 `openPrRequested`。
3. 照現有 done 的 `report` 字串（含 Outcome、advisory、本文、驗證段落）算好，和 subject、body、`open_pr` 一起 atomicWrite 到 `<runDir>/pending-done.md`。同一輪 `saveState` 寫下 `pending_source`。然後才把 outbox 的 done 移到 `mail/outbox/<agent>/parked/`（新目錄，不用 `rejected/`）。
4. `deliverOnce`，source key 是 `solo-review:${source}`，`to` 是 reviewer，`type: "task"`，`read_only: true`，`from: "dispatcher"`。本文含原始任務與 done 報告。

下一輪 reviewer 的 reply 被投遞後，若 `verdict` 是 `pass` 且 `reviewsInSegment` 裡有這個 reviewer 的 `pass`：把 `pending-done.md` 同時寫成 `result.md` 與 `done-${n}.md`，還原 `doneMessage`（subject 與 body），把這封 reply 移到實作者 inbox 的 `read/`，然後 `endReason = "done"`，`doneOutcome = "completed"`。`open_pr` 只在這時從暫存的 frontmatter 讀。`commitClaim` 只會把 reviewer 讀過的審查 task 標成已讀，不會動剛投進實作者 inbox 的 reply。

`pending_source` 有值時，`pendingAgents` 不要選實作者。reviewer 有未讀信才會被選到。

`finishLead` 的 `trailers({ reviews })` 改傳 `reviewsInSegment(state.reviews ?? [], 最後一次 reopen 的 at 或 "")`。沒有 reviewer 的 run 仍傳整列 `state.reviews`。

- [ ] **Step 4: 跑測試**

Run: `npm run typecheck && npx vitest run test/solo-review-run.test.ts test/solo-run.test.ts`

Expected: PASS。不帶 reviewer 的 solo 仍只喚醒一個人。

- [ ] **Step 5: Commit**

```bash
git add src/run-session.ts src/run-store.ts test/solo-review-run.test.ts
git commit -m "$(cat <<'EOF'
feat: review a solo run before its done ends the run

EOF
)"
```

---

### Task 6：退回、失敗、沒有 verdict、留下 session

**Files:**

- Modify: `src/run-session.ts`（`wake` 裡決定 `sessionId` 的地方，約第 964 行）
- Test: `test/solo-review-run.test.ts`（加案例）

**Interfaces:**

- Consumes: `SoloReviewState.keep_session`、`send_backs`、`nudges`、`MAX_REVIEW_SEND_BACKS`、`MAX_REVIEW_NUDGES`
- Produces: 下面五種結局。帶 `solo_review` 的實作者，`result.ok` 且有 `result.sessionId` 時寫入 `state.sessions[sessionKey]`，並把 `session_mail` 改成這封信的 tag。不看 `agent.resume`（約第 994 行現在有這個條件，`fe-member` 因此存不到 `sess-1`）。`keep_session` 為真時不呼叫 `dropAgentSessions`，也不呼叫 `retainSessionsForMail`。`sessionId` 的那一行（約第 964 行）在重試、redo、或這個旗標時，把已存的 id 傳給 invoker。旗標在這次 `result.ok` 之後才刪。喚醒被取消或在這之前打到 `max_rounds` 時旗標留著。

- [ ] **Step 1: 寫會失敗的測試**

五個案例，都用 git repo 與 `soloAgent`／`soloReviewer`。

1. **退回一次再 pass。** 測試開始前斷言 `project.agents["fe-member"].resume` 是 `false`。不要用 `editProjectYaml` 把它改成 `true`，否則測不到「沒有 `resume` 也要存 session」。reviewer 第一次回 `changes_requested`，實作者第二次再寄 `done`，reviewer 第二次回 `pass`。喚醒順序是 `fe-member`、`qa-member`、`fe-member`、`qa-member`。第一次 invoker 回 `{ ...OK, sessionId: "sess-1" }`。第二次喚醒實作者時，invoker 收到的 `sessionId` 必須是 `"sess-1"`。`summary.outcome` 是 `completed`。`solo_review.send_backs` 是 `1`。`state.reviews` 最後一筆是 `pass`。
2. **第三次仍是 changes_requested。** 三次 reply 的本文都用 `withSections("reply", "same text")`，只有 verdict 不同也不行：三次都是 `changes_requested`。前兩次退回都讓實作者再寄 `completed` done。`summary.outcome` 是 `partial`，`endReason` 是 `done`，`outcomeNote` 含 `changes_requested`，`result.md` 含這封 reply 的本文。`send_backs` 是 `2`。`pending_source` 沒有值。最後一封 reply 在實作者 inbox 的 `read/`，不在未讀。這條同時鎖住「相同本文的第二次 verdict 仍投遞」。
3. **fail。** reviewer 回 `fail`。只喚醒兩次。`endReason` 是 `done`，`outcome` 是 `partial`，`send_backs` 是 `0`。實作者沒有第二次喚醒。`pending_source` 沒有值。
4. **沒有 verdict。** reviewer 每次都回傳 OK 但不寫信。喚醒順序是三次 `qa-member`（第一次是審查 task，後兩次是提醒）。第三次之後 run 結束。`endReason` 是 `done`，不是 `idle`。`nudges` 是 `2`。`outcome` 是 `partial`。`outcomeNote` 含 `verdict`，不含 `review did not finish`。`pending_source` 沒有值。第二次與第三次喚醒的 `i.policy` 存在。結束時 `state.implementers` 沒有 `qa-member`。
5. **提醒維持唯讀。** 與案例 4 同一條斷言即可，不必再寫一個案例。

每個案例的 `done_rejections` 都是 `undefined` 或 `0`。退回沒有去佔完成契約的次數。

- [ ] **Step 2: 跑測試，確認失敗**

Run: `npx vitest run test/solo-review-run.test.ts -t "changes_requested|fail|no verdict"`

Expected: FAIL。目前只有 pass 會結束。

- [ ] **Step 3: 實作**

同一輪 settle 看到本段新的 verdict 時：

- `changes_requested` 且 `send_backs < 2`：`send_backs += 1`，清 `pending_source`，設 `keep_session: true`，reply 留在實作者 inbox，不設 `endReason`。
- `changes_requested` 且 `send_backs >= 2`：`partial`，note 含 `changes_requested`，`result.md` 接上 reply 本文，`endReason = "done"`，清掉 `pending_source`，並把這封 reply 移到 `read/`。不清的話 Task 9 會一直顯示「審查中」。
- `fail`：同樣設 `endReason = "done"`、`doneOutcome = "partial"`，清掉 `pending_source`，並把這封 reply 移到 `read/`。不增加 `send_backs`，不設 `keep_session`。

只在本批有 reviewer、而且該次 `results` 是 `ok`、又沒有投遞出 verdict 時才計 `nudges`。`recover` 的 `settle([], [])` 不計。`nudges < 2` 時加一，並 `deliverOnce` 一封 `type: "task"`、`read_only: true`、`from: "dispatcher"`，source key 是 `solo-review-nudge:${pending_source}:${nudges}`，本文重述要一封帶 verdict 的 reply。`pending_source` 保留。已是 2 時與第 3 次 `changes_requested` 相同：`doneOutcome = "partial"`，note 含 `verdict`，`endReason = "done"`，清掉 `pending_source`。這條沒有 verdict reply 可移。不要留到下一圈變成 `idle`（`endOutcome("idle")` 會換成另一句 note，Task 8 又會把還留著的 `pending_source` 寫成 `review did not finish`）。

`wake`：帶 `solo_review` 且這次是實作者時，`result.ok && result.sessionId` 就寫 `state.sessions[sessionKey]` 與 `session_mail`，刪掉 `agent.resume` 這個條件。`keep_session` 為真時，第 884 行那個 `if (agent.resume)` 整段（`dropAgentSessions` 與 `retainSessionsForMail`）都跳過，並記住這次要帶 session。約第 964 行：重試、redo、或這個旗標，三者任一就傳 `state.sessions[sessionKey]`。`result.ok` 之後才刪旗標。

reviewer 的提醒是新的 task，維持現況：新信會 `dropAgentSessions`。不要為 reviewer 設 `keep_session`。這封 task 必須 `read_only: true`，這樣 `wakeIsReadOnly` 才會套上 `readOnlyPolicy`，settle 才不會 `integrateMember`。

- [ ] **Step 4: 跑測試**

Run: `npm run typecheck && npx vitest run test/solo-review-run.test.ts`

Expected: PASS，含 Task 5 的 pass 案例。

- [ ] **Step 5: Commit**

```bash
git add src/run-session.ts test/solo-review-run.test.ts
git commit -m "$(cat <<'EOF'
feat: send a solo review back to the same session

EOF
)"
```

---

### Task 7：不送審的 done，以及沒有 reviewer 的閘門

**Files:**

- Modify: `src/run-session.ts`（只在有 `solo_review` 時跳過閘門；其餘路徑不送審）
- Test: `test/solo-review-run.test.ts`、`test/review-gate-run.test.ts`（加一個案例，不改既有案例）

**Interfaces:**

- Consumes: 既有 `crossRuntimeBlock`、verify 的退回
- Produces: `outcome` 不是 `completed` 的 done 不喚醒 reviewer。沒有 `soloReviewer` 的混合 runtime 專案，行為與 `test/review-gate-run.test.ts` 現在的案例相同。有 reviewer 時，實作者的第一封 `completed` done 不會因為跨 runtime 被退回。

- [ ] **Step 1: 寫會失敗的測試**

1. 實作者寄 `outcome: partial` 的 done（標題只需要 `## Result` 與 `## Not done`，照 `src/format.ts` 的契約）。喚醒名單只有 `fe-member`。`outcome` 是 `partial`。
2. 專案設一個一定失敗的 `verify.commands`（`run: "false"`）。實作者寄 `completed`。verify 退回次數用盡前，reviewer 不被喚醒。用盡後 `outcome` 是 `partial`，喚醒名單仍只有實作者。這條可以只斷言「在 reviewer 出現之前，invoker 看到的名字沒有 `qa-member`」。
3. 在 `test/review-gate-run.test.ts` 加：`soloAgent: "fe-member"`、不帶 `soloReviewer`、`qa-member` 的 runtime 是 `codex`、實作者每次都寄 `completed`。`outcome` 是 `partial`，`outcomeNote` 含 `verdict: pass`，`done_rejections` 是 `2`。這把「沒有 reviewer 的 solo 仍受閘門」釘住。
4. 同一個混合 runtime 專案，改為 `soloReviewer: "qa-member"`，reviewer 回 `pass`。`outcome` 是 `completed`。`done_rejections` 不是 `2`。

- [ ] **Step 2: 跑測試，確認新案例裡該失敗的那條失敗**

Run: `npx vitest run test/solo-review-run.test.ts test/review-gate-run.test.ts -t "partial|cross-runtime|solo"`

Expected: 案例 3 在實作前可能已經通過（這是現況）。案例 4 會失敗：閘門會先把 done 退回，reviewer 的 pass 接不上。以案例 4 的 FAIL 為準。

- [ ] **Step 3: 實作**

有 `solo_review` 時，契約通過且 `contract.outcome === "completed"` 的分支不要呼叫 `crossRuntimeBlock`。沒有 `solo_review` 時，呼叫與參數與現在相同。

`contract.outcome` 不是 `completed`，或 verify 回 `rejected`／`exhausted`：維持現有結束路徑，不寫 `pending_source`，不 `deliverOnce` 給 reviewer。

- [ ] **Step 4: 跑測試**

Run: `npm run typecheck && npx vitest run test/solo-review-run.test.ts test/review-gate-run.test.ts test/solo-run.test.ts`

Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/run-session.ts test/solo-review-run.test.ts test/review-gate-run.test.ts
git commit -m "$(cat <<'EOF'
feat: send only a completed solo done to its reviewer

EOF
)"
```

---

### Task 8：resume、輪次上限、open_pr

**Files:**

- Modify: `src/run-session.ts`
- Test: `test/solo-review-run.test.ts`

**Interfaces:**

- Consumes: `deliverOnce` 的 source key `solo-review:${source}`、`pending_source`、`keep_session`
- Produces: 下面五個案例的行為。reopen 時 `send_backs` 與 `nudges` 歸零，`pending_source`、`keep_session`、`consumed_reply` 清掉；上一段的 `pass` 不讓新的一段跳過審查。

- [ ] **Step 1: 寫會失敗的測試**

1. **中斷後 resume。** 照 `test/solo-run.test.ts` 的 `AbortController`：reviewer 被喚醒時 abort，invoker 回 `CANCELLED`。只回 `CANCELLED`、不 abort 的話，審查信會回到未讀，迴圈不會停。`endReason` 是 `cancelled`。`pending_source` 有值，`result.md` 含 `## Result`。第二次 `runTeam({ resume: loadRunState(runDir) })`，reviewer 回 `pass`。實作者不被再次喚醒。`outcome` 是 `completed`。`summary.doneMessage` 有值，`done-1.md` 存在。審查 task 在 inbox 與 read 裡 basename 含 `dispatcher` 的只有一封。
2. **verdict 已投遞、state 還沒存。** 用 `setFaultHook`（`src/message-store.ts`，`test/verify.test.ts` 已這樣用）在 `route:moved` 丟錯，模擬 reply 已進 inbox、`state.reviews` 還沒寫盤。resume 後不得以 `idle` 結束。`outcome` 是 `completed`。`state.reviews` 有一筆 `reviewer: "qa-member"`、`verdict: "pass"`（這筆是收尾時補上的，不是崩潰前那輪留下的）。`solo_review.consumed_reply` 等於那封 reply 的 id。`afterEach` 要 `setFaultHook(undefined)`。
3. **max_rounds。** `project.dispatcher.max_rounds` 設成 `1`。實作者的 done 用掉第 1 輪，reviewer 還沒醒 run 就停。`endReason` 是 `max_rounds`，`outcome` 是 `partial`，`outcomeNote` 含 `review did not finish`，`result.md` 含實作者 done 的 `## Result`。
4. **open_pr 只看最後一封 done。** 第一封 done 帶 `open_pr: true`，reviewer 回 `changes_requested`。實作者在自己的 workspace 寫一個檔（否則沒有 file change，runner 不會被叫），第二封 done 不帶 `open_pr`，reviewer 回 `pass`。注入的 `pr` runner 呼叫次數是 0。另一個案例兩封 done 都帶 `open_pr: true`，而且實作者有寫檔，`pass` 時呼叫次數是 1。
5. **reopen。** 一個已 `pass` 的 run，`followup` 的原文用一句獨特的話，例如 `follow-up token alpha`。實作者 reopen 後第一次喚醒的 `userPrompt` 含這句，且不含上一段 reply 的 subject。然後實作者再寄 `completed`，reviewer 回 `fail`。`outcome` 是 `partial`，`send_backs` 是 `0`。不得靠上一段的 `pass` 變成 `completed`。

- [ ] **Step 2: 跑測試，確認失敗**

Run: `npx vitest run test/solo-review-run.test.ts -t "resume|round limit|pull request|follow-up"`

Expected: FAIL。

- [ ] **Step 3: 實作**

`resume` 已有 `pending_source`：outbox 里同一封 done（`sourceIdOf` 相等）不再跑契約與 verify，只補移到 `parked/` 與 `deliverOnce`。審查信還在未讀就進入迴圈。不在（崩潰在 `deliverOnce` 之前）就用同一個 source key 再寄。

`pending_source` 有值、而且實作者 inbox（含 `read/`）有一封尚未收尾的 `from: reviewer`、帶 `verdict` 的 reply 時，用這封信判定，不依賴這輪的 `route.delivered`。判定前若 `state.reviews` 還沒有這封 reply（比 message id），先補上與 `route.delivered` 迴圈相同的一筆：`reviewer`、`verdict`、`subject`、`at`。否則 `finishLead` 的 `Reviewed-by` 與 status 的本段 verdict 會缺這次 `pass`。收尾後把 message id 寫進 `solo_review.consumed_reply`，避免下一次 resume 再判一次。這個欄位已在 Task 1 的 `WireState`。

`pending_source` 還在而 run 以 `max_rounds`、`agent_failed`、`cancelled` 或 `idle` 結束時，把 `pending-done.md` 寫進 `result.md`，note 含 `review did not finish`。沒有暫存 done 時，`max_rounds` 的 note 維持「Stopped at the round limit before the lead sent done.」。

`openPrRequested` 只在 pass 的那個 settle、而且暫存 frontmatter 有 `open_pr: true` 時才設。退回後的新 done 沒有這個鍵就不設。

followup 寄新 task 之前，把實作者 inbox 裡尚未讀的舊 verdict reply 移到 `read/`。`pickMessages` 依檔名排序，舊 reply 較早；lead 會先拿走連續的 reply，遇到後面的 task 就停。留在未讀的話，追加任務的第一次喚醒做的是上一段審查。`changes_requested` 且未滿 2 次的那封必須留在未讀，這條只清「本段已經結束」的 verdict。

重置區塊（`done_rejections = 0` 旁邊）加上 `solo_review.send_backs = 0`、`nudges = 0`、刪除 `pending_source`、`keep_session` 與 `consumed_reply`。`reviews` 陣列保留。`finishLead` 已用 `reviewsInSegment`，新的一段不會把舊的 `pass` 寫成這一段的 `Reviewed-by`。送審條件只看本段有沒有新的 `pass`。

- [ ] **Step 4: 跑測試**

Run: `npm run typecheck && npx vitest run test/solo-review-run.test.ts test/open-pr.test.ts`

Expected: PASS。既有開 PR 的 team run 不受影響。

- [ ] **Step 5: Commit**

```bash
git add src/run-session.ts test/solo-review-run.test.ts
git commit -m "$(cat <<'EOF'
feat: resume a solo review without running the implementer again

EOF
)"
```

---

### Task 9：CLI、status、文件

**Files:**

- Modify: `src/cli.ts`、`src/status.ts`、`web/src/types.ts`、`web/src/client/view.ts`、`web/src/client/ProjectView.tsx`
- Modify: `docs/commands.md`、`docs/commands.zh-TW.md`、`docs/how-it-works.md`、`docs/how-it-works.zh-TW.md`、`README.md`、`README.zh-TW.md`
- Create: `docs/specs/31-solo-reviewer.md`
- Modify: `docs/specs/README.md`（加一列，plan 連到本檔）
- Test: `test/solo-review-cli.test.ts`（新）、`test/status.test.ts`（加案例，不改 `RUN` 鍵清單）

**Interfaces:**

- Consumes: `rejectSoloReviewArgs`、`reviewerWorkspaceBlock`、`soloReviewProject`
- Produces: `run --agent fe-member --reviewer qa-member`。`RunReport` 僅在有 `solo_review` 時帶 `review?: { reviewer: string; pending: boolean; verdict?: "pass" | "changes_requested" | "fail" }`。`verdict` 是本段最後一筆。沒有 reviewer 的 run，status JSON 的鍵與 `test/status.test.ts` 的 `RUN` 陣列相同。

- [ ] **Step 1: 寫會失敗的測試**

CLI 沿用 `test/solo-cli.test.ts` 的假 runtime 啟動方式。

1. `--reviewer qa-member` 沒有 `--agent`：exit `1`，stderr 含 `` `--reviewer` needs `--agent ``。
2. `--agent fe-member --reviewer fe-member`：exit `1`，stderr 含 `different member`。
3. 非 git 目錄加上兩個旗標：exit `1`，stderr 含 `cannot be put back`。
4. git repo、兩者都是 `claude-code`：stderr 含 `The review still runs`，然後 run 能跑完（假 runtime 寫 done 與 pass）。exit `0`。
5. `status` 在 reviewer 的信已寄出、run 還在時：文字含 `審查：qa-member（審查中）`。結束且本段 verdict 是 `pass` 時含 `審查：qa-member（pass）`。沒有 `solo_review` 的 run，`buildRunReport` 的物件沒有 `review` 鍵。

Web：`reviewLabel(run)` 在 `review.pending` 時回 `審查：qa-member（審查中）`，有 `verdict` 時回 `審查：qa-member（pass）`，沒有 `review` 時回空字串。`ProjectView` 在 run 標題旁，`reviewLabel` 非空才顯示。

- [ ] **Step 2: 跑測試，確認失敗**

Run: `npx vitest run test/solo-review-cli.test.ts test/status.test.ts -t "reviewer|審查"`

Expected: FAIL，CLI 不認識 `--reviewer`。

- [ ] **Step 3: 實作**

`run` 的 option 與說明加上 `--reviewer <name>`。動作裡先 `rejectSoloReviewArgs`。通過之後 `soloReviewProject`，preflight 的專案用這兩個成員（不要再用 `onlyAgent` 只留實作者）。`planWorkspace` 在 `takeNewRunLock` 之前做；`reviewerWorkspaceBlock(plan.mode)` 有值就 `fail`，此時還沒有鎖。runtime 相同時 `console.error` 印 Global Constraints 那行 warn。`runTeam` 傳入 `soloReviewer`。

`resume` 不讀 `--reviewer`。state 裡的 `solo_review` 由 `RunSession` 自己套回 `soloReviewProject`。`cli.ts` 的 resume preflight 目前只檢查 `solo_agent`；有 `solo_review.reviewer` 時，preflight 的專案要同時包含這兩個人。

status 的詳細文字在輪次那一行後面，有 `review` 才加 `審查：<name>（審查中|pass|changes_requested|fail）`。`pending_source` 有值就是「審查中」；否則用本段最後一筆 verdict。JSON 只有這個 run 帶 `review`。

文件各寫一段，句子與旗標一致：

- 一個任務的實作與審查是同一個 run。
- `--reviewer` 必須和 `--agent` 一起用，且是另一個專案成員。
- 共用目錄（沒有獨立 git worktree）不能用。
- 退回最多 2 次，之後是 `partial`。
- runtime 相同會警告，仍會審查。
- 不帶這個旗標時，行為與以前相同。

`docs/specs/31-solo-reviewer.md` 狀態寫「實作中」，決議表抄本計畫的 D-01 到 D-17，不要留「待確認」。索引列的 plan 連到 `docs/plans/2026-11-28-31-solo-reviewer.md`。

- [ ] **Step 4: 跑完整檢查**

Run: `npm run typecheck && npm test && npm run lint && npm run check:docs`

Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/cli.ts src/status.ts web/src/types.ts web/src/client/view.ts web/src/client/ProjectView.tsx test/solo-review-cli.test.ts test/status.test.ts docs
git commit -m "$(cat <<'EOF'
feat: add run --agent --reviewer

EOF
)"
```

`docs` 只加入本 Task 列出的檔。不要把無關的未追蹤檔放進這個 commit。

---

## 規格覆蓋

| 要求 | Task |
|---|---|
| 同一個 run、不喚醒 lead | 5 |
| 不帶 `--reviewer` 時行為不變，含混合 runtime 的既有閘門 | 7 |
| 只有 `completed` 送審，且在契約與 verify 之後 | 5、7 |
| `pass`／退回 2 次／`fail`／沒有 verdict | 5、6 |
| 退回沿用 session 與 worktree | 6 |
| resume 不重跑實作、不重複寄審查信 | 8 |
| reopen 重算次數，舊的 pass 不算 | 8 |
| shared 拒絕；worktree 看得到未提交的內容 | 1、5 |
| reviewer 唯讀、不能寫提案、不能寄第二封信 | 2、3、4 |
| `max_rounds` 與 `open_pr` | 8 |
| status 只顯示一個 run，並標出審查 | 9 |
