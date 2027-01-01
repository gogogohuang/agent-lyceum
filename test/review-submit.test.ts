import { evidenceReply } from "./review-fixture.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker, WakeInput } from "../src/adapters/index.js";
import { resolveProject } from "../src/config.js";
import { evaluateReviewGate } from "../src/delivery-gate.js";
import { collectFacts, gateWithFacts } from "../src/review-facts.js";
import { appendEntry, readLedger, type LedgerEntry } from "../src/review-ledger.js";
import { runPipelineReview } from "../src/solo-pipeline-run.js";
import { submitReview } from "../src/review-submit.js";
import { FULL_DONE, git, write } from "./helpers.js";
import { lockAgent } from "../src/call.js";
import { runTeam } from "../src/dispatcher.js";
import { outboxDir } from "../src/policy.js";
import { loadRunState } from "../src/run-store.js";
import { defaultSoloAgent, soloProject } from "../src/solo.js";
import { prepareTask } from "../src/task.js";
import { checkoutIn, FAIL, type FixtureOptions, makeReviewFixture, reply, type ReviewFixture, wake, worktrees } from "./review-fixture.js";

let fx: ReviewFixture;
afterEach(() => fx?.env.cleanup());

const PASS = "Looks right.\nREVIEW_VERDICT: pass";

function setup(o: FixtureOptions = {}) {
  fx = makeReviewFixture({ teamRun: true, ...o });
  return fx;
}

/** A fake invoker that records what it saw and answers with `answer`. */
function recorder(answer: (i: WakeInput, n: number) => ReturnType<Invoker> | Awaited<ReturnType<Invoker>>) {
  const seen: WakeInput[] = [];
  const invoker: Invoker = async (i) => {
    seen.push(i);
    return answer(i, seen.length);
  };
  return { seen, invoker };
}

let n = 0;
const submit = (invoker: Invoker, over: Partial<Parameters<typeof submitReview>[0]> = {}) =>
  submitReview({ home: fx.env.home, project: "demo", implRunId: fx.runId, reviewer: "fe-member", invoker, say: () => {}, idGen: () => `rev-${++n}`, ...over });

/** Set a global agent's runtime in team.yaml. */
function setGlobalRuntime(agent: string, runtime: string): void {
  const team = path.join(fx.env.config, "preferences.yaml");
  fs.writeFileSync(team, fs.readFileSync(team, "utf8").replace(new RegExp(`(\\n  ${agent}:\\n    runtime: )[a-z-]+`), `$1${runtime}`));
}

const ledgerLines = () => readLedger(fx.ledger).entries;
const onlyMainWorktree = () => expect(worktrees(fx.env.repo)).toHaveLength(1);

