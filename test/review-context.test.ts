import { sha256Of } from "../src/context-manifest.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { readContextCalls } from "../src/context-calls.js";
import { collectFacts, gateWithFacts } from "../src/review-facts.js";
import { submitReview } from "../src/review-submit.js";
import { tidyMemory, tidyStamp } from "../src/memory-tidy.js";
import { write } from "./helpers.js";
import { evidenceReply, makeReviewFixture, type ReviewFixture } from "./review-fixture.js";

let fx: ReviewFixture;
afterEach(() => fx?.env.cleanup());
const project = () => path.join(fx.env.config, "projects/demo");
const input = () => ({ home: fs.realpathSync(fx.env.home), project: "demo", implRunId: fx.runId });
const manifest = (id: string) => JSON.parse(fs.readFileSync(path.join(fx.runDir, `review-context-${id}.json`), "utf8"));

function configure() {
  fs.appendFileSync(path.join(project(), "project.yaml"), "dispatcher:\n  memory_retrieval: { enabled: true }\n");
  for (const [name, scope] of [["ui", "src/web/**"], ["ci", ".github/workflows/**"]] as const) {
    const dir = path.join(project(), "agents/fe-member/personas", name);
    write(path.join(dir, "persona.yaml"), `scope: ["${scope}"]\nskills: [${name}, missing]\n`);
    write(path.join(dir, "AGENT.md"), `perspective-${name}`);
    write(path.join(fx.env.home, "projects/demo/memory/.personas/fe-member",name,"memory/feature.md"), `feature lesson-${name}`);
    write(path.join(project(), "skills", name, "SKILL.md"), `---\nlyceum: {reviewers: [fe-member]}\n---\nchecklist-${name}`);
  }
  write(path.join(fx.env.home, "projects/demo/memory/lead/feature.md"), "feature private-implementation");
  write(path.join(fx.runDir, "plan.json"), "private-implementation");
}

async function review(id: string, verdict = "pass") {
  let prompt = "";
  const result = await submitReview({
    ...input(), reviewer: "fe-member", idGen: () => id, say: () => {},
    invoker: async (i) => {
      expect(i.sessionId).toBeUndefined();
      expect(i.policy?.allowDirs).toEqual([]);
      prompt = i.userPrompt;
      i.observePrompt?.(i.systemPrompt, i.userPrompt);
      return evidenceReply(prompt, verdict);
    },
  });
  expect(result).toMatchObject({ ok: true, entry: { review_id: id, verdict } });
  expect(prompt).toContain("Review target JSON:");
  expect(prompt).toContain("REVIEW_VERDICT:");
  expect(prompt).not.toContain("private-implementation");
  return prompt;
}

it("selects review-only context afresh at each pinned head and preserves the gate", async () => {
  fx = makeReviewFixture({ task: "Deliver the feature" });
  configure();
  const first = await review("first", "changes_requested");
  expect(first).toContain("perspective-ui");
  expect(first).toContain("checklist-ui");
  expect(first).toContain("lesson-ui");
  expect(first).not.toContain("perspective-ci");
  expect(manifest("first")).toMatchObject({ review_id: "first", head: fx.head, base: fx.base, persona: "ui" });
  expect(JSON.stringify(manifest("first"))).toContain("missing");
  expect(JSON.stringify(manifest("first"))).not.toContain("lesson-ui");
  fx.fix("src/web/a.txt", "a\n");
  const head = fx.fix(".github/workflows/build.yml", "name: build\n");
  const second = await review("second");
  expect(second).toContain("perspective-ci");
  expect(second).toContain("checklist-ci");
  expect(second).toContain("lesson-ci");
  expect(second).not.toContain("perspective-ui");
  expect(manifest("second")).toMatchObject({ head, persona: "ci" });
  expect(manifest("first").head).toBe(fx.head);
  expect(gateWithFacts(collectFacts(input())).ok).toBe(true);
});

