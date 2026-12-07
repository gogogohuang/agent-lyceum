import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveProject } from "../src/config.js";
import { decisionLogId, saveRunDecisions } from "../src/decision-log.js";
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
});
