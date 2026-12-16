import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker } from "../src/adapters/index.js";
import { runTeam } from "../src/dispatcher.js";
import { setFaultHook } from "../src/message-store.js";
import { outboxDir, proposalsDir } from "../src/policy.js";
import { acquireProjectLock } from "../src/project-lock.js";
import { loadRunState, type RunState } from "../src/run-store.js";
import { exitCodeForOutcome } from "../src/schema.js";
import { restoreProposalBaseline, saveProposalBaseline } from "../src/solo-review-io.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, makeEnv, write, type TestEnv } from "./helpers.js";
import { inboxOf, journalIntents, OK, reviewerOutbox, reviewSetup, scripted, type Script } from "./solo-review-helpers.js";

// Spec 31.9 rule 2: one test per crash seam of the review. A crash is a fault hook that throws; the resume is a new RunSession
// on the state.json the crash left. The fake agents keep their counters across both, so an extra wake shows.

let env: TestEnv;
afterEach(() => {
  setFaultHook(undefined);
  env?.cleanup();
});

const quiet = () => {};

/** Throws at the first `step` for which `when()` holds. */
function crashAt(step: string, when: () => boolean = () => true): void {
  let fired = false;
  setFaultHook((s) => {
    if (fired || s !== step || !when()) return;
    fired = true;
    throw new Error(`crash at ${step}`);
  });
}

/** Run until the crash, then resume once. `stage` is the review stage the crash left on disk. */
async function crashThenResume(script: Script, step: string, when?: (sc: ReturnType<typeof scripted>) => boolean, opts: { feResume?: boolean } = {}) {
  const r = reviewSetup(opts);
  env = r.env;
  const sc = scripted(env, script);
  crashAt(step, when ? () => when(sc) : undefined);
  await expect(runTeam({ project: r.project, task: r.task, runDir: r.runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: quiet })).rejects.toThrow(`crash at ${step}`);
  setFaultHook(undefined);
  // Read twice: the session works on the state it is given, and the test keeps what was on disk at the crash.
  const atCrash = loadRunState(r.runDir);
  const s = await runTeam({ project: env.project(), resume: loadRunState(r.runDir), runDir: r.runDir, invoker: sc.invoker, log: quiet });
  return { s, sc, runDir: r.runDir, atCrash };
}

/** The same scenario without a crash, for the "same result" comparison. */
async function uncrashed(script: Script) {
  const r = reviewSetup();
  const sc = scripted(r.env, script);
  const s = await runTeam({ project: r.project, task: r.task, runDir: r.runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: quiet });
  const state = loadRunState(r.runDir);
  r.env.cleanup();
  return { outcome: s.outcome, exit: exitCodeForOutcome(s.outcome), woken: sc.woken, reviews: state.reviews?.map((x) => x.verdict), stage: state.solo_review?.stage };
}

const reviewMail = (runDir: string) => inboxOf(runDir, "qa-member");
const reviewIntents = (runDir: string) => journalIntents(runDir, "qa-member").filter((k) => k.startsWith("review:"));
const stageOf = (s: RunState) => s.solo_review?.stage;

const PASS: Script = { review: () => "pass" };