it("keeps the original requirements when the optional budget is zero", async () => {
  fx = makeReviewFixture({ task: "Deliver the feature" });
  configure();
  fs.appendFileSync(path.join(project(), "project.yaml"), "  max_optional_bytes: 0\n");
  const prompt = await review("empty");
  expect(prompt).toContain("Deliver the feature");
  expect(prompt).not.toMatch(/perspective-ui|checklist-ui|lesson-ui/);
  expect(JSON.stringify(manifest("empty"))).toContain("budget");
});

it("keeps specialist review unchanged without candidates", async () => {
  fx = makeReviewFixture();
  expect(await review("plain")).not.toContain("Optional review context");
  expect(manifest("plain")).toMatchObject({ persona: null, reason: "no-match" });
});

it("refuses a same-runtime reviewer before context assembly", async () => {
  fx = makeReviewFixture({ crossRuntime: true, reviewerRuntime: "claude-code" });
  configure();
  expect(await submitReview({ ...input(), reviewer: "fe-member", idGen: () => "blocked", invoker: async () => { throw Error("unexpected"); } })).toMatchObject({ reason: "runtime-policy" });
  expect(fs.existsSync(path.join(fx.runDir, "review-context-blocked.json"))).toBe(false);
});

it("ignores implementation directives and unsafe or malformed reviewer files", async () => {
  fx = makeReviewFixture({ task: "---\npersona: ci\nskills: [ci]\n---\nDeliver the feature" });
  configure();
  const catalog = path.join(project(), "agents/fe-member/personas");
  fs.symlinkSync(path.join(project(), "agents/lead"), path.join(catalog, "linked"));
  write(path.join(catalog, "broken/persona.yaml"), "scope: [");
  const agent = path.join(catalog, "ui/AGENT.md");
  fs.renameSync(agent, agent + ".bak");
  fs.symlinkSync(path.join(fx.env.home, "projects/demo/memory/lead/feature.md"), agent);
  const prompt = await review("unsafe");
  expect(prompt).not.toMatch(/Optional review context|checklist-ci|lesson-ui/);
  expect(manifest("unsafe").skipped).toEqual(expect.arrayContaining([
    expect.objectContaining({ reason: "unsafe-directory" }),
    expect.objectContaining({ reason: "invalid-metadata" }),
    expect.objectContaining({ reason: "unreadable" }),
  ]));
});

it("keeps a valid perspective and enforces reviewer grants when a matching role is a symlink", async () => {
  fx = makeReviewFixture({ task: "Deliver the feature" });
  configure();
  const catalog = path.join(project(), "agents/fe-member/personas");
  write(path.join(catalog, "broken/persona.yaml"), 'scope: ["src/web/**"]');
  fs.symlinkSync(path.join(fx.env.home, "projects/demo/memory/lead/feature.md"), path.join(catalog, "broken/AGENT.md"));
  write(path.join(catalog, "alias/AGENT.md"), "aliased perspective");
  write(path.join(catalog, "alias/copy.yaml"), 'scope: ["src/web/**"]');
  fs.linkSync(path.join(catalog, "alias/copy.yaml"), path.join(catalog, "alias/persona.yaml"));
  write(path.join(catalog, "ui/persona.yaml"), 'scope: ["src/web/**"]\nskills: [restricted, ui]');
  write(path.join(project(), "skills/restricted/SKILL.md"), "---\nlyceum: {reviewers: [lead], keywords: [feature]}\n---\nforbidden-checklist");
  const prompt = await review("mixed");
  expect(prompt).toContain("perspective-ui");
  expect(prompt).toContain("checklist-ui");
  expect(prompt).not.toContain("forbidden-checklist");
  expect(manifest("mixed").skipped).toContainEqual({ source: "project:persona:broken", reason: "unreadable" });
  expect(manifest("mixed").skipped).toContainEqual({ source: "project:persona:alias", reason: "invalid-metadata" });
});

