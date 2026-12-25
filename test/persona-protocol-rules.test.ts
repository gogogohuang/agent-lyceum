import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { buildSoloSystemPrompt, buildSystemPrompt } from "../src/prompt.js";
import { makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

// #263: a persona may leave these out because the harness adds them to every prompt.
describe("rules a persona does not need to repeat", () => {
  it.each(["team", "solo"])("injects write scope, shared context and mail format in %s mode", (mode) => {
    env = makeEnv();
    const project = env.project();
    expect(Object.keys(project.agents).length).toBeGreaterThan(1);
    for (const agent of Object.values(project.agents)) {
      fs.writeFileSync(agent.agentMd, "# Role\n\nOnly the role.\n");
      const prompt = mode === "team" ? buildSystemPrompt(project, agent) : buildSoloSystemPrompt({ ...project, solo: "run" }, agent);
      expect(prompt).toContain("Only the role.");
      expect(prompt).toContain("Never touch another agent's memory, inbox or outbox");
      expect(prompt).toMatch(/^- .*shared team context.*`[^`]*COMMON\.md`/m);
      expect(prompt).toMatch(/^- .*(Never edit another agent's AGENT\.md|You may edit .*`AGENT\.md`)/m);
      expect(prompt).toMatch(/^subject: </m);
    }
  });
});