describe("a crash at every seam of the review, then resume", () => {
  const seams: { step: string; when?: (sc: ReturnType<typeof scripted>) => boolean; kind: string }[] = [
    { step: "review:staged", kind: "review" },
    { step: "review:sent", kind: "review" },
    { step: "review:parked", kind: "review" },
    { step: "wake:ready", when: (sc) => sc.reviewInputs.length === 1, kind: "review" },
    { step: "review:judged", kind: "judged" },
    { step: "review:applied", kind: "judged" },
  ];
  for (const seam of seams) {
    it(`${seam.step}: one review mail, no extra wake, the same result as without the crash`, async () => {
      const want = await uncrashed(PASS);
      const { s, sc, runDir, atCrash } = await crashThenResume(PASS, seam.step, seam.when);
      expect(stageOf(atCrash)?.kind).toBe(seam.kind);
      expect(s.endReason).toBe("done");
      expect(s.outcome).toBe(want.outcome);
      expect(exitCodeForOutcome(s.outcome)).toBe(want.exit);
      expect(sc.woken).toEqual(want.woken);
      expect(reviewMail(runDir)).toHaveLength(1);
      expect(reviewIntents(runDir)).toHaveLength(1);
      const state = loadRunState(runDir);
      expect(state.reviews?.map((x) => x.verdict)).toEqual(want.reviews);
      expect(stageOf(state)).toMatchObject({ kind: want.stage?.kind, verdict: (want.stage as { verdict?: string }).verdict });
      // The done left the implementer's outbox exactly once and is not reviewed or routed again.
      const outbox = path.join(runDir, "mail", "outbox", "fe-member");
      expect(fs.existsSync(outbox) ? fs.readdirSync(outbox).filter((f) => f.endsWith(".md")) : []).toEqual([]);
      expect(fs.readdirSync(path.join(runDir, "mail", "parked-done"))).toHaveLength(1);
      expect(state.notes?.some((n) => n.includes("another done"))).toBeFalsy();
    });
  }

  it("the implementer's wake:ready (stage implementing on disk): the done is reviewed once after the resume", async () => {
    const { s, sc, runDir, atCrash } = await crashThenResume(PASS, "wake:ready", (sc) => sc.implInputs.length === 1 && sc.reviewInputs.length === 0);
    expect(stageOf(atCrash)).toEqual({ kind: "implementing" });
    expect(s.outcome).toBe("completed");
    expect(sc.woken).toEqual(["fe-member", "qa-member"]);
    expect(reviewMail(runDir)).toHaveLength(1);
  });

  it("review:judged, and the reply file is deleted: the stored verdict is applied", async () => {
    const script: Script = { review: () => "fail" };
    const r = reviewSetup();
    env = r.env;
    const sc = scripted(env, script);
    setFaultHook((step) => {
      if (step !== "review:judged") return;
      fs.rmSync(path.join(reviewerOutbox(sc.reviewInputs.at(-1)!), "verdict.md"));
      throw new Error("crash at review:judged");
    });
    await expect(runTeam({ project: r.project, task: r.task, runDir: r.runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: quiet })).rejects.toThrow("crash at review:judged");
    setFaultHook(undefined);
    const s = await runTeam({ project: env.project(), resume: loadRunState(r.runDir), runDir: r.runDir, invoker: sc.invoker, log: quiet });
    expect(sc.woken).toEqual(["fe-member", "qa-member"]);
    expect(s.outcome).toBe("partial");
    expect(exitCodeForOutcome(s.outcome)).toBe(2);
    expect(fs.readFileSync(path.join(r.runDir, "result.md"), "utf8")).toContain("Finding 1: fail");
    expect(stageOf(loadRunState(r.runDir))).toMatchObject({ kind: "closed", verdict: "fail" });
  });

  it("a send-back applied before the crash is not sent twice, and the implementer keeps its session", async () => {
    const script: Script = { review: (n) => (n === 1 ? "changes_requested" : "pass") };
    const { s, sc, runDir } = await crashThenResume(script, "review:applied", undefined, { feResume: true });
    expect(s.outcome).toBe("completed");
    expect(sc.woken).toEqual(["fe-member", "qa-member", "fe-member", "qa-member"]);
    expect(sc.implInputs[1]!.sessionId).toBe("impl-session");
    expect(journalIntents(runDir, "fe-member").filter((k) => k.includes(":changes:"))).toHaveLength(1);
    expect(reviewMail(runDir)).toHaveLength(2);
  });
});