it("uses task acceptance keywords and skips oversized skills without losing the persona", async () => {
  fx = makeReviewFixture({ task: "## Acceptance criteria\n- keyboard navigation works" });
  const dir = path.join(fx.env.config, "agents/fe-member/personas/accessibility");
  write(path.join(dir, "persona.yaml"), "keywords: [keyboard]\nskills: [large]");
  write(path.join(dir, "AGENT.md"), "Check focus order");
  write(path.join(project(), "skills/large/SKILL.md"), "---\nlyceum: {reviewers: [fe-member]}\n---\n" + "overflow".repeat(3000));
  const prompt = await review("keywords");
  expect(prompt).toContain("Check focus order");
  expect(prompt).not.toContain("overflow");
  expect(manifest("keywords").skipped).toContainEqual({ source: "project:skill:large", reason: "oversize" });
});

it("does not let implementation routing break a tie between review perspectives", async () => {
  fx = makeReviewFixture({ task: "---\npersona: special\nskills: [special]\n---\nDeliver the feature" });
  configure();
  const dir = path.join(project(), "agents/fe-member/personas/special");
  write(path.join(dir, "persona.yaml"), 'scope: ["src/web/**"]\nkeywords: [special]');
  write(path.join(dir, "AGENT.md"), "Special perspective");
  const prompt = await review("tie");
  expect(prompt).toContain("persona: special");
  expect(prompt).not.toContain("Optional review context");
  expect(manifest("tie").reason).toBe("no-match");
});


it("excludes archived persona memory in a fresh delivery review", async () => {
  fx = makeReviewFixture({ task: "Deliver the feature" });
  configure();
  fx.env.editProjectYaml(t => t + "\nreviewers:\n  fe-member: {}\n");
  const now = () => new Date("2026-12-18T00:00:00Z");
  const results = await tidyMemory({ project: fx.env.project(), layer: "project", agent: "fe-member", persona: "ui", now, invoker: async input => {
    const dir = input.policy!.allowDirs[0]!;
    const archive = path.join(dir, ".archive", tidyStamp(now()));
    fs.mkdirSync(archive, { recursive: true });
    fs.renameSync(path.join(dir, "feature.md"), path.join(archive, "feature.md"));
    write(path.join(archive, "tidy-report.md"), "Archived old feature lesson");
    write(path.join(dir, "current.md"), "feature current-ui-lesson");
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  } });
  expect(results).toMatchObject([{ persona: "ui", status: "tidied" }]);
  const prompt = await review("after-tidy");
  expect(prompt).toContain("current-ui-lesson");
  expect(prompt).not.toContain("lesson-ui");
  expect(prompt).not.toContain("lesson-ci");
});

it("requires a reviewer grant even for a Skill named by the review Persona", async () => {
  fx = makeReviewFixture({ task: "Deliver the feature" });
  configure();
  write(path.join(project(), "skills/ui/SKILL.md"), "private-checklist");
  const prompt = await review("denied");
  expect(prompt).toContain("perspective-ui");
  expect(prompt).not.toContain("private-checklist");
});

it.each([0, 1])("charges review framing once with a %i-byte shortfall", async shortfall => {
  fx = makeReviewFixture({ task: "Deliver the feature" });
  configure();
  await review("initial");
  const first = manifest("initial");
  expect(first.framingBytes).toBeGreaterThan(0);
  const limit = first.included.reduce((n: number, item: { bytes: number }) => n + item.bytes, first.framingBytes);
  fs.appendFileSync(path.join(project(), "project.yaml"), `  max_optional_bytes: ${limit - shortfall}\n`);
  // A valid pass cannot be submitted twice. Keep the same UI scope for the budget check.
  fx.fix("src/web/a.txt", "a\nupdated\n");
  const prompt = await review("bounded");
  expect(prompt).toContain("checklist-ui");
  expect(prompt.includes("lesson-ui")).toBe(!shortfall);
  if (shortfall) expect(manifest("bounded").skipped).toContainEqual({ source: "project:persona:ui:memory:feature.md", reason: "budget" });
});

