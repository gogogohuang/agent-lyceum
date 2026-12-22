import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { WAKE_ECONOMY_SECTION, buildSoloSystemPrompt, buildSystemPrompt, buildUserPrompt } from "../src/prompt.js";
import { bindRunProject } from "../src/run-store.js";
import { GLOBAL_TEAM_YAML } from "../src/scaffold.js";
import { makeEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

describe("wake-up economy section", () => {
  it("reserves configured final checks for the dispatcher without exposing command bodies", () => {
    env = makeEnv();
    const base = env.project();
    expect(buildSystemPrompt(base, base.agents.lead!)).not.toContain("Reserve overlapping");
    env.editProjectYaml(y => y + "\nverify:\n  commands:\n    - { name: type-check, run: private-script }\n    - { name: test, run: npm test }\n");
    const p = env.project();
    const lead = buildSystemPrompt(p, p.agents.lead!);
    expect(lead).toContain("type-check, test. Reserve overlapping final-only checks");
    expect(lead).toContain("resubmission can run them again");
    expect(lead).not.toContain("private-script");
    expect(buildSystemPrompt(p, p.agents["fe-member"]!)).not.toContain("Reserve overlapping");
  });

  it("keeps the handoff available to the same member under a zero optional context budget", () => {
    env = makeEnv();
    const base = env.project();
    const bind = (id: string) => bindRunProject(base, path.join(base.paths.runs, id), "run");
    const p = bind("run-a");
    const member = p.agents["fe-member"]!;
    const note = "Port bind passed. Browser login untested. See setup.md";
    write(path.join(member.memory.task!, "MEMORY.md"), note);
    const nextWake = (project: typeof p, name: string) =>
      buildUserPrompt(project, project.agents[name]!, [], 0, false, undefined, { maxOptionalBytes: 0 });
    expect(nextWake(bind("run-a"), member.name)).toContain(note);
    expect(nextWake(p, p.lead)).not.toContain(note);
    expect(nextWake(bind("run-b"), member.name)).not.toContain(note);
    const lead = buildSystemPrompt(p, p.agents.lead!);
    expect(lead).toContain("Count re-reviews and repeat checks");
    expect(lead).toContain("reconcile evidence per criterion");
    const worker = buildSystemPrompt(p, member);
    expect(worker).toContain("Update its `MEMORY.md`");
    expect(worker).toContain("scrolling while open");
  });

  it("is in the lead prompt after Progress tracking, not in member or solo prompts", () => {
    env = makeEnv();
    const base = env.project();
    const p = bindRunProject(base, path.join(base.paths.runs, "run-a"), "run");
    const text = WAKE_ECONOMY_SECTION.join("\n");
    const lead = buildSystemPrompt(p, p.agents.lead);
    expect(lead).toContain(text);
    expect(lead.indexOf("## Progress tracking")).toBeLessThan(lead.indexOf("## Keeping wake-ups few"));
    const member = Object.values(p.agents).find((a) => a.name !== p.lead);
    expect(member).toBeDefined();
    expect(buildSystemPrompt(p, member as never)).not.toContain("Keeping wake-ups few");
    expect(buildSoloSystemPrompt(p, p.agents.lead)).not.toContain("Keeping wake-ups few");
  });
});

describe("scaffold team.yaml", () => {
  it("parses to the same agents as the comment-free version", () => {
    const stripped = GLOBAL_TEAM_YAML.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
    expect(parse(GLOBAL_TEAM_YAML)).toEqual(parse(stripped));
    expect(Object.keys(parse(GLOBAL_TEAM_YAML).agents)).toEqual(["lead", "fe-member", "qa-member"]);
    expect(parse(GLOBAL_TEAM_YAML).agents.lead).toEqual({ runtime: "claude-code", agent_md: "agents/lead/AGENT.md", memory: { global: "agents/lead/memory" } });
  });
});
