import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { git } from "./helpers.js";
import baseline from "./fixtures/help-baseline-0464a71.json" with { type: "json" };
import { submitReview } from "../src/review-submit.js";
import { evidenceReply, reply, makeReviewFixture, type ReviewFixture } from "./review-fixture.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "..", "src", "cli.ts");
const tsx = path.join(here, "..", "node_modules", ".bin", "tsx");
const fake = path.join(here, "fixtures", "runtime", "fake-claude.mjs");

let fx: ReviewFixture;
afterEach(() => fx?.env.cleanup());

/** The real CLI, with a scripted stand-in for `claude` (the reviewer runs on claude-code). */
function setup(verdictText = "Looks right.\nREVIEW_VERDICT: pass", soloTask?: string) {
  fx = makeReviewFixture(soloTask ? { task: soloTask } : { teamRun: true, reviewerRuntime: "claude-code" });
  const root = fx.env.root;
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  const scriptFile = path.join(root, "script.json");
  fs.writeFileSync(scriptFile, JSON.stringify({ calls: [{ agent: "fe-member", result: verdictText }, { agent: "fe-member", result: verdictText }] }));
  const tmp = path.join(root, "tmp");
  fs.mkdirSync(tmp);
  const vars = { ...process.env, TMPDIR: tmp, PATH: `${bin}:${process.env.PATH}`, FAKE_SCRIPT: scriptFile };
  const sync = (args: string[]) => {
    const r = spawnSync(tsx, [cli, "--home", fx.env.home, ...args], { encoding: "utf8", env: vars, stdio: ["ignore", "pipe", "pipe"] });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { sync, tmp };
}

const submitArgs = () => ["review", "submit", fx.runId, "--reviewer", "fe-member", "-p", "demo"];
const gateArgs = (...more: string[]) => ["review", "gate", fx.runId, "-p", "demo", ...more];

/** Every file under a directory with its bytes, to compare before and after. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        out[p + "/"] = "dir";
        walk(p);
      } else out[p] = fs.readFileSync(p).toString("base64");
    }
  };
  walk(dir);
  return out;
}

/** What is in TMPDIR, apart from tsx's own transpile cache (the CLI itself runs under tsx). */
const scratch = (tmp: string) => Object.fromEntries(Object.entries(snapshot(tmp)).filter(([p]) => !path.relative(tmp, p).startsWith("tsx-")));

describe("review submit / review gate", { timeout: 90_000 }, () => {
  it("shows validated Solo acceptance references only while the reviewed delivery passes", async () => {
    const t = setup(undefined, "## Acceptance criteria\n- Add feature\n- Preserve first line");
    const review = await submitReview({
      home: fx.env.home, project: "demo", implRunId: fx.runId, reviewer: "fe-member", say: () => {},
      invoker: async (i) => reply(evidenceReply(i.userPrompt).text.replace("verify:1", "src/web/a.txt:2")),
    });
    expect(review.ok).toBe(true);
    const result = t.sync(gateArgs("--json"));
    expect(result.code, result.err + result.out).toBe(0);
    const body = JSON.parse(result.out);
    expect(body.entry).toMatchObject({ head: fx.head, verify_head: fx.head, evidence: { tree: fx.treeOf(fx.head) } });
    expect(body.acceptance).toEqual([
      { id: "task", result: "pass", ref: "src/web/a.txt:2" },
      { id: "task:L2", result: "pass", ref: "verify:1" },
      { id: "task:L3", result: "pass", ref: "verify:1" },
    ]);
    // A valid reply can still be present when the run itself blocks delivery.
    fx.setState((s) => { s.outcome = "blocked"; });
    const blocked = t.sync(gateArgs("--json"));
    expect(blocked.code).toBe(1);
    expect(JSON.parse(blocked.out)).toMatchObject({ ok: false, reason: "run-blocked" });
    expect(JSON.parse(blocked.out)).not.toHaveProperty("acceptance");

    fx.setState((s) => { s.outcome = "partial"; });
    fs.appendFileSync(path.join(fx.runDir, "task.md"), "\n- More work");
    const stale = t.sync(gateArgs("--json"));
    expect(stale.code).toBe(1);
    expect(JSON.parse(stale.out)).toMatchObject({ ok: false, reason: "stale-input" });
    expect(JSON.parse(stale.out)).not.toHaveProperty("acceptance");
  });

  it("submit prints verdict, review_id and runtime and exits 0; gate then exits 0", () => {
    const t = setup();
    const s = t.sync(submitArgs());
    expect(s.code).toBe(0);
    expect(s.out).toMatch(/verdict: pass/);
    expect(s.out).toMatch(/review_id: \S+/);
    expect(s.out).toMatch(/runtime: claude-code/);
    const g = t.sync(gateArgs());
    expect(g.code).toBe(0);
    const j = t.sync(gateArgs("--json"));
    expect(j.code).toBe(0);
    const body = JSON.parse(j.out);
    expect(body).toMatchObject({ ok: true, entry: { verdict: "pass", head: fx.head, impl_run_id: fx.runId } });
    expect(body.reason).toBeUndefined();
    expect(body).not.toHaveProperty("acceptance");
  });

  it("submit exits 0 on changes_requested, and the gate then refuses it", () => {
    const t = setup("Needs work.\nREVIEW_VERDICT: changes_requested");
    expect(t.sync(submitArgs())).toMatchObject({ code: 0, out: expect.stringContaining("verdict: changes_requested") });
    const g = t.sync(gateArgs());
    expect(g.code).toBe(1);
    expect(g.out).toMatch(/^reject verdict-changes_requested: /m);
  });

  it("after a pass, a new commit on the result branch makes the gate exit 1 with head-moved", () => {
    const t = setup();
    expect(t.sync(submitArgs()).code).toBe(0);
    fx.commitOnBranch("src/web/b.txt", "later\n");
    const g = t.sync(gateArgs());
    expect(g.code).toBe(1);
    expect(g.out).toMatch(/^reject head-moved: .+/m);
    const j = JSON.parse(t.sync(gateArgs("--json")).out);
    expect(j).toMatchObject({ ok: false, reason: "head-moved" });
    expect(typeof j.detail).toBe("string");
  });

  it("after a pass, an edit to the run's task.md makes the gate exit 1 with stale-input", () => {
    const t = setup();
    expect(t.sync(submitArgs()).code).toBe(0);
    fs.appendFileSync(path.join(fx.runDir, "task.md"), "Also: a new requirement.\n");
    const g = t.sync(gateArgs());
    expect(g.code).toBe(1);
    expect(g.out).toMatch(/^reject stale-input: .+/m);
  });

  it("without a ledger the gate says no-entry (exit 1), also as json", () => {
    const t = setup();
    const g = t.sync(gateArgs());
    expect(g.code).toBe(1);
    expect(g.out).toMatch(/^reject no-entry: /m);
    expect(JSON.parse(t.sync(gateArgs("--json")).out)).toMatchObject({ ok: false, reason: "no-entry" });
  });

  it("an unknown run is a reject no-run, not a crash", () => {
    const t = setup();
    const g = t.sync(["review", "gate", "20261216T000000000Z-nope", "-p", "demo"]);
    expect(g.code).toBe(1);
    expect(g.out).toMatch(/^reject no-run: /m);
  });

  it("a corrupt ledger line is reject ledger-corrupt with its detail", () => {
    const t = setup();
    fs.writeFileSync(fx.ledger, "not json\n");
    const g = t.sync(gateArgs());
    expect(g.code).toBe(1);
    expect(g.out).toMatch(/^reject ledger-corrupt: .*does not parse/m);
  });

  /** HEAD, config, index and every ref of the repo: everything but the object store, which may legitimately be left alone. */
  const gitState = () => {
    const dir = path.join(fx.env.repo, ".git");
    const out: Record<string, string> = {};
    for (const f of ["HEAD", "config", "index", "packed-refs"]) if (fs.existsSync(path.join(dir, f))) out[f] = fs.readFileSync(path.join(dir, f)).toString("base64");
    out.refs = git(fx.env.repo, "for-each-ref");
    const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out[path.relative(dir, p)] = fs.readFileSync(p).toString("base64"); } };
    walk(path.join(dir, "refs"));
    out.worktrees = fs.existsSync(path.join(dir, "worktrees")) ? fs.readdirSync(path.join(dir, "worktrees")).join(",") : "";
    return out;
  };

  it("gate is strictly read-only: the whole home, .git state and TMPDIR are unchanged, passing or rejecting", () => {
    const t = setup();
    expect(t.sync(submitArgs()).code).toBe(0);
    const before = { files: snapshot(fx.env.home), git: gitState(), tmp: scratch(t.tmp) };
    for (const args of [gateArgs(), gateArgs("--json")]) expect(t.sync(args).code).toBe(0);
    fx.commitOnBranch("src/web/c.txt", "x\n");
    const mid = { git: gitState() };
    expect(t.sync(gateArgs()).code).toBe(1);
    expect(gitState()).toEqual(mid.git);
    expect(snapshot(fx.env.home)).toEqual(before.files);
    expect(scratch(t.tmp)).toEqual(before.tmp);
    expect(before.git).toBeDefined();
  });

  it("a first-run gate with no ledger creates no file or directory", () => {
    const t = setup();
    expect(fs.existsSync(fx.ledger)).toBe(false);
    const before = { files: snapshot(fx.env.home), git: gitState(), tmp: scratch(t.tmp) };
    expect(t.sync(gateArgs()).code).toBe(1);
    expect(fs.existsSync(fx.ledger)).toBe(false);
    expect(fs.existsSync(`${fx.ledger}.lock`)).toBe(false);
    expect(snapshot(fx.env.home)).toEqual(before.files);
    expect(gitState()).toEqual(before.git);
    expect(scratch(t.tmp)).toEqual(before.tmp);
  });

  it("gate leaves the implementation run's state.json and result.md byte for byte as they were", () => {
    const t = setup();
    fs.writeFileSync(path.join(fx.runDir, "result.md"), "# result\nok\n");
    t.sync(submitArgs());
    const read = () => ({ s: fs.readFileSync(path.join(fx.runDir, "state.json")), r: fs.readFileSync(path.join(fx.runDir, "result.md")) });
    const before = read();
    t.sync(gateArgs());
    expect(read()).toEqual(before);
  });

  it("submit without --reviewer exits 1 and records nothing", () => {
    const t = setup();
    const r = t.sync(["review", "submit", fx.runId, "-p", "demo"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/--reviewer/);
    expect(fs.existsSync(fx.ledger)).toBe(false);
  });

  it("submit refusals exit 1 and print the reason", () => {
    const t = setup();
    fx.commitOnBranch("src/web/b.txt", "later\n");
    const r = t.sync(submitArgs());
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/head-moved/);
  });

  it("checks internal help including detach, Solo selection evidence and local recovery receipts", () => {
    const t = setup();
    for (const [c, text] of Object.entries(baseline as Record<string, string>)) {
      const help = t.sync([c, "--help"]).out.trimEnd();
      if (c === "status") {
        const preview = "  --draft-preview <who>  read agent drafts with exact --task-id and --json\n";
        expect(help, c).toBe(text.trimEnd().replace("  --task-id <id>", preview + "  --task-id <id>"));
        continue;
      }
      if (c !== "run" && c !== "resume") {
        expect(help, c).toBe(text.trimEnd());
        continue;
      }
      const added = /^  --detach +with --json:[^\n]*(?:\n {4,}[^\n]*)*\n  --json +with --detach:[^\n]*(?:\n {4,}[^\n]*)*\n/m;
      expect(help).toMatch(added);
      const original = help.replace(added, "");
      if (c === "resume") {
        // Commander wraps every option at a different column when the longest flag changes.
        const recovery = /^ {2}--(?:selection-evidence <file>|local-receipt <receipt>) [^\n]*(?:\n {4,}[^\n]*)*/gm;
        const normalize = (s: string) => s.trim().replace(/\s+/g, " ");
        expect(original.match(recovery)?.map(normalize)).toEqual([
          "--selection-evidence <file> provide a private versioned source for blocked Solo selection only",
          "--local-receipt <receipt> verify an independently reconciled local Solo result without replay",
        ]);
        expect(normalize(original.replace(recovery, ""))).toBe(normalize(text));
      } else {
        expect(original, c).toBe(text.trimEnd());
      }
    }
    const top = t.sync(["--help"]).out;
    expect(top).toMatch(/\n\s+review\b/);
    expect(top.replace(/\n {2}review [^\n]*\n(?: {4}[^\n]*\n)*/, "\n")).not.toMatch(/\n\s+review\b/);
  });
});