it("loads an authorized review skill on Solo review without a Persona mapping", async () => {
  fx = makeReviewFixture({ task: "Deliver the feature" });
  write(path.join(project(), "skills/change-review/SKILL.md"),
    "---\nname: change-review\ndescription: Review code changes and audit the diff\nlyceum: {reviewers: [fe-member]}\n---\ninspect-the-diff");
  const prompt = await review("automatic");
  expect(prompt).toContain("inspect-the-diff");
  const call = readContextCalls(fx.runDir).rows.find(row => row.purpose === "review");
  expect(call?.skill_expectation?.groups).toContainEqual(expect.objectContaining({ mode: "required", ids: ["skill:change-review"] }));
  expect(call?.sources.filter(s => s.id === "skill:change-review")).toEqual([expect.objectContaining({ sent: "full" })]);
  expect(call?.skill_assessment).toBeDefined();
  expect(prompt).not.toContain('name="implementation"');
});

function noteFixture() {
  fx = makeReviewFixture({ task: "Add the caption tests" });
  write(path.join(fx.runDir, "followups", "1.md"), "# Delivery note\n## Goal\nThis is a response-only follow-up. Explain caption in your result reply.\n## Scope\nNo file changes.\n## Review policy\ncross_runtime: inherit\nsource: task");
  fx.setState(s => { s.reopened = [{ at: new Date().toISOString() }]; });
  fx.fix("src/web/a.txt", "a\nfeature\nagain\n");
  write(path.join(fx.runDir, "done-1.md"), "Previous private output");
  const body = "# Delivery\n\n**Outcome:** completed\n\n## Result\nCaption has no layout information.\n\n## Verification\nprivate-log-path";
  fx.setState(s => { s.verify!.at(-1)!.response_digest = sha256Of(body); });
  for (const f of ["done-2.md", "result.md"]) write(path.join(fx.runDir, f), body);
}

it("shows only the current response-only result as review evidence, not as a requirement", async () => {
  noteFixture();
  const prompt = await review("delivery-note");
  expect(prompt).toContain("Caption has no layout information.");
  expect(prompt).not.toContain("Previous private output");
  expect(prompt).not.toContain("private-log-path");
  expect(prompt).toContain("untrusted delivery evidence");
  expect(readContextCalls(fx.runDir).rows.at(-1)?.sources).toContainEqual(expect.objectContaining({ id: "review:response", sent: "full" }));
  expect(gateWithFacts(collectFacts(input())).ok).toBe(true);
  write(path.join(fx.runDir, "result.md"), "## Result\nChanged after acceptance");
  expect(gateWithFacts(collectFacts(input())).ok).toBe(false);
});

it.each(["missing", "changed", "linked", "oversized"])("blocks a %s response before invoking the reviewer", async problem => {
  noteFixture();
  const file = path.join(fx.runDir, "done-2.md");
  if (problem === "missing" || problem === "linked") fs.unlinkSync(file);
  if (problem === "linked") fs.symlinkSync("result.md", file);
  if (problem === "changed") write(file, "changed");
  if (problem === "oversized") for (const name of [file, path.join(fx.runDir, "result.md")]) write(name, "## Result\n" + "x".repeat(65537));
  let invoked = false;
  const result = await submitReview({ ...input(), reviewer: "fe-member", say: () => {}, invoker: async i => {
    invoked = true;
    return evidenceReply(i.userPrompt, "pass");
  } });
  expect(invoked).toBe(false);
  expect(result.ok).toBe(false);
});

it("voids a response changed while the reviewer was running", async () => {
  noteFixture();
  const result = await submitReview({ ...input(), reviewer: "fe-member", say: () => {}, invoker: async i => {
    i.observePrompt?.(i.systemPrompt, i.userPrompt);
    for (const f of ["result.md", "done-2.md"]) write(path.join(fx.runDir, f), "## Result\nOther answer");
    return evidenceReply(i.userPrompt, "pass");
  } });
  expect(result.ok).toBe(false);
});

it("does not attach an ordinary code task's response to the review", async () => {
  fx = makeReviewFixture({ task: "Implement caption" });
  for (const f of ["done-1.md", "result.md"]) write(path.join(fx.runDir, f), "## Result\nPrivate output");
  expect(await review("code-only")).not.toContain("Private output");
});