describe("a crash in the no-verdict path", () => {
  it("review:applied of a nudge (stage silent on disk): one nudge per turn, the run ends as without the crash", async () => {
    const script: Script = { review: () => undefined };
    const want = await uncrashed(script);
    const { s, sc, runDir, atCrash } = await crashThenResume(script, "review:applied");
    expect(stageOf(atCrash)).toMatchObject({ kind: "silent", n: 0 });
    expect(s.outcome).toBe(want.outcome);
    expect(sc.woken).toEqual(want.woken);
    const mail = reviewMail(runDir);
    expect(mail).toHaveLength(3);
    expect(reviewIntents(runDir).filter((k) => k.endsWith(":task"))).toHaveLength(1);
    expect(loadRunState(runDir).solo_review).toMatchObject({ nudges: 2, stage: { kind: "closed", verdict: "no-verdict" } });
  });

  it("wake:ready of the nudged reviewer (a nudge-born review stage on disk): no task mail is sent again, its pass is judged", async () => {
    const script: Script = { review: (n) => (n === 2 ? "pass" : undefined) };
    const { s, sc, runDir, atCrash } = await crashThenResume(script, "wake:ready", (sc) => sc.reviewInputs.length === 2);
    expect(stageOf(atCrash)).toMatchObject({ kind: "review", n: 1, nudged: true });
    expect(s.outcome).toBe("completed");
    expect(sc.woken).toEqual(["fe-member", "qa-member", "qa-member"]);
    expect(reviewMail(runDir)).toHaveLength(2);
    expect(reviewIntents(runDir).filter((k) => k.endsWith(":task"))).toHaveLength(1);
    expect(reviewIntents(runDir).filter((k) => k.endsWith(":nudge"))).toHaveLength(1);
  });

  it("review:applied after a nudge is replayed on the nudge-born review stage: still no task mail for it", async () => {
    // The first nudge is applied, then the next turn (the nudged wake) crashes at its own review:applied (silent again).
    const script: Script = { review: () => undefined };
    let applied = 0;
    const r = reviewSetup();
    env = r.env;
    const sc = scripted(env, script);
    setFaultHook((step) => {
      if (step === "review:applied" && ++applied === 2) throw new Error("crash at review:applied");
    });
    await expect(runTeam({ project: r.project, task: r.task, runDir: r.runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: quiet })).rejects.toThrow("crash at review:applied");
    setFaultHook(undefined);
    expect(stageOf(loadRunState(r.runDir))).toMatchObject({ kind: "silent", n: 1 });
    const s = await runTeam({ project: env.project(), resume: loadRunState(r.runDir), runDir: r.runDir, invoker: sc.invoker, log: quiet });
    expect(s.outcome).toBe("partial");
    expect(sc.woken).toEqual(["fe-member", "qa-member", "qa-member", "qa-member"]);
    expect(reviewIntents(r.runDir).filter((k) => k.endsWith(":task"))).toHaveLength(1);
    expect(reviewIntents(r.runDir).filter((k) => k.endsWith(":nudge"))).toHaveLength(2);
  });
});

