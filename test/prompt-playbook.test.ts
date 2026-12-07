import { afterEach, describe, expect, it } from "vitest";
import { acceptanceIssues } from "../src/format.js";
import { buildReviewPrompts, buildSoloSystemPrompt, buildSystemPrompt, buildTidyPrompts, PLAYBOOK_SECTION } from "../src/prompt.js";
import { followupAcceptance } from "../src/run-session.js";
import { LEAD_DONE_HINT } from "../src/scaffold.js";
import { soloProject } from "../src/solo.js";
import { makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv | undefined;
afterEach(() => env?.cleanup());

describe("playbook prompt", () => {
  it("names the four playbooks", () => {
    expect(PLAYBOOK_SECTION.join("\n")).toContain("investigate, fix, feature, refactor");
  });
  it("the follow-up acceptance line that deliver() uses is checkable", () => {
    const line = followupAcceptance("/tmp/run/task.md");
    expect(acceptanceIssues(`## Acceptance criteria\n${line}`)).toEqual([]);
  });

  it("tells a team lead not to edit product code, and leaves a solo agent able to", () => {
    env = makeEnv();
    const project = env.project();
    const lead = project.agents.lead!;
    const prompt = buildSystemPrompt(project, lead);
    expect(prompt).toContain("You do not edit product code.");
    expect(prompt).toContain("run --agent <name>");
    const solo = soloProject(project, "fe-member");
    expect(buildSoloSystemPrompt(solo, solo.agents["fe-member"]!)).not.toContain("You do not edit product code.");
  });

  it("asks for one ADR block per decision and names the four decision sections", () => {
    env = makeEnv();
    const project = env.project();
    const lead = project.agents.lead!;
    const team = buildSystemPrompt(project, lead);
    expect(team).toContain("### <short decision title>");
    expect(team).toContain("**Context:**");
    expect(team).toContain("**Alternatives:**");
    expect(team).toContain("**Consequences:**");
    expect(team).toContain("## Context");
    expect(team).toContain("## Alternatives");
    const solo = soloProject(project, "fe-member");
    expect(buildSoloSystemPrompt(solo, solo.agents["fe-member"]!)).toContain("### <short decision title>");
    expect(LEAD_DONE_HINT).toContain("### <short decision title>");
    expect(LEAD_DONE_HINT).toContain("**Consequences:**");
    const tidy = buildTidyPrompts(lead, {
      layer: "project",
      files: [],
      index: "",
      missing: [],
      records: { dir: "/r", archiveDir: "/r/.archive/s", entries: [], otherFiles: [] },
    }).systemPrompt;
    expect(tidy).toContain("## Alternatives");
    expect(tidy).toContain("## Consequences");
    expect(buildReviewPrompts(project, lead, "/tmp/report.md").systemPrompt).toContain("## Consequences");
  });
});