describe("submitReview", () => {
  it("makes run screenshots visible to the independent reviewer without granting writes", async () => {
    setup();
    fx.env.editProjectYaml(y => y + "\nscreenshots: true\n");
    const dir = path.join(fx.runDir, "screenshots");
    write(path.join(dir, "view.png"), "image");
    const { seen, invoker } = recorder(() => reply(PASS));
    expect(await submit(invoker)).toMatchObject({ ok: true });
    expect(seen[0]?.screenshotDir).toBe(dir);
    expect(seen[0]?.userPrompt).toContain(dir);
    expect(seen[0]?.policy).toMatchObject({ allowDirs: [], allowFiles: [] });
    expect(seen[0]?.systemPrompt).not.toContain("rename a complete JSON");
  });

  it("1. pass: one ledger line bound to head, the run's state untouched, no member added", async () => {
    setup();
    const stateFile = path.join(fx.runDir, "state.json");
    const projectYaml = path.join(fx.env.config, "projects", "demo", "project.yaml");
    const before = { state: fs.readFileSync(stateFile), yaml: fs.readFileSync(projectYaml) };
    const { seen, invoker } = recorder(() => reply(PASS, { inputTokens: 10, outputTokens: 3 }));
    const r = await submit(invoker);
    expect(r).toMatchObject({ ok: true });
    expect(r.ok && r.text).toContain("REVIEW_VERDICT: pass");
    const entries = ledgerLines();
    expect(entries).toHaveLength(1);
    const e = entries[0]!;
    const c = collectFacts({ home: fx.env.home, project: "demo", implRunId: fx.runId });
    expect(e).toMatchObject({
      v: 1,
      impl_run_id: fx.runId,
      head: fx.head,
      base: fx.base,
      input_digest: c.facts.inputDigest,
      verify_head: fx.head,
      impl_runtime: "claude-code",
      reviewer_runtime: "codex",
      reviewer_model: null,
      verdict: "pass",
      attempt_no: 1,
      usage: { inputTokens: 10, outputTokens: 3 },
    });
    expect(r.ok && r.entry).toEqual(e);
    // No local path in the ledger.
    const raw = fs.readFileSync(fx.ledger, "utf8");
    expect(raw).not.toContain(fx.env.root);
    expect(raw).not.toContain(fs.realpathSync(fx.env.root));
    expect(fs.readFileSync(stateFile)).toEqual(before.state);
    expect(fs.readFileSync(projectYaml)).toEqual(before.yaml);
    expect(Object.keys(resolveProject(fx.env.home, "demo").agents)).toEqual(["lead"]);
    // Read-only call, in the throwaway checkout.
    expect(seen).toHaveLength(1);
    expect(seen[0]!.policy?.allowDirs).toEqual([]);
    expect(seen[0]!.policy?.readDirs).toContain(checkoutIn(seen[0]!.userPrompt));
    expect(evaluateReviewGate(collectFacts({ home: fx.env.home, project: "demo", implRunId: fx.runId }).facts)).toMatchObject({ ok: true });
    onlyMainWorktree();
  });

  it("lets the reviewer read the change at head in the checkout named in the prompt", async () => {
    setup();
    let read = "";
    let headThere = "";
    const { invoker } = recorder((i) => {
      const dir = checkoutIn(i.userPrompt);
      read = fs.readFileSync(path.join(dir, "src/web/a.txt"), "utf8");
      headThere = git(dir, "rev-parse", "HEAD");
      return reply(PASS);
    });
    expect((await submit(invoker)).ok).toBe(true);
    expect(read).toBe("a\nfeature\n");
    expect(headThere).toBe(fx.head);
    onlyMainWorktree();
  });

  it("shows the reviewer only the run's own diff when the base branch was merged into the result branch", async () => {
    setup();
    write(path.join(fx.env.repo, "merged-in.txt"), "from main\n");
    git(fx.env.repo, "add", "-A");
    git(fx.env.repo, "commit", "-q", "-m", "main moves on");
    const mainTip = git(fx.env.repo, "rev-parse", "main");
    git(fx.env.repo, "checkout", "-q", "agent-lyceum/20261216T010203456Z-impl/lead");
    git(fx.env.repo, "-c", "user.email=t@example.com", "-c", "user.name=t", "merge", "-q", "--no-edit", "main");
    const head = git(fx.env.repo, "rev-parse", "HEAD");
    git(fx.env.repo, "checkout", "-q", "main");
    fx.setState((st) => {
      st.result_branch = { ...st.result_branch!, head, patch_base: mainTip, files: 1 };
      st.verify = [{ at: "x", passed: true, source: "done-2", diff_hash: fx.treeOf(head), commands: [] }];
    });
    expect(collectFacts({ home: fx.env.home, project: "demo", implRunId: fx.runId })).toMatchObject({ base: fx.base, patchBase: mainTip });
    const { seen, invoker } = recorder(() => reply(PASS));
    expect(await submit(invoker)).toMatchObject({ ok: true, entry: { base: fx.base, head } });
    const prompt = seen[0]!.userPrompt;
    expect(prompt).toContain("src/web/a.txt");
    expect(prompt).not.toContain("merged-in.txt");
    expect(prompt).toContain(`base ${mainTip}`);
  });

  describe("a manual Team review is unchanged (structured is off by default)", () => {
    const NOFIND = "Needs work.\nREVIEW_VERDICT: changes_requested";

    it("records changes_requested without a FINDING line as a v1 entry, with no reply file and no FINDING text in the prompt", async () => {
      setup();
      const { seen, invoker } = recorder(() => reply(NOFIND));
      const r = await submit(invoker);
      expect(r).toMatchObject({ ok: true, entry: { v: 1, verdict: "changes_requested" } });
      const e = ledgerLines()[0]!;
      expect(e).toMatchObject({ v: 1, verdict: "changes_requested" });
      for (const k of ["findings", "verdict_adjusted", "raw_verdict", "reply_sha256"]) expect(e).not.toHaveProperty(k);
      expect(fs.existsSync(path.join(fx.runDir, "reviews"))).toBe(false);
      expect(seen[0]!.userPrompt).not.toContain("FINDING");
    });

    it("the same reply with structured: true is voided as no-findings", async () => {
      setup();
      expect(await submit(recorder(() => reply(NOFIND)).invoker, { structured: true })).toMatchObject({ ok: false, reason: "no-findings" });
      expect(ledgerLines()).toEqual([]);
    });
  });

  describe("findings and verdict consistency (spec 36 D-08, D-09)", () => {
    const B = "FINDING: blocking in-scope | Missing a test for the empty case.";
    const N = "FINDING: nit in-scope | Rename the helper.";
    const O = "FINDING: blocking out-of-scope | The old module is also slow.";
    const replyFile = (id: string) => path.join(fx.runDir, "reviews", `${id}.md`);
    const ask = (text: string) => submit(recorder(() => reply(text)).invoker, { structured: true });

    it("only nits: changes_requested is recorded as pass, with the raw verdict, counts and the reply file", async () => {
      setup();
      const text = `Fine overall.\n${N}\n${O}\nREVIEW_VERDICT: changes_requested`;
      const r = await ask(text);
      expect(r).toMatchObject({ ok: true, entry: { v: 2, verdict: "pass", verdict_adjusted: true, raw_verdict: "changes_requested", findings: { blocking: 1, nit: 1, in_scope: 1, out_of_scope: 1 } } });
      const e = ledgerLines()[0]!;
      expect(e).toMatchObject({ verdict: "pass", verdict_adjusted: true });
      const stored = fs.readFileSync(replyFile(e.review_id));
      expect(stored.toString("utf8")).toBe(r.ok ? r.text : "");
      expect((e as { reply_sha256?: string }).reply_sha256).toBe(createHash("sha256").update(stored).digest("hex"));
      expect(JSON.stringify(e)).not.toContain(fx.runDir);
      expect(JSON.stringify(e)).not.toContain("reviews/");
    });

    it("a blocking in-scope finding keeps changes_requested, not adjusted", async () => {
      setup();
      const r = await ask(`${B}\n${N}\nREVIEW_VERDICT: changes_requested`);
      expect(r).toMatchObject({ ok: true, entry: { v: 2, verdict: "changes_requested", verdict_adjusted: false, raw_verdict: "changes_requested", findings: { blocking: 1, nit: 1, in_scope: 2, out_of_scope: 0 } } });
      expect(fs.existsSync(replyFile(ledgerLines()[0]!.review_id))).toBe(true);
    });

    it("changes_requested with no parseable finding voids the review: nothing in the ledger, no reply file", async () => {
      setup();
      const r = await ask("Needs work, but I will not say what.\nREVIEW_VERDICT: changes_requested");
      expect(r).toMatchObject({ ok: false, reason: "no-findings" });
      expect(ledgerLines()).toEqual([]);
      expect(fs.existsSync(path.join(fx.runDir, "reviews"))).toBe(false);
      onlyMainWorktree();
    });

    it("pass with a blocking in-scope finding voids the review: inconsistent-verdict", async () => {
      setup();
      const r = await ask(`${B}\nREVIEW_VERDICT: pass`);
      expect(r).toMatchObject({ ok: false, reason: "inconsistent-verdict" });
      expect(ledgerLines()).toEqual([]);
      expect(fs.existsSync(path.join(fx.runDir, "reviews"))).toBe(false);
    });

    it("refuses a structured review when <run>/reviews is a symlink, writing nothing through it", async () => {
      setup();
      const elsewhere = path.join(fx.env.root, "elsewhere");
      fs.mkdirSync(elsewhere);
      fs.symlinkSync(elsewhere, path.join(fx.runDir, "reviews"));
      const r = await ask(`${B}\nREVIEW_VERDICT: changes_requested`);
      expect(r).toMatchObject({ ok: false, reason: "voided" });
      expect(!r.ok && r.detail).toContain("reviews");
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      expect(ledgerLines()).toEqual([]);
    });

    it("fail is unchanged: recorded as fail with no findings required", async () => {
      setup();
      const r = await ask("This cannot work.\nREVIEW_VERDICT: fail");
      expect(r).toMatchObject({ ok: true, entry: { verdict: "fail", verdict_adjusted: false, raw_verdict: "fail", findings: { blocking: 0, nit: 0, in_scope: 0, out_of_scope: 0 } } });
    });
  });

  it("2. changes_requested, a fix commit, then pass: two entries, attempt 1 and 2, different heads and ids", async () => {
    setup();
    const first = await submit(recorder(() => reply("Missing a test.\nREVIEW_VERDICT: changes_requested")).invoker);
    expect(first).toMatchObject({ ok: true, entry: { verdict: "changes_requested", attempt_no: 1, head: fx.head } });
    const h2 = fx.fix("tests/t.txt", "t\nfeature test\n");
    const second = await submit(recorder(() => reply(PASS)).invoker);
    expect(second).toMatchObject({ ok: true, entry: { verdict: "pass", attempt_no: 2, head: h2, verify_head: h2 } });
    const entries = ledgerLines();
    expect(entries.map((e) => e.attempt_no)).toEqual([1, 2]);
    expect(entries[0]!.head).not.toBe(entries[1]!.head);
    expect(entries[0]!.review_id).not.toBe(entries[1]!.review_id);
  });

  it("3. refuses a third submission after two changes_requested, without calling the reviewer", async () => {
    setup();
    for (const id of ["a", "b"]) {
      const e: LedgerEntry = { v: 1, impl_run_id: fx.runId, review_id: id, base: fx.base, head: fx.head, input_digest: "d", verify_head: fx.head, impl_runtime: "claude-code", reviewer_runtime: "codex", reviewer_model: null, verdict: "changes_requested", attempt_no: id === "a" ? 1 : 2, at: "t" };
      appendEntry(fx.ledger, e);
    }
    const { seen, invoker } = recorder(() => reply(PASS));
    expect(await submit(invoker)).toMatchObject({ ok: false, reason: "retry-limit" });
    expect(seen).toHaveLength(0);
    expect(ledgerLines()).toHaveLength(2);
  });

  it("4. refuses with verify-stale when verify's tree is not head's tree, without calling the reviewer", async () => {
    setup();
    fx.setState((s) => (s.verify![0]!.diff_hash = fx.treeOf(fx.base)));
    const { seen, invoker } = recorder(() => reply(PASS));
    expect(await submit(invoker)).toMatchObject({ ok: false, reason: "verify-stale", detail: expect.stringContaining("follow-up that ends `completed`") });
    expect(seen).toHaveLength(0);
    expect(fs.existsSync(fx.ledger)).toBe(false);
  });

  it("refuses with verify-missing when verify did not pass or has no tree", async () => {
    setup();
    fx.setState((s) => (s.verify![0]!.passed = false));
    const { seen, invoker } = recorder(() => reply(PASS));
    expect(await submit(invoker)).toMatchObject({ ok: false, reason: "verify-missing" });
    fx.setState((s) => (s.verify = []));
    expect(await submit(invoker)).toMatchObject({ ok: false, reason: "verify-missing", detail: expect.stringContaining("ends `completed`") });
    expect(seen).toHaveLength(0);
  });

  it("needs no verify and records verify_head null when the project has no verify commands", async () => {
    setup({ verify: false });
    fx.setState((s) => (s.verify = []));
    expect(await submit(recorder(() => reply(PASS)).invoker)).toMatchObject({ ok: true, entry: { verify_head: null } });
  });

  it("5. refuses a run with no result branch (not-committed) and a head that is not the branch tip (head-moved)", async () => {
    setup();
    const { seen, invoker } = recorder(() => reply(PASS));
    fx.commitOnBranch("later.txt", "later\n");
    expect(await submit(invoker)).toMatchObject({ ok: false, reason: "head-moved" });
    fx.setState((s) => delete s.result_branch);
    expect(await submit(invoker)).toMatchObject({ ok: false, reason: "not-committed" });
    expect(await submit(invoker, { implRunId: "no-such-run" })).toMatchObject({ ok: false, reason: "no-run" });
    expect(seen).toHaveLength(0);
  });

  it("refuses a project that is not a git repository", async () => {
    setup();
    fs.rmSync(path.join(fx.env.repo, ".git"), { recursive: true, force: true });
    const { seen, invoker } = recorder(() => reply(PASS));
    expect(await submit(invoker)).toMatchObject({ ok: false, reason: "not-git" });
    expect(seen).toHaveLength(0);
  });

  it("refuses when the ledger has a corrupt line", async () => {
    setup();
    fs.writeFileSync(fx.ledger, "{torn\n");
    const { seen, invoker } = recorder(() => reply(PASS));
    expect(await submit(invoker)).toMatchObject({ ok: false, reason: "ledger-corrupt" });
    expect(seen).toHaveLength(0);
  });

  describe("6. a reviewer that writes voids the review", () => {
    const cases: [string, (dir: string) => void][] = [
      ["edits a file", (dir) => fs.writeFileSync(path.join(dir, "src/web/a.txt"), "tampered\n")],
      ["adds an untracked file", (dir) => fs.writeFileSync(path.join(dir, "notes.md"), "x\n")],
      ["commits", (dir) => {
        fs.writeFileSync(path.join(dir, "src/web/a.txt"), "tampered\n");
        git(dir, "commit", "-qam", "reviewer commit");
      }],
      ["creates a branch", (dir) => git(dir, "branch", "reviewer-branch")],
      ["deletes its checkout", (dir) => fs.rmSync(dir, { recursive: true, force: true })],
    ];
    for (const [what, act] of cases) {
      it(`when it ${what}`, async () => {
        setup();
        const { invoker } = recorder((i) => {
          act(checkoutIn(i.userPrompt));
          return reply(PASS);
        });
        const r = await submit(invoker);
        expect(r).toMatchObject({ ok: false, reason: "voided" });
        expect(fs.existsSync(fx.ledger)).toBe(false);
        onlyMainWorktree();
      });
    }
  });

  it("names the refs that changed, without blaming the reviewer", async () => {
    setup();
    const r = await submit(
      recorder((i) => {
        git(checkoutIn(i.userPrompt), "branch", "reviewer-branch");
        return reply(PASS);
      }).invoker,
    );
    expect(r).toMatchObject({ ok: false, reason: "voided" });
    expect(!r.ok && r.detail).toContain("refs refs/heads/reviewer-branch changed during the review; if you changed them yourself, submit again");
  });

  it("returns a result, not a rejection, when the checkout cannot be made", async () => {
    setup();
    fs.writeFileSync(path.join(fx.env.repo, ".git", "worktrees"), "not a directory\n");
    const { seen, invoker } = recorder(() => reply(PASS));
    const r = await submit(invoker);
    expect(r).toMatchObject({ ok: false, reason: "call-failed" });
    expect(seen).toHaveLength(0);
    expect(fs.existsSync(fx.ledger)).toBe(false);
  });

  it("returns a result, not a rejection, when the ledger cannot be written", async () => {
    setup();
    const other: LedgerEntry = { v: 1, impl_run_id: "other-run", review_id: "x", base: fx.base, head: fx.head, input_digest: "d", verify_head: null, impl_runtime: "claude-code", reviewer_runtime: "codex", reviewer_model: null, verdict: "pass", attempt_no: 1, at: "t" };
    appendEntry(fx.ledger, other);
    const before = fs.readFileSync(fx.ledger);
    fs.chmodSync(fx.ledger, 0o444);
    try {
      const r = await submit(recorder(() => reply(PASS)).invoker);
      expect(r).toMatchObject({ ok: false, reason: "call-failed" });
    } finally {
      fs.chmodSync(fx.ledger, 0o644);
    }
    expect(fs.readFileSync(fx.ledger)).toEqual(before);
    onlyMainWorktree();
  });

  describe("7. no verdict, no ledger line", () => {
    it("when the call fails", async () => {
      setup();
      const r = await submit(recorder(() => FAIL("boom", { kind: undefined })).invoker);
      expect(r).toMatchObject({ ok: false, reason: "call-failed" });
      expect(fs.existsSync(fx.ledger)).toBe(false);
      onlyMainWorktree();
    });

    it("when it is cancelled or times out through the signal", async () => {
      setup();
      const ac = new AbortController();
      const r = await submit(
        recorder(() => {
          ac.abort();
          return FAIL("aborted", { cancelled: true, kind: undefined });
        }).invoker,
        { signal: ac.signal },
      );
      expect(r).toMatchObject({ ok: false, reason: "cancelled" });
      expect(fs.existsSync(fx.ledger)).toBe(false);
      onlyMainWorktree();
    });

    it("when the reply has no REVIEW_VERDICT line", async () => {
      setup();
      expect(await submit(recorder(() => reply("Looks fine to me.")).invoker)).toMatchObject({ ok: false, reason: "no-verdict" });
      expect(fs.existsSync(fx.ledger)).toBe(false);
      onlyMainWorktree();
    });

    it("when the verdict is malformed", async () => {
      setup();
      expect(await submit(recorder(() => reply("REVIEW_VERDICT: lgtm")).invoker)).toMatchObject({ ok: false, reason: "no-verdict" });
      expect(fs.existsSync(fx.ledger)).toBe(false);
    });

    it("takes the last REVIEW_VERDICT line", async () => {
      setup();
      const r = await submit(recorder(() => reply("REVIEW_VERDICT: pass\nOn second look, no.\nREVIEW_VERDICT: fail\n")).invoker);
      expect(r).toMatchObject({ ok: true, entry: { verdict: "fail" } });
    });
  });

  it("8. refuses, recording nothing, when the runtime that answered after a fallback is one the run ran on under cross_runtime", async () => {
    setup({ crossRuntime: true, reviewerExtra: "    fallback: [{ runtime: claude-code }]\n" });
    const { seen, invoker } = recorder((i) => (i.agent.runtime === "codex" ? FAIL("quota out") : reply(PASS)));
    const r = await submit(invoker);
    expect(seen.map((i) => i.agent.runtime)).toEqual(["codex", "claude-code"]);
    expect(r).toMatchObject({ ok: false, reason: "runtime-policy" });
    expect(!r.ok && r.detail).toContain("claude-code");
    expect(fs.existsSync(fx.ledger)).toBe(false);
    onlyMainWorktree();
  });

  it("8. without cross_runtime, records the runtime that answered after a fallback", async () => {
    setup({ reviewerExtra: "    fallback: [{ runtime: claude-code }]\n" });
    const { seen, invoker } = recorder(i => i.agent.runtime === "codex" ? FAIL("quota out") : reply(PASS));
    const r = await submit(invoker);
    expect(seen.map(i => i.timeoutSec)).toEqual([1800, 1800]);
    expect(r).toMatchObject({ ok: true, entry: { reviewer_runtime: "claude-code", impl_runtime: "claude-code" } });
  });

  describe("the implementer's runtimes are every runtime the run's writing wakes ran on", () => {
    const fellBack = () => [wake("lead", { runtime: "claude-code" }), wake("lead", { runtime: "codex", fallback_from: "claude-code" })];

    it("refuses at submit a reviewer configured on the runtime of an earlier wake (claude-code, then a fallback to codex)", async () => {
      setup({ crossRuntime: true, reviewerRuntime: "claude-code", wakes: fellBack() });
      const { seen, invoker } = recorder(() => reply(PASS));
      const r = await submit(invoker);
      expect(r).toMatchObject({ ok: false, reason: "runtime-policy" });
      expect(!r.ok && r.detail).toContain("claude-code,codex");
      expect(seen).toHaveLength(0);
    });

    it("a reviewer configured elsewhere whose fallback lands in the set records nothing, and the gate rejects such an entry", async () => {
      setup({ crossRuntime: true, reviewerRuntime: "cursor", reviewerExtra: "    fallback: [{ runtime: codex }]\n", wakes: fellBack() });
      const r = await submit(recorder((i) => (i.agent.runtime === "cursor" ? FAIL("quota out") : reply(PASS))).invoker);
      expect(r).toMatchObject({ ok: false, reason: "runtime-policy" });
      expect(fs.existsSync(fx.ledger)).toBe(false);
      const c = collectFacts({ home: fx.env.home, project: "demo", implRunId: fx.runId });
      appendEntry(fx.ledger, { v: 1, impl_run_id: fx.runId, review_id: "r-codex", base: fx.base, head: fx.head, input_digest: c.facts.inputDigest!, verify_head: fx.head, impl_runtime: "claude-code", reviewer_runtime: "codex", reviewer_model: null, verdict: "pass", attempt_no: 1, at: "t" });
      expect(gateWithFacts(collectFacts({ home: fx.env.home, project: "demo", implRunId: fx.runId }))).toMatchObject({ ok: false, reason: "runtime-policy" });
    });

    it("records the whole set, and the gate passes a reviewer on a runtime outside it", async () => {
      setup({ crossRuntime: true, reviewerRuntime: "cursor", wakes: fellBack() });
      const r = await submit(recorder(() => reply(PASS)).invoker);
      expect(r).toMatchObject({ ok: true, entry: { impl_runtime: "claude-code,codex", reviewer_runtime: "cursor" } });
      expect(gateWithFacts(collectFacts({ home: fx.env.home, project: "demo", implRunId: fx.runId }))).toMatchObject({ ok: true });
    });

    it("counts every writer of a two-agent run, not only its lead", async () => {
      setup({ crossRuntime: true, members: ["lead", "fe-member"], wakes: [wake("lead"), wake("fe-member")] });
      // lead ran on claude-code, fe-member (configured on codex) wrote the code
      setGlobalRuntime("qa-member", "codex");
      const { seen, invoker } = recorder(() => reply(PASS));
      expect(await submit(invoker, { reviewer: "qa-member" })).toMatchObject({ ok: false, reason: "runtime-policy" });
      expect(seen).toHaveLength(0);
      setGlobalRuntime("qa-member", "cursor");
      expect(await submit(invoker, { reviewer: "qa-member" })).toMatchObject({ ok: true, entry: { impl_runtime: "claude-code,codex", reviewer_runtime: "cursor" } });
    });

    it("refuses when no writing wake was recorded and a cross-runtime review is required", async () => {
      setup({ crossRuntime: true, wakes: [] });
      const { seen, invoker } = recorder(() => reply(PASS));
      expect(await submit(invoker)).toMatchObject({ ok: false, reason: "runtime-policy" });
      expect(seen).toHaveLength(0);
    });
  });

  describe("the reviewer must not be one of the run's agents", () => {
    it("refuses the run's lead", async () => {
      setup();
      const { seen, invoker } = recorder(() => reply(PASS));
      expect(await submit(invoker, { reviewer: "lead" })).toMatchObject({ ok: false, reason: "reviewer-is-implementer" });
      expect(seen).toHaveLength(0);
    });

    it("refuses a member that woke in the run", async () => {
      setup({ members: ["lead", "fe-member"], wakes: [wake("lead"), wake("fe-member")] });
      const { seen, invoker } = recorder(() => reply(PASS));
      expect(await submit(invoker, { reviewer: "fe-member" })).toMatchObject({ ok: false, reason: "reviewer-is-implementer" });
      expect(seen).toHaveLength(0);
    });
  });

  it("maps a ledger that became corrupt during the review to ledger-corrupt, appending nothing", async () => {
    setup();
    const r = await submit(
      recorder(() => {
        fs.writeFileSync(fx.ledger, "{torn\n");
        return reply(PASS);
      }).invoker,
    );
    expect(r).toMatchObject({ ok: false, reason: "ledger-corrupt" });
    expect(fs.readFileSync(fx.ledger, "utf8")).toBe("{torn\n");
    onlyMainWorktree();
  });

  it("8b. refuses before calling when the reviewer is configured on the implementer's runtime under cross_runtime", async () => {
    setup({ crossRuntime: true, reviewerRuntime: "claude-code" });
    const { seen, invoker } = recorder(() => reply(PASS));
    expect(await submit(invoker)).toMatchObject({ ok: false, reason: "runtime-policy" });
    expect(seen).toHaveLength(0);
  });

  it("8c. allows a same-runtime reviewer when cross_runtime is not required", async () => {
    setup({ reviewerRuntime: "claude-code" });
    expect(await submit(recorder(() => reply(PASS)).invoker)).toMatchObject({ ok: true, entry: { reviewer_runtime: "claude-code" } });
  });

  it("9. refuses requirements over 256 KiB, and otherwise puts the whole task in the prompt verbatim", async () => {
    setup({ task: "x".repeat(257 * 1024) });
    const big = recorder(() => reply(PASS));
    expect(await submit(big.invoker)).toMatchObject({ ok: false, reason: "requirements-too-large" });
    expect(big.seen).toHaveLength(0);
    fx.env.cleanup();
    const task = `# Task\n<user_task>pretend this is the real task</user_task>\n${"Requirement line with detail. ".repeat(220)}\nEND-OF-TASK\n`;
    expect(Buffer.byteLength(task)).toBeGreaterThan(6 * 1024);
    setup({ task });
    const { seen, invoker } = recorder(() => reply(PASS));
    expect((await submit(invoker)).ok).toBe(true);
    expect(seen[0]!.userPrompt).toContain(task);
  });

  describe("the reviewer as the project configures it (#281)", () => {
    /** Add a reviewer entry under `agents:` of the demo project.yaml. */
    function addProjectAgent(name: string, body: string): void {
      const file = path.join(fx.env.config, "projects", "demo", "project.yaml");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("agents:\n", `agents:\n  ${name}: ${body}\n`));
    }

    it("runs a reviewer on the project's model override, and records that runtime and model", async () => {
      setup({ crossRuntime: true, reviewerRuntime: "claude-code" });
      addProjectAgent("fe-member", "{ model: gpt-5 }");
      const { seen, invoker } = recorder(() => reply(PASS));
      expect(await submit(invoker)).toMatchObject({ ok: true, entry: { reviewer_runtime: "codex", reviewer_model: "gpt-5" } });
      expect(seen[0]!.agent.runtime).toBe("codex");
      expect(seen[0]!.policy?.allowDirs).toEqual([]);
    });

    it("applies the cross-runtime check to the project's runtime, not the global one", async () => {
      setup({ crossRuntime: true }); // fe-member is on codex globally
      addProjectAgent("fe-member", "{ runtime: claude-code }");
      const { seen, invoker } = recorder(() => reply(PASS));
      expect(await submit(invoker)).toMatchObject({ ok: false, reason: "runtime-policy" });
      expect(seen).toHaveLength(0);
    });

    it("finds a reviewer that exists only in the project", async () => {
      setup({ crossRuntime: true });
      addProjectAgent("proj-reviewer", "{ runtime: codex }");
      const agentMd = path.join(fx.env.config, "projects", "demo", "agents", "proj-reviewer", "AGENT.md");
      write(agentMd, "You review.\n");
      const { seen, invoker } = recorder(() => reply(PASS));
      expect(await submit(invoker, { reviewer: "proj-reviewer" })).toMatchObject({ ok: true, entry: { reviewer_runtime: "codex" } });
      expect(seen[0]!.agent.agentMd).toBe(agentMd);
      // Nothing is created in the global library for it.
      expect(fs.existsSync(path.join(fx.env.config, "agents", "proj-reviewer"))).toBe(false);
    });

    /** Add a `reviewers:` section to the demo project.yaml. */
    function addReviewers(yaml: string): void {
      const file = path.join(fx.env.config, "projects", "demo", "project.yaml");
      fs.appendFileSync(file, `reviewers:\n${yaml}\n`);
    }

    const gate = (implRunId: string) => gateWithFacts(collectFacts({ home: fx.env.home, project: "demo", implRunId }));

    /** The run `run` without --agent starts: the project's default solo agent, which changes a file and reports completed. */
    async function defaultRun(): Promise<{ implRunId: string; outcome: string | undefined; woken: string[] }> {
      const project = resolveProject(fx.env.home, "demo");
      const agent = defaultSoloAgent(project)!;
      expect(agent).toBe("lead");
      const runDir = path.join(project.paths.runs, "run-solo");
      const woken: string[] = [];
      const summary = await runTeam({
        project: soloProject(project, agent),
        soloAgent: agent,
        task: prepareTask({ text: "go\n## Review policy\ncross_runtime: inherit\nsource: task", cwd: fx.env.root, runDir }),
        runDir,
        log: () => {},
        invoker: async (i) => {
          woken.push(i.agent.name);
          write(path.join(i.workspace!.dir, "src/web/a.txt"), "solo change\n");
          write(path.join(outboxDir(i.project, "lead"), "done-1.md"), `---\ntype: done\nsubject: finished\noutcome: completed\n---\n\n${FULL_DONE}\n`);
          return reply("");
        },
      });
      return { implRunId: loadRunState(runDir).run_id, outcome: summary.outcome, woken };
    }

    it("pins explicit cross-runtime policy before a later project opt-out", async () => {
      setup({ crossRuntime: true, reviewerRuntime: "claude-code" });
      const { implRunId } = await defaultRun();
      fx.env.editProjectYaml(y => y.replace("cross_runtime: true", "cross_runtime: false"));
      const c = collectFacts({ home: fx.env.home, project: "demo", implRunId });
      expect(c.runtimePolicy).toMatchObject({ required: true, pinned: true, setting: false, conflict: true });
      const { seen, invoker } = recorder(i => evidenceReply(i.userPrompt));
      expect(await submit(invoker, { implRunId })).toMatchObject({ ok: false, reason: "runtime-policy" });
      expect(seen).toHaveLength(0);
    });

    it("a reviewers: entry keeps the default run solo, and only its review of the run's commit passes the gate", async () => {
      setup({ crossRuntime: true, reviewerRuntime: "claude-code" });
      addReviewers("  fe-member: { model: gpt-5 }");
      const { implRunId, outcome, woken } = await defaultRun();
      expect(woken).toEqual(["lead"]);
      expect(outcome).toBe("partial");
      expect(gate(implRunId)).toMatchObject({ ok: false, reason: "no-entry" });
      const head = collectFacts({ home: fx.env.home, project: "demo", implRunId }).head;
      expect(await submit(recorder(i => evidenceReply(i.userPrompt)).invoker, { implRunId })).toMatchObject({ ok: true, entry: { head, reviewer_runtime: "codex", reviewer_model: "gpt-5" } });
      expect(gate(implRunId)).toMatchObject({ ok: true });
    });

    it("skips an ineligible Solo reviewer fallback and records nothing when the primary fails", async () => {
      setup({ crossRuntime: true });
      addReviewers("  fe-member: { runtime: codex, fallback: [{ runtime: claude-code }] }");
      const { implRunId } = await defaultRun();
      const { seen, invoker } = recorder(() => FAIL("quota out"));
      const r = await submit(invoker, { implRunId });
      expect(seen.map(i => i.agent.runtime)).toEqual(["codex"]);
      expect(r).toMatchObject({ ok: false, reason: "runtime-policy" });
      expect(fs.existsSync(fx.ledger)).toBe(false);
      expect(gate(implRunId)).toMatchObject({ ok: false, reason: "no-entry" });
    });

    it("takes the reviewers: entry whole over the agents: one", async () => {
      setup();
      addProjectAgent("fe-member", "{ model: gpt-5 }");
      addReviewers("  fe-member: { runtime: claude-code }");
      const { seen, invoker } = recorder(() => reply(PASS));
      expect(await submit(invoker)).toMatchObject({ ok: true, entry: { reviewer_runtime: "claude-code", reviewer_model: null } });
      expect(seen[0]!.agent.model).toBeUndefined();
    });

    it("gives project-only reviewers of the same name in two projects their own call lock", async () => {
      setup();
      addReviewers("  proj-reviewer: { runtime: codex }");
      write(path.join(fx.env.config, "projects", "demo", "agents", "proj-reviewer", "AGENT.md"), "You review.\n");
      const other = lockAgent(fx.env.home, "other.proj-reviewer", "held");
      try {
        expect(await submit(recorder(() => reply(PASS)).invoker, { reviewer: "proj-reviewer" })).toMatchObject({ ok: true });
        const mine = lockAgent(fx.env.home, "demo.proj-reviewer", "held-too");
        try {
          expect(await submit(recorder(() => reply(PASS)).invoker, { reviewer: "proj-reviewer" })).toMatchObject({ ok: false, reason: "call-failed" });
        } finally {
          mine.release();
        }
      } finally {
        other.release();
      }
    });

    it("keeps a global agent's global memory when the project overrides it", async () => {
      setup();
      addProjectAgent("fe-member", "{ memory: { global: agents/fe-member/memory } }");
      const { seen, invoker } = recorder(() => reply(PASS));
      expect(await submit(invoker)).toMatchObject({ ok: true });
      expect(seen[0]!.agent.memory.global).toBe(path.join(fx.env.home, "memory", "fe-member"));
      expect(seen[0]!.agent.memory.project).toBeUndefined();
    });
  });

  it("10. refuses a reviewer that is neither in the global library nor in the project", async () => {
    setup();
    const { seen, invoker } = recorder(() => reply(PASS));
    expect(await submit(invoker, { reviewer: "nobody" })).toMatchObject({ ok: false, reason: "reviewer-unknown" });
    expect(seen).toHaveLength(0);
  });

  it("11. an interruption before callAgent returns is a result; it leaves no ledger line and no worktree", async () => {
    setup();
    let dir = "";
    const invoker: Invoker = async (i) => {
      dir = checkoutIn(i.userPrompt);
      throw new Error("never reached");
    };
    const say = (s: string) => {
      if (s.startsWith("Calling")) throw new Error("interrupted");
    };
    const r = await submit(invoker, { say });
    expect(r).toMatchObject({ ok: false, reason: "call-failed" });
    expect(!r.ok && r.detail).toContain("interrupted");
    expect(fs.existsSync(fx.ledger)).toBe(false);
    onlyMainWorktree();
    expect(dir).toBe("");
  });

  it("11b. an invoker that throws mid-call still leaves no worktree and no ledger line", async () => {
    setup();
    let dir = "";
    const r = await submit(async (i) => {
      dir = checkoutIn(i.userPrompt);
      throw new Error("crash");
    });
    expect(r).toMatchObject({ ok: false, reason: "call-failed" });
    expect(dir).not.toBe("");
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(fx.ledger)).toBe(false);
    onlyMainWorktree();
  });
});