describe("resume after an interrupted reviewer wake", () => {
  it("a cancelled reviewer wake (Review Focus 4): the stage stays review, the resume wakes it on the same mail", async () => {
    const r = reviewSetup();
    env = r.env;
    const ac = new AbortController();
    const sc = scripted(env, PASS);
    const cancelling: Invoker = async (i) => {
      if (i.agent.name === "qa-member" && !ac.signal.aborted) {
        sc.woken.push(i.agent.name);
        ac.abort();
        return { ok: false, text: "", exitCode: 130, timedOut: false, cancelled: true };
      }
      return sc.invoker(i);
    };
    const s1 = await runTeam({ project: r.project, task: r.task, runDir: r.runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: cancelling, log: quiet, signal: ac.signal });
    expect(s1.endReason).toBe("cancelled");
    const at = loadRunState(r.runDir);
    expect(stageOf(at)?.kind).toBe("review");
    const firstId = reviewMail(r.runDir)[0]!.meta.id;
    const s2 = await runTeam({ project: env.project(), resume: loadRunState(r.runDir), runDir: r.runDir, invoker: sc.invoker, log: quiet });
    expect(s2.outcome).toBe("completed");
    expect(sc.woken).toEqual(["fe-member", "qa-member", "qa-member"]);
    const mail = reviewMail(r.runDir);
    expect(mail).toHaveLength(1);
    expect(mail[0]!.meta.id).toBe(firstId);
    expect(sc.reviewInputs.at(-1)!.userPrompt).toContain(String(firstId));
  });

  it("wake:ready with a pass already written: the resume judges it without waking the reviewer again", async () => {
    const { s, sc, atCrash } = await crashThenResume(PASS, "wake:ready", (sc) => sc.reviewInputs.length === 1);
    expect(stageOf(atCrash)?.kind).toBe("review");
    expect(sc.reviewInputs).toHaveLength(1);
    expect(s.outcome).toBe("completed");
  });

  it("proposal baseline: a proposal the reviewer wrote before the guard ran is gone after the resume; the implementer's stays", async () => {
    const r = reviewSetup();
    env = r.env;
    const props = proposalsDir(env.project());
    const mine = path.join(props, "lessons", "rev-impl-note.md");
    // Under the run's own short id: with another run started since, only those are known to be the reviewer's to undo.
    const theirs = path.join(props, "lessons", "rev-reviewer-x.md");
    const proposal = `---\nstatus: proposed\ndate: 2026-12-16\ntitle: T\nproposed_by: fe-member\nrun: run-rev\n---\nfacts\n`;
    let crashed = false;
    const FAIL = { ok: false, text: "", exitCode: 1, timedOut: false, error: "boom" };
    const base = scripted(env, {
      impl: (i) => {
        write(mine, proposal);
        write(path.join(i.workspace!.dir, "src", "login.ts"), "export const v = 1;\n");
        write(path.join(outboxDir(i.project, "fe-member"), "done.md"), `---\ntype: done\nsubject: login page\noutcome: completed\n---\n\n${FULL_DONE}\n`);
      },
      review: () => "pass",
    });
    // The reviewer's first attempt writes a proposal and fails; the process dies while that attempt is set aside, before any guard ran.
    const sc = {
      ...base,
      invoker: (async (i) => {
        if (i.agent.name === "qa-member" && !crashed) {
          crashed = true;
          base.woken.push(i.agent.name);
          write(theirs, proposal);
          return FAIL;
        }
        return base.invoker(i);
      }) as Invoker,
    };
    setFaultHook((step) => {
      if (step === "park:before-finish" && crashed) throw new Error("crash in the reviewer's wake");
    });
    await expect(runTeam({ project: r.project, task: r.task, runDir: r.runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: quiet })).rejects.toThrow("crash in the reviewer's wake");
    setFaultHook(undefined);
    expect(fs.existsSync(theirs)).toBe(true);
    // A run that starts after the crash writes a proposal under its own short id before this one is resumed.
    fs.mkdirSync(path.join(env.project().paths.runs, "29991231T000000000Z-zz99zz99"), { recursive: true });
    const otherRun = path.join(props, "decisions", "zz99zz99-their-note.md");
    write(otherRun, proposal);
    const s = await runTeam({ project: env.project(), resume: loadRunState(r.runDir), runDir: r.runDir, invoker: sc.invoker, log: quiet });
    expect(s.outcome).toBe("completed");
    expect(sc.woken).toEqual(["fe-member", "qa-member", "qa-member"]);
    expect(fs.existsSync(theirs)).toBe(false);
    expect(fs.readFileSync(mine, "utf8")).toBe(proposal);
    // Another run's proposal written between the crash and the resume is that run's own.
    expect(fs.readFileSync(otherRun, "utf8")).toBe(proposal);
    expect(fs.existsSync(path.join(r.runDir, "guard", "proposals-baseline"))).toBe(false);
  });
});

