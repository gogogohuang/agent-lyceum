import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveProject } from "../src/config.js";
import { decisionLogId, listPromotable, saveRunDecisions, setDecisionLogFault } from "../src/decision-log.js";
import { decisionLogDir, recordsDir } from "../src/policy.js";
import { listDecisionLog } from "../src/records.js";
import { createConsoleDeps } from "../src/web-console.js";
import { makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const RUN = "20261108T064809631Z-24114016848c953824d6a493d0d2e792";

function seed(result: string) {
  const dir = path.join(env.home, "projects", "demo", "runs", RUN);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "result.md"), result);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ task_summary: "Let /robots.txt skip auth", started_at: "2026-11-08T06:48:11.057Z" }));
}

describe("saveRunDecisions", () => {
  it("keeps Decisions with the task as context, once, and the web page can read it", () => {
    env = makeEnv();
    seed("# P0-1 robots\n\n**Outcome:** completed\n\n## Result\nx\n\n## Decisions\n- Anchored `robots\\.txt$` instead of a bare prefix.\n\n## Not done\n- Check production after deploy.\n\n## Steps\n- [x] a\n");
    const project = resolveProject(env.home, "demo");
    const first = saveRunDecisions(project, RUN);
    expect(first.status).toBe("saved");
    expect(first.id).toBe(decisionLogId(RUN));
    const text = fs.readFileSync(first.file!, "utf8");
    expect(text).toContain("## Context\nLet /robots.txt skip auth");
    expect(text).toContain("## Decision\n- Anchored");
    expect(text).toContain("## Follow-ups\n- Check production");
    expect(text).not.toContain("## Consequences");
    expect(text).not.toContain("## Alternatives");
    expect(text).not.toContain("Steps");
    expect(first.ids).toEqual([decisionLogId(RUN)]);
    expect(first.files).toEqual([first.file]);
    expect(listDecisionLog(project)[0]).toMatchObject({ status: "active", date: "2026-11-08", title: "P0-1 robots", run: RUN });
    const again = saveRunDecisions(project, RUN);
    expect(again.status).toBe("exists");
    expect(fs.readFileSync(first.file!, "utf8")).toBe(text);
    const deps = createConsoleDeps(env.home, "/x/cli.js");
    expect(deps.listDecisions().find((g) => g.project === "demo")?.decisions.map((d) => d.id)).toEqual([first.id]);
    expect(deps.readDecision("demo", first.id!)?.markdown).toContain("## Decision");
  });
  it("saves nothing when the report has no decision, or there is no report", () => {
    env = makeEnv();
    const project = resolveProject(env.home, "demo");
    expect(saveRunDecisions(project, RUN).status).toBe("none");
    for (const body of ["## Decisions\nNone\n", "## Decisions\n- None\n", "## Decisions\n\n## Not done\nx\n", "## Result\nx\n"]) {
      seed(`# T\n\n${body}`);
      expect(saveRunDecisions(project, RUN).status).toBe("none");
    }
    expect(listDecisionLog(project)).toEqual([]);
  });

  it("writes one file per ### decision, with the given labels, and a second save does not touch them", () => {
    env = makeEnv();
    const report = [
      "# P0-1 robots",
      "",
      "**Outcome:** completed",
      "",
      "## Decisions",
      "### Use cookies",
      "**Consequences:** rotate the signing key",
      "**Alternatives:** JWT, rejected because it is large",
      "**Decision:** session cookies",
      "**Context:** the app already has a session store",
      "",
      "### Skip robots",
      "**decision:** anchor `robots\\.txt$`",
      "**alternatives:** a bare prefix matches too much",
      "",
      "## Not done",
      "- Check production after deploy.",
      "",
    ].join("\n");
    seed(report);
    const project = resolveProject(env.home, "demo");
    const base = decisionLogId(RUN);
    const saved = saveRunDecisions(project, RUN);
    expect(saved.status).toBe("saved");
    expect(saved.ids).toEqual([base, `${base}-2`]);
    expect(new Set(saved.ids).size).toBe(saved.ids!.length);
    expect(saved.ids!.every((id) => /^[a-z0-9-]+$/.test(id))).toBe(true);
    expect(saved.files).toHaveLength(2);
    const first = fs.readFileSync(saved.files![0]!, "utf8");
    const second = fs.readFileSync(saved.files![1]!, "utf8");
    expect(first).toContain('title: "Use cookies"');
    expect(first.indexOf("## Context")).toBeLessThan(first.indexOf("## Decision"));
    expect(first.indexOf("## Decision")).toBeLessThan(first.indexOf("## Alternatives"));
    expect(first.indexOf("## Alternatives")).toBeLessThan(first.indexOf("## Consequences"));
    expect(first).toContain("## Context\nthe app already has a session store");
    expect(first).toContain("## Decision\nsession cookies");
    expect(first).toContain("## Alternatives\nJWT, rejected because it is large");
    expect(first).toContain("## Consequences\nrotate the signing key");
    expect(first).toContain("## Follow-ups\n- Check production after deploy.");
    expect(second).toContain('title: "Skip robots"');
    expect(second).toContain("## Context\nLet /robots.txt skip auth");
    expect(second).toContain("## Decision\nanchor `robots\\.txt$`");
    expect(second).toContain("## Alternatives\na bare prefix matches too much");
    expect(second).not.toContain("## Consequences");
    expect(second).not.toContain("## Follow-ups");
    expect(second).not.toContain("session cookies");
    const listed = listDecisionLog(project).map((d) => d.id).sort();
    expect(listed).toEqual([base, `${base}-2`].sort());
    expect(listDecisionLog(project).find((d) => d.id === base)?.title).toBe("Use cookies");
    expect(listDecisionLog(project).find((d) => d.id === `${base}-2`)?.title).toBe("Skip robots");
    const deps = createConsoleDeps(env.home, "/x/cli.js");
    const ids = deps.listDecisions().find((g) => g.project === "demo")?.decisions.map((d) => d.id).sort();
    expect(ids).toEqual([base, `${base}-2`].sort());
    expect(deps.readDecision("demo", base)?.markdown).toContain("## Decision");
    expect(deps.readDecision("demo", `${base}-2`)?.markdown).toContain("anchor `robots\\.txt$`");
    const before = saved.files!.map((f) => fs.readFileSync(f, "utf8"));
    expect(saveRunDecisions(project, RUN).status).toBe("exists");
    expect(saved.files!.map((f) => fs.readFileSync(f, "utf8"))).toEqual(before);

    const extra = report.replace("## Not done", "### Log the choice\n**Decision:** write both files\n\n## Not done");
    seed(extra);
    const third = saveRunDecisions(project, RUN);
    expect(third.status).toBe("saved");
    expect(third.ids).toEqual([base, `${base}-2`, `${base}-3`]);
    expect(third.files).toHaveLength(1);
    expect(third.files![0]).toMatch(/-3\.md$/);
    expect(saved.files!.map((f) => fs.readFileSync(f, "utf8"))).toEqual(before);
    expect(fs.readFileSync(third.files![0]!, "utf8")).toContain('title: "Log the choice"');
    expect(fs.readFileSync(third.files![0]!, "utf8")).not.toContain("## Follow-ups");
  });

  it("omits a missing label and still fills Context from the task summary", () => {
    env = makeEnv();
    seed("# T\n\n**Outcome:** completed\n\n## Decisions\n### Anchor robots\n**decision:** use an anchored pattern\n**CONSEQUENCES:** a deploy check remains\n\n## Not done\nNone\n");
    const project = resolveProject(env.home, "demo");
    const saved = saveRunDecisions(project, RUN);
    expect(saved.ids).toEqual([decisionLogId(RUN)]);
    const text = fs.readFileSync(saved.file!, "utf8");
    expect(text).toContain('title: "Anchor robots"');
    expect(text).toContain("## Context\nLet /robots.txt skip auth");
    expect(text).toContain("## Decision\nuse an anchored pattern");
    expect(text).toContain("## Consequences\na deploy check remains");
    expect(text).not.toContain("## Alternatives");
    expect(text).not.toContain("## Follow-ups");
    expect(text.indexOf("## Context")).toBeLessThan(text.indexOf("## Decision"));
    expect(text.indexOf("## Decision")).toBeLessThan(text.indexOf("## Consequences"));
  });

  it("keeps unlabelled block text, and prose before the first label, in Decision", () => {
    env = makeEnv();
    seed("# T\n\n**Outcome:** completed\n\n## Decisions\n### Retry\nRetain the SQLite journal.\n");
    const project = resolveProject(env.home, "demo");
    const bare = fs.readFileSync(saveRunDecisions(project, RUN).file!, "utf8");
    expect(bare).toContain("## Decision\nRetain the SQLite journal.");
    fs.rmSync(decisionLogDir(project), { recursive: true, force: true });
    seed(
      [
        "# T",
        "",
        "**Outcome:** completed",
        "",
        "## Decisions",
        "### Retry",
        "Keep the journal on disk.",
        "**Decision:** fsync on commit",
        "**Alternatives:** delete the journal",
        "",
      ].join("\n"),
    );
    const labelled = fs.readFileSync(saveRunDecisions(project, RUN).file!, "utf8");
    const decision = labelled.split("## Decision\n")[1] ?? "";
    expect(decision.startsWith("Keep the journal on disk.")).toBe(true);
    expect(decision.indexOf("Keep the journal on disk.")).toBeLessThan(decision.indexOf("fsync on commit"));
    expect(labelled).toContain("## Alternatives\ndelete the journal");
  });

  it("keeps a fenced ### line inside one legacy decision file", () => {
    env = makeEnv();
    const body = ["See this sample.", "", "```", "### Example", "not a heading", "```", "", "~~~", "### Other", "also fenced", "~~~", "", "The choice stays one note."].join("\n");
    seed(`# T\n\n**Outcome:** completed\n\n## Decisions\n${body}\n`);
    const project = resolveProject(env.home, "demo");
    const saved = saveRunDecisions(project, RUN);
    expect(saved.ids).toEqual([decisionLogId(RUN)]);
    const text = fs.readFileSync(saved.file!, "utf8");
    expect(text).toContain("### Example");
    expect(text).toContain("### Other");
    expect(text).toContain("The choice stays one note.");
    expect(text).toContain("See this sample.");
    expect(fs.readdirSync(decisionLogDir(project)).filter((name) => name.endsWith(".md"))).toEqual([`${decisionLogId(RUN)}.md`]);
  });

  it("keeps a block heading longer than 200 characters on one line", () => {
    env = makeEnv();
    const title = `Choose ${"x".repeat(240)}`;
    seed(`# T\n\n**Outcome:** completed\n\n## Decisions\n### ${title}\n**Decision:** keep the long name\n`);
    const project = resolveProject(env.home, "demo");
    const text = fs.readFileSync(saveRunDecisions(project, RUN).file!, "utf8");
    expect(text).toContain(`title: ${JSON.stringify(title)}`);
  });
});