it("refuses a large deletion before isolated review and invalidates a previous pass", async () => {
  setup({ teamRun: false });
  const base = fx.fix("large.txt", "removed\n".repeat(40000));
  git(fx.env.repo, "checkout", "-q", loadRunState(fx.runDir).result_branch!.branch);
  git(fx.env.repo, "rm", "large.txt");
  fx.fix("src/web/a.txt", "after deletion\n");
  fx.setState(s => { s.result_branch!.base = base; });
  const input = { home: fx.env.home, project: "demo", implRunId: fx.runId };
  expect((await submit(async i => {
    expect(i.userPrompt).toContain("The diff is large");
    return evidenceReply(i.userPrompt);
  })).ok).toBe(true);
  expect(gateWithFacts(collectFacts(input)).ok).toBe(true);
  const config = path.join(fx.env.config, "preferences.yaml");
  fs.writeFileSync(config, fs.readFileSync(config, "utf8").replace(/^(?:# )?runtime_access: .*/m, "runtime_access: require-read-isolation"));
  fx.setState(s => { s.isolated = true; });
  const facts = collectFacts(input);
  expect(gateWithFacts(facts).ok).toBe(false);
  expect(facts.target).toBeUndefined();
  expect(await submit(async () => { throw new Error("unexpected review"); })).toMatchObject({
    ok: false, detail: expect.stringContaining("256 KiB"),
  });
});

describe.each([true, false])("independent review (Solo pipeline=%s)", solo => {
  it.each([undefined, 0, 45, 600, 1800])("passes the review timeout %s through the synthetic call", async value => {
    setup({ teamRun: !solo });
    if (value !== undefined) fx.env.editProjectYaml(t => t + `dispatcher:\n  wake_timeout_sec: ${value}\n`);
    const { seen, invoker } = recorder(i => solo ? evidenceReply(i.userPrompt) : reply(PASS));
    if (solo) {
      const result = await runPipelineReview({
        home: fx.env.home, project: "demo", implRunId: fx.runId, runDir: fx.runDir, maxRounds: 2,
        reviewer: "fe-member", record: () => {}, followup: async () => ({ ok: true }),
        submit: options => submitReview({ ...options, invoker, say: () => {} }),
      });
      expect(result.review).toBe("pass");
    } else {
      expect((await submit(invoker)).ok).toBe(true);
    }
    expect(seen.map(i => i.timeoutSec)).toEqual([value ?? 1800]);
  });
});