const propOf = (status: string, run = "run-rev") => `---\nstatus: ${status}\ndate: 2026-12-16\ntitle: T\nproposed_by: fe-member\nrun: ${run}\n---\nfacts\n`;

describe("the proposal baseline with another run live", () => {
  it("a run that started before the baseline and holds a live lock keeps the proposal it wrote after it; the reviewer's own-id one goes", async () => {
    const r = reviewSetup();
    env = r.env;
    const props = proposalsDir(env.project());
    // A team run that started long before this one and is still running.
    const lease = acquireProjectLock(env.project().paths.root, "20200101T000000000Z-team1234");
    try {
      const theirs = path.join(props, "decisions", "team1234-their-note.md");
      const reviewers = path.join(props, "lessons", "rev-reviewer-note.md");
      let crashed = false;
      const FAIL = { ok: false, text: "", exitCode: 1, timedOut: false, error: "boom" };
      const base = scripted(env, { review: () => "pass" });
      const invoker: Invoker = async (i) => {
        if (i.agent.name === "qa-member" && !crashed) {
          crashed = true;
          base.woken.push(i.agent.name);
          write(reviewers, propOf("proposed"));
          return FAIL;
        }
        return base.invoker(i);
      };
      setFaultHook((step) => {
        if (step === "park:before-finish" && crashed) throw new Error("crash in the reviewer's wake");
      });
      await expect(runTeam({ project: r.project, task: r.task, runDir: r.runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker, log: quiet })).rejects.toThrow("crash in the reviewer's wake");
      setFaultHook(undefined);
      // The team run writes its proposal during the downtime.
      write(theirs, propOf("proposed", "20200101T000000000Z-team1234"));
      const s = await runTeam({ project: env.project(), resume: loadRunState(r.runDir), runDir: r.runDir, invoker, log: quiet });
      expect(s.outcome).toBe("completed");
      expect(fs.readFileSync(theirs, "utf8")).toBe(propOf("proposed", "20200101T000000000Z-team1234"));
      expect(fs.existsSync(reviewers)).toBe(false);
      expect(loadRunState(r.runDir).notes?.some((n) => n.includes("put back"))).toBe(true);
    } finally {
      lease.release();
    }
  });
});