describe("decision id ownership", () => {
  function seedAt(runId: string, result: string) {
    const dir = path.join(env.home, "projects", "demo", "runs", runId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "result.md"), result);
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ task_summary: "Let /robots.txt skip auth", started_at: "2026-11-08T06:48:11.057Z", outcome: "completed" }));
  }

  it("uses a hash suffix when another run already owns the shared prefix id", () => {
    env = makeEnv();
    const runA = "20261108T064809631Z-aaaaaaaa1111";
    const runB = "20261108T064809631Z-aaaaaaaa2222";
    const report = "# T\n\n**Outcome:** completed\n\n## Decisions\n- keep the journal\n";
    seedAt(runA, report);
    seedAt(runB, report);
    const project = resolveProject(env.home, "demo");
    const savedA = saveRunDecisions(project, runA);
    expect(savedA.ids).toEqual(["run-20261108t064809631z-aaaaaaaa"]);
    const savedB = saveRunDecisions(project, runB);
    expect(savedB.status).toBe("saved");
    expect(savedB.ids).toEqual(["run-20261108t064809631z-aaaaaaaa-000c2a"]);
    expect(fs.readFileSync(savedA.file!, "utf8")).toContain('run: "20261108T064809631Z-aaaaaaaa1111"');
    expect(fs.readFileSync(savedB.files![0]!, "utf8")).toContain('run: "20261108T064809631Z-aaaaaaaa2222"');
    const again = saveRunDecisions(project, runB);
    expect(again.status).toBe("exists");
    expect(again.ids).toEqual(savedB.ids);
    expect(fs.readFileSync(savedA.file!, "utf8")).toContain('run: "20261108T064809631Z-aaaaaaaa1111"');
  });

  it("does not treat a legacy run's file as this run's later block", () => {
    env = makeEnv();
    const legacy = "20261108T064809631Z-aaaa-2";
    const structured = "20261108T064809631Z-aaaa";
    seedAt(legacy, "# T\n\n**Outcome:** completed\n\n## Decisions\n- legacy note\n");
    seedAt(
      structured,
      ["# T", "", "**Outcome:** completed", "", "## Decisions", "### First", "**Decision:** one", "", "### Second", "**Decision:** two", ""].join("\n"),
    );
    const project = resolveProject(env.home, "demo");
    const kept = saveRunDecisions(project, legacy);
    expect(kept.ids).toEqual(["run-20261108t064809631z-aaaa-2"]);
    const saved = saveRunDecisions(project, structured);
    expect(saved.status).toBe("saved");
    expect(saved.ids).toEqual(["run-20261108t064809631z-aaaa", "run-20261108t064809631z-aaaa-6b1455-2"]);
    expect(fs.readFileSync(kept.file!, "utf8")).toContain("- legacy note");
    expect(fs.readFileSync(kept.file!, "utf8")).toContain(`run: ${JSON.stringify(legacy)}`);
    expect(fs.readFileSync(path.join(decisionLogDir(project), "run-20261108t064809631z-aaaa-6b1455-2.md"), "utf8")).toContain("## Decision\ntwo");
  });

  it("uses 12 hex characters, then a counter, and does not throw when shorter ids are taken", () => {
    env = makeEnv();
    const runB = "20261108T064809631Z-aaaaaaaa2222";
    seedAt(runB, "# T\n\n**Outcome:** completed\n\n## Decisions\n- keep\n");
    const project = resolveProject(env.home, "demo");
    const dir = decisionLogDir(project);
    fs.mkdirSync(dir, { recursive: true });
    const base = "run-20261108t064809631z-aaaaaaaa";
    const digest = crypto.createHash("sha256").update(runB).digest("hex");
    const foreign = (run: string) => `---\nstatus: active\ndate: 2026-11-08\ntitle: "x"\nrun: ${JSON.stringify(run)}\n---\n## Decision\nkept\n`;
    fs.writeFileSync(path.join(dir, `${base}.md`), foreign("other-a"));
    fs.writeFileSync(path.join(dir, `${base}-${digest.slice(0, 6)}.md`), foreign("other-b"));
    fs.writeFileSync(path.join(dir, `${base}-${digest.slice(0, 12)}.md`), foreign("other-c"));
    const saved = saveRunDecisions(project, runB);
    expect(saved.status).toBe("saved");
    expect(saved.ids).toEqual([`${base}-${digest.slice(0, 12)}-2`]);
    expect(listPromotable(project).map((e) => e.id)).toEqual(saved.ids);
    expect(fs.readFileSync(path.join(dir, `${base}.md`), "utf8")).toContain("other-a");
    expect(fs.readFileSync(path.join(dir, `${base}-${digest.slice(0, 6)}.md`), "utf8")).toContain("other-b");
    expect(fs.readFileSync(path.join(dir, `${base}-${digest.slice(0, 12)}.md`), "utf8")).toContain("other-c");
  });

  it("rejects a directory or a half-written file instead of reporting it saved", () => {
    env = makeEnv();
    seed("# T\n\n**Outcome:** completed\n\n## Decisions\n- keep the journal\n");
    const project = resolveProject(env.home, "demo");
    const dir = decisionLogDir(project);
    const target = path.join(dir, `${decisionLogId(RUN)}.md`);
    fs.mkdirSync(target, { recursive: true });
    expect(() => saveRunDecisions(project, RUN)).toThrow(target);
    expect(fs.existsSync(path.join(env.home, "projects", "demo", "runs", RUN, "result.md"))).toBe(true);
    fs.rmSync(target, { recursive: true });
    fs.writeFileSync(target, "---\nstatus: active\n");
    expect(() => saveRunDecisions(project, RUN)).toThrow(target);
    expect(fs.readFileSync(target, "utf8")).toBe("---\nstatus: active\n");
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(fs.existsSync(path.join(env.home, "projects", "demo", "runs", RUN, "result.md"))).toBe(true);
  });

  it("removes the temp file when a later publish fails, and a retry writes only the missing entry", () => {
    env = makeEnv();
    seed(["# T", "", "**Outcome:** completed", "", "## Decisions", "### First", "**Decision:** one", "", "### Second", "**Decision:** two", ""].join("\n"));
    const project = resolveProject(env.home, "demo");
    const dir = decisionLogDir(project);
    let n = 0;
    setDecisionLogFault(() => {
      n += 1;
      if (n === 2) throw new Error("disk full");
    });
    try {
      expect(() => saveRunDecisions(project, RUN)).toThrow(/disk full/);
    } finally {
      setDecisionLogFault(undefined);
    }
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(fs.existsSync(path.join(dir, `${decisionLogId(RUN)}.md`))).toBe(true);
    expect(fs.existsSync(path.join(dir, `${decisionLogId(RUN)}-2.md`))).toBe(false);
    const again = saveRunDecisions(project, RUN);
    expect(again.status).toBe("saved");
    expect(again.ids).toEqual([decisionLogId(RUN), `${decisionLogId(RUN)}-2`]);
    expect(again.files).toEqual([path.join(dir, `${decisionLogId(RUN)}-2.md`)]);
  });
});

