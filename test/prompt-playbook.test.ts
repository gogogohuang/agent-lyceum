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
  it("tells the team and an agent working alone to reproduce a bug before fixing it", () => {
    env = makeEnv();
    const project = env.project();
    const reproduce = "reproduce the bug first: run the check and keep its failing output before you look for the cause or edit code.";
    const stop = "If you cannot reproduce it, stop and report what you tried and what is missing; do not fix by guessing.";
    const solo = soloProject(project, "fe-member");
    const prompts = [
      buildSystemPrompt(project, project.agents.lead!),
      buildSystemPrompt(project, project.agents["fe-member"]!),
      buildSoloSystemPrompt(solo, solo.agents["fe-member"]!),
    ];
    for (const prompt of prompts) {
      expect(prompt).toContain(reproduce);
      expect(prompt).toContain(stop);
    }
    const call = { ...solo, solo: "call" as const };
    expect(buildSoloSystemPrompt(call, call.agents["fe-member"]!)).not.toContain(reproduce);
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