describe("the proposal baseline", () => {
  it("leaves alone what is not this run's to undo: other runs' proposals, and a status a person decided", () => {
    env = makeEnv();
    const runDir = path.join(env.root, "run-b");
    const root = path.join(env.root, "proposals");
    const decidedFile = path.join(root, "lessons", "rev-decided.md");
    write(decidedFile, propOf("proposed"));
    saveProposalBaseline(runDir, root, { stamp: "20261216T000000000Z" });
    // Between the reviewer's wake and the resume: another run writes its own proposal, you accept one, the reviewer adds one.
    const other = path.join(root, "decisions", "zz99-other.md");
    write(other, propOf("proposed", "run-zz99"));
    write(decidedFile, propOf("accepted"));
    const illegit = path.join(root, "notes", "rev-reviewer.md");
    write(illegit, propOf("proposed"));
    const stamps: string[] = [];
    expect(
      restoreProposalBaseline(runDir, root, {
        foreignPrefixes: (stamp) => {
          stamps.push(stamp);
          return ["zz99"];
        },
      }),
    ).toBe(true);
    expect(stamps).toEqual(["20261216T000000000Z"]);
    expect(fs.readFileSync(other, "utf8")).toBe(propOf("proposed", "run-zz99"));
    expect(fs.readFileSync(decidedFile, "utf8")).toBe(propOf("accepted"));
    expect(fs.existsSync(illegit)).toBe(false);
    // The folder the reviewer's file needed is gone with it.
    expect(fs.existsSync(path.join(root, "notes"))).toBe(false);
  });

  it("a file the reviewer created is removed even when it says accepted: only a decision on an existing proposal is kept", () => {
    env = makeEnv();
    const runDir = path.join(env.root, "run-b");
    const root = path.join(env.root, "proposals");
    write(path.join(root, "lessons", "rev-a.md"), propOf("proposed"));
    saveProposalBaseline(runDir, root);
    const forged = path.join(root, "lessons", "rev-forged.md");
    write(forged, propOf("accepted"));
    expect(restoreProposalBaseline(runDir, root)).toBe(true);
    expect(fs.existsSync(forged)).toBe(false);
  });

  it("while another run may have written the tree, only this run's own proposals are put back; the rest is reported", () => {
    env = makeEnv();
    const runDir = path.join(env.root, "run-b");
    const root = path.join(env.root, "proposals");
    const own = path.join(root, "lessons", "rev-a.md");
    write(own, propOf("proposed"));
    saveProposalBaseline(runDir, root, { stamp: "20261216T000000000Z", live: ["20261201T000000000Z-team1234"] });
    write(own, propOf("proposed", "changed"));
    const ownNew = path.join(root, "lessons", "rev-new.md");
    write(ownNew, propOf("proposed"));
    const team = path.join(root, "decisions", "team1234-x.md");
    write(team, propOf("proposed", "run-team"));
    const unknown = path.join(root, "lessons", "x.md");
    write(unknown, propOf("proposed"));
    const seen: string[][] = [];
    const left: string[] = [];
    const ok = restoreProposalBaseline(runDir, root, {
      othersActive: (m) => {
        seen.push(m.live);
        return m.live.length > 0;
      },
      ownPrefix: "rev",
      left: (f) => left.push(f),
    });
    expect(ok).toBe(true);
    expect(seen).toEqual([["20261201T000000000Z-team1234"]]);
    expect(fs.readFileSync(own, "utf8")).toBe(propOf("proposed"));
    expect(fs.existsSync(ownNew)).toBe(false);
    expect(fs.existsSync(team)).toBe(true);
    expect(fs.existsSync(unknown)).toBe(true);
    expect(left.sort()).toEqual([team, unknown].sort());
  });

  it("never writes through a link: a linked folder under the tree is replaced, a linked parent of the tree is not restored", () => {
    env = makeEnv();
    const runDir = path.join(env.root, "run-b");
    const root = path.join(env.root, "proposals");
    const outside = path.join(env.root, "outside");
    fs.mkdirSync(outside);
    write(path.join(root, "lessons", "rev-a.md"), propOf("proposed"));
    saveProposalBaseline(runDir, root);
    fs.rmSync(path.join(root, "lessons"), { recursive: true });
    fs.symlinkSync(outside, path.join(root, "lessons"));
    expect(restoreProposalBaseline(runDir, root)).toBe(true);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.lstatSync(path.join(root, "lessons")).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(root, "lessons", "rev-a.md"), "utf8")).toBe(propOf("proposed"));

    // The tree's parent folder became a link after the baseline: nothing is written there.
    const home = path.join(env.root, "home2");
    const tree = path.join(home, "p", "proposals");
    write(path.join(tree, "lessons", "rev-b.md"), propOf("proposed"));
    saveProposalBaseline(runDir, tree);
    fs.renameSync(path.join(home, "p"), path.join(home, "real-p"));
    fs.symlinkSync(path.join(home, "real-p"), path.join(home, "p"));
    write(path.join(tree, "lessons", "rev-new.md"), propOf("proposed"));
    expect(restoreProposalBaseline(runDir, tree)).toBe(false);
    expect(fs.existsSync(path.join(tree, "lessons", "rev-new.md"))).toBe(true);
    expect(fs.existsSync(path.join(runDir, "guard", "proposals-baseline"))).toBe(false);
  });

  it("restores the tree only when the baseline is complete, then removes it", () => {
    env = makeEnv();
    const runDir = path.join(env.root, "run-b");
    const root = path.join(env.root, "proposals");
    write(path.join(root, "lessons", "a.md"), "a\n");
    write(path.join(root, "decisions", "b.md"), "b\n");
    saveProposalBaseline(runDir, root);
    write(path.join(root, "lessons", "a.md"), "changed\n");
    fs.rmSync(path.join(root, "decisions", "b.md"));
    write(path.join(root, "lessons", "new.md"), "new\n");
    expect(restoreProposalBaseline(runDir, root)).toBe(true);
    expect(fs.readFileSync(path.join(root, "lessons", "a.md"), "utf8")).toBe("a\n");
    expect(fs.readFileSync(path.join(root, "decisions", "b.md"), "utf8")).toBe("b\n");
    expect(fs.existsSync(path.join(root, "lessons", "new.md"))).toBe(false);
    // The baseline is gone: a second restore does nothing.
    write(path.join(root, "lessons", "later.md"), "later\n");
    expect(restoreProposalBaseline(runDir, root)).toBe(false);
    expect(fs.existsSync(path.join(root, "lessons", "later.md"))).toBe(true);
  });

  it("an unfinished baseline (no completion marker) is never restored", () => {
    env = makeEnv();
    const runDir = path.join(env.root, "run-b");
    const root = path.join(env.root, "proposals");
    write(path.join(root, "lessons", "a.md"), "a\n");
    saveProposalBaseline(runDir, root);
    fs.rmSync(path.join(runDir, "guard", "proposals-baseline.complete"));
    write(path.join(root, "lessons", "new.md"), "new\n");
    expect(restoreProposalBaseline(runDir, root)).toBe(false);
    expect(fs.existsSync(path.join(root, "lessons", "new.md"))).toBe(true);
  });
});