describe("complete entries, fences, one id and symlink ancestors", () => {
  function seedAt(runId: string, result: string) {
    const dir = path.join(env.home, "projects", "demo", "runs", runId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "result.md"), result);
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ task_summary: "Let /robots.txt skip auth", started_at: "2026-11-08T06:48:11.057Z", outcome: "completed" }));
  }

  it("does not treat a truncated file as saved, and a legacy Decision section still counts", () => {
    env = makeEnv();
    seed("# T\n\n**Outcome:** completed\n\n## Decisions\n- keep the journal\n");
    const project = resolveProject(env.home, "demo");
    const dir = decisionLogDir(project);
    const target = path.join(dir, `${decisionLogId(RUN)}.md`);
    const legacy = [
      "---",
      "status: active",
      "date: 2026-11-08",
      'title: "P0-1 robots"',
      `run: ${JSON.stringify(RUN)}`,
      "outcome: completed",
      "---",
      "## Context",
      "Let /robots.txt skip auth",
      "",
      "## Decision",
      "- Anchored",
      "",
      "## Consequences",
      "- Check production",
      "",
    ].join("\n");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(target, legacy);
    const again = saveRunDecisions(project, RUN);
    expect(again.status).toBe("exists");
    expect(fs.readFileSync(target, "utf8")).toBe(legacy);
    const truncated = `${legacy.split("## Decision")[0]}## Context\nonly this\n`;
    fs.writeFileSync(target, truncated);
    expect(() => saveRunDecisions(project, RUN)).toThrow(target);
    expect(() => saveRunDecisions(project, RUN)).toThrow(target);
    expect(fs.readFileSync(target, "utf8")).toBe(truncated);
    expect(fs.existsSync(path.join(env.home, "projects", "demo", "runs", RUN, "result.md"))).toBe(true);
  });

  it("keeps a fenced example inside the first decision and a real second heading", () => {
    env = makeEnv();
    const report = [
      "# T",
      "",
      "**Outcome:** completed",
      "",
      "## Decisions",
      "Preamble stays.",
      "",
      "### First",
      "**Decision:** one",
      "",
      "```",
      "## Example",
      "### Inside",
      "**Alternatives:** fenced",
      "```",
      "",
      "### Second",
      "**Decision:** two",
      "",
    ].join("\n");
    seed(report);
    const project = resolveProject(env.home, "demo");
    const base = decisionLogId(RUN);
    const saved = saveRunDecisions(project, RUN);
    expect(saved.ids).toEqual([base, `${base}-2`]);
    const first = fs.readFileSync(saved.files![0]!, "utf8");
    const second = fs.readFileSync(saved.files![1]!, "utf8");
    expect(first).toContain("## Decision\nPreamble stays.");
    expect(first).toContain("one");
    expect(first).toContain("## Example");
    expect(first).toContain("**Alternatives:** fenced");
    expect(first).not.toContain("## Alternatives");
    expect(second).toContain('title: "Second"');
    expect(second).toContain("## Decision\ntwo");
    expect(second).not.toContain("## Example");
  });

  it("picks the same id from either store, reuses a saved title, and the web reads that file", () => {
    env = makeEnv();
    const runB = "20261108T064809631Z-aaaaaaaa2222";
    seedAt(runB, "# T\n\n**Outcome:** completed\n\n## Decisions\n### Keep ours\n**Decision:** our decision text\n");
    const project = resolveProject(env.home, "demo");
    const base = "run-20261108t064809631z-aaaaaaaa";
    const hash6 = crypto.createHash("sha256").update(runB).digest("hex").slice(0, 6);
    const records = path.join(recordsDir(project), "decisions");
    fs.mkdirSync(records, { recursive: true });
    const foreign = `---\nstatus: active\ndate: 2026-11-08\ntitle: "other"\nrun: "someone-else"\n---\n## Decision\nforeign body\n`;
    fs.writeFileSync(path.join(records, `${base}.md`), foreign);
    const saved = saveRunDecisions(project, runB);
    expect(saved.ids).toEqual([`${base}-${hash6}`]);
    expect(listPromotable(project).map((e) => e.id)).toEqual([`${base}-${hash6}`]);
    const deps = createConsoleDeps(env.home, "/x/cli.js");
    expect(deps.readDecision("demo", `${base}-${hash6}`)?.id).toBe(`${base}-${hash6}`);
    expect(deps.readDecision("demo", `${base}-${hash6}`)?.markdown).toContain("our decision text");
    expect(deps.readDecision("demo", `${base}-${hash6}`)?.markdown).not.toContain("foreign body");
    expect(deps.readDecision("demo", base)?.markdown).toContain("foreign body");
    expect(deps.readDecision("demo", base)?.markdown).not.toContain("our decision text");

    fs.rmSync(path.join(records, `${base}.md`));
    fs.rmSync(decisionLogDir(project), { recursive: true, force: true });
    const reused = [
      "---",
      "status: active",
      "date: 2026-11-08",
      'title: "Keep ours"',
      `run: ${JSON.stringify(runB)}`,
      "outcome: completed",
      "---",
      "## Decision",
      "saved earlier",
      "",
    ].join("\n");
    const hashFile = path.join(decisionLogDir(project), `${base}-${hash6}.md`);
    fs.mkdirSync(path.dirname(hashFile), { recursive: true });
    fs.writeFileSync(hashFile, reused);
    expect(saveRunDecisions(project, runB).ids).toEqual([`${base}-${hash6}`]);
    expect(fs.existsSync(path.join(decisionLogDir(project), `${base}.md`))).toBe(false);
    expect(listPromotable(project).map((e) => e.id)).toEqual([`${base}-${hash6}`]);
    expect(fs.readFileSync(hashFile, "utf8")).toBe(reused);
  });

  it("refuses a symlinked decision-log and writes nothing outside the project home", () => {
    env = makeEnv();
    seed("# T\n\n**Outcome:** completed\n\n## Decisions\n- keep the journal\n");
    const project = resolveProject(env.home, "demo");
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "decision-log-outside-"));
    const dir = decisionLogDir(project);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.symlinkSync(outside, dir);
    try {
      expect(() => saveRunDecisions(project, RUN)).toThrow(dir);
      expect(fs.readdirSync(outside).filter((name) => name.endsWith(".md") || name.endsWith(".tmp"))).toEqual([]);
      expect(fs.lstatSync(dir).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(path.join(env.home, "projects", "demo", "runs", RUN, "result.md"))).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("decision log docs", () => {
  it("says sections are optional, free text stays one file, collisions use a hash, and a failed save deletes nothing", () => {
    const root = path.resolve(import.meta.dirname, "..");
    for (const file of ["docs/commands.md", "docs/web-console.md"]) {
      const text = fs.readFileSync(path.join(root, file), "utf8");
      expect(text, file).toContain("only when the block has");
      expect(text, file).toMatch(/[Ff]ree text/);
      expect(text, file).toContain("6 hex characters");
      expect(text, file).toContain("12 hex characters");
      expect(text, file).toContain("non-empty `## Decision`");
      expect(text, file).toMatch(/symlink/i);
      expect(text, file).toMatch(/nothing is deleted|deletes nothing/);
    }
    for (const file of ["docs/commands.zh-TW.md", "docs/web-console.zh-TW.md"]) {
      const text = fs.readFileSync(path.join(root, file), "utf8");
      expect(text, file).toContain("只有區塊有這段文字時");
      expect(text, file).toContain("自由文字");
      expect(text, file).toContain("6 個十六進位");
      expect(text, file).toContain("12 個十六進位");
      expect(text, file).toContain("非空的 `## Decision`");
      expect(text, file).toMatch(/symlink/i);
      expect(text, file).toMatch(/不會刪除/);
    }
    expect(fs.readFileSync(path.join(root, "docs/commands.md"), "utf8")).toContain("pending manifest");
    expect(fs.readFileSync(path.join(root, "docs/commands.zh-TW.md"), "utf8")).toContain("pending");
  });
});