describe("a run without a reviewer", () => {
  it("v2 state: a crash at wake:ready resumes as before (no review, schema 2)", async () => {
    env = makeEnv();
    const project = env.project();
    const runDir = path.join(project.paths.runs, "run-solo");
    const task = prepareTask({ text: "clarify the login story", cwd: env.root, runDir });
    const woken: string[] = [];
    const invoker: Invoker = async (i) => {
      woken.push(i.agent.name);
      write(path.join(outboxDir(i.project, "fe-member"), "all-done.md"), `---\ntype: done\nsubject: all done\noutcome: completed\n---\n\n${FULL_DONE}\n`);
      return OK;
    };
    crashAt("wake:ready");
    await expect(runTeam({ project, task, runDir, soloAgent: "fe-member", invoker, log: quiet })).rejects.toThrow("crash at wake:ready");
    setFaultHook(undefined);
    const at = loadRunState(runDir);
    expect(at.schema_version).toBe(2);
    expect(at.solo_review).toBeUndefined();
    const s = await runTeam({ project: env.project(), resume: loadRunState(runDir), runDir, invoker, log: quiet });
    expect(s.endReason).toBe("done");
    expect(s.outcome).toBe("completed");
    expect(woken).toEqual(["fe-member"]);
    const state = loadRunState(runDir);
    expect(state.schema_version).toBe(2);
    expect(state.solo_review).toBeUndefined();
    expect(fs.existsSync(path.join(runDir, "guard", "proposals-baseline"))).toBe(false);
  });
});

describe("a crash after the run ended (stage closed on disk)", () => {
  it("run:ended after a pass: a reopen starts from the closed stage and reviews again", async () => {
    const { s, sc, runDir } = await (async () => {
      const r = reviewSetup();
      env = r.env;
      const sc = scripted(env, PASS);
      crashAt("run:ended");
      await expect(runTeam({ project: r.project, task: r.task, runDir: r.runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: quiet })).rejects.toThrow("crash at run:ended");
      setFaultHook(undefined);
      const at = loadRunState(r.runDir);
      expect(stageOf(at)).toMatchObject({ kind: "closed", verdict: "pass" });
      const s = await runTeam({ project: env.project(), resume: loadRunState(r.runDir), runDir: r.runDir, followup: { text: "also add logout" }, invoker: sc.invoker, log: quiet });
      return { s, sc, runDir: r.runDir };
    })();
    expect(s.outcome).toBe("completed");
    expect(sc.woken).toEqual(["fe-member", "qa-member", "fe-member", "qa-member"]);
    expect(reviewMail(runDir)).toHaveLength(2);
  });
});

describe("a crash after the verdict was applied but before the run's end was stored", () => {
  // Final review IMPORTANT 1: the stage is closed and the done is parked, but end_reason is not stored yet.
  const OPEN_PR_DONE = `---\ntype: done\nsubject: login page\noutcome: completed\nopen_pr: true\n---\n\n${FULL_DONE}\n`;
  const script = (review: string): Script => ({
    impl: (i, n) => {
      write(path.join(i.workspace!.dir, "src", "login.ts"), `export const v = ${n};\n`);
      write(path.join(outboxDir(i.project, "fe-member"), "done.md"), OPEN_PR_DONE);
    },
    review: () => review,
  });
  const prCalls: string[] = [];
  const pr = (cmd: string, args: string[]) => {
    prCalls.push(`${cmd} ${args[0]}`);
    return cmd === "gh" ? { ok: true, out: "https://example.com/o/r/pull/1\n" } : { ok: true, out: "" };
  };

  // review:closed: right after the closed stage is stored. run:lead-finished: the work is committed, the end is not stored.
  for (const step of ["review:closed", "run:lead-finished"]) {
    for (const verdict of ["pass", "fail"]) {
      it(`${step}, ${verdict}: the resume ends as without the crash (end, outcome, exit code, result.md), and open_pr is still honoured`, async () => {
        const a = reviewSetup();
        const scA = scripted(a.env, script(verdict));
        prCalls.length = 0;
        const want = await runTeam({ project: a.project, task: a.task, runDir: a.runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: scA.invoker, log: quiet, pr });
        const wantResult = fs.readFileSync(path.join(a.runDir, "result.md"), "utf8");
        const wantPr = [...prCalls];
        a.env.cleanup();

        const r = reviewSetup();
        env = r.env;
        const sc = scripted(env, script(verdict));
        crashAt(step);
        await expect(runTeam({ project: r.project, task: r.task, runDir: r.runDir, soloAgent: "fe-member", soloReviewer: "qa-member", invoker: sc.invoker, log: quiet, pr })).rejects.toThrow(`crash at ${step}`);
        setFaultHook(undefined);
        const atCrash = loadRunState(r.runDir);
        expect(stageOf(atCrash)).toMatchObject({ kind: "closed", verdict });
        expect(atCrash.end_reason).toBeUndefined();
        prCalls.length = 0;
        const s = await runTeam({ project: env.project(), resume: loadRunState(r.runDir), runDir: r.runDir, invoker: sc.invoker, log: quiet, pr });
        expect(s.endReason).toBe(want.endReason);
        expect(s.outcome).toBe(want.outcome);
        expect(exitCodeForOutcome(s.outcome)).toBe(exitCodeForOutcome(want.outcome));
        expect(sc.woken).toEqual(["fe-member", "qa-member"]);
        expect(fs.readFileSync(path.join(r.runDir, "result.md"), "utf8")).toBe(wantResult);
        const state = loadRunState(r.runDir);
        expect(state.end_reason).toBe("done");
        expect(state.outcome).toBe(want.outcome);
        expect(state.reviews?.map((x) => x.verdict)).toEqual([verdict]);
        expect(s.pr?.status).toBe(want.pr?.status);
        expect(prCalls).toEqual(wantPr);
        if (verdict === "pass") {
          expect(prCalls.some((c) => c.startsWith("gh"))).toBe(true);
          expect(s.resultBranch?.files).toBe(1);
        }
      });
    }
  }
});
