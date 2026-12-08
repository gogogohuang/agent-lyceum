import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, loadGlobal, resolveProjectFrom } from "../src/config.js";
import { commonFile, projectAgentDir, projectCommonDir, sharedIndex, writePolicy } from "../src/policy.js";
import { buildSystemPrompt } from "../src/prompt.js";
import { bindRunProject } from "../src/run-store.js";
import { soloProject, soloReviewProject } from "../src/solo.js";
import { makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

describe("resolveProjectFrom", () => {
  it("resolves an agent from the global library alone, with no project.yaml", () => {
    env = makeEnv();
    const p = resolveProjectFrom(env.home, "(call)", loadGlobal(env.home), {
      dir: env.repo,
      team: { lead: "fe-member" },
      dispatcher: {},
      agents: { "fe-member": {} },
    });
    const a = p.agents["fe-member"]!;
    expect(a.runtime).toBe("claude-code");
    expect(a.agentMd).toBe(path.join(env.home, "agents/fe-member/AGENT.md"));
    expect(a.memory.global).toBe(path.join(env.home, "agents/fe-member/memory"));
    expect(p.dir).toBe(env.repo);
  });
});

describe("soloProject", () => {
  it("makes the chosen agent the lead that cannot mail, ask or edit, and keeps every member", () => {
    env = makeEnv();
    const p = soloProject(env.project(), "fe-member");
    expect(p.solo).toBe("run");
    expect(p.lead).toBe("fe-member");
    expect(Object.keys(p.agents)).toEqual(["lead", "fe-member", "qa-member"]);
    const a = p.agents["fe-member"]!;
    expect([a.canMessage, a.canAskUser, a.canEditAgentMd]).toEqual([[], false, false]);
  });

  it("does not change the project it was given", () => {
    env = makeEnv();
    const base = env.project();
    soloProject(base, "fe-member");
    expect(base.lead).toBe("lead");
    expect(base.agents["fe-member"]!.canMessage).toEqual(["lead"]);
  });

  it("names the project's members when the agent is not one of them, and points a global-only agent to `call`", () => {
    env = makeEnv();
    expect(() => soloProject(env.project(), "nobody")).toThrow(ConfigError);
    expect(() => soloProject(env.project(), "nobody")).toThrow(/lead, fe-member, qa-member/);
    // pretend `pm` exists in the global library only
    const p = env.project();
    expect(() => soloProject(p, "pm", { globalAgents: ["pm"] })).toThrow(/agent-lyceum call pm/);
  });

  it("a solo agent may write its project agent dir but not shared/common, and its prompt has no teammates or ask", () => {
    env = makeEnv();
    const p = bindRunProject(soloProject(env.project(), "fe-member"), path.join(env.project().paths.runs, "r1"), "run");
    const pol = writePolicy(p, p.agents["fe-member"]!);
    expect(pol.allowFiles).not.toContain(commonFile(p));
    expect(pol.allowDirs).not.toContain(projectCommonDir(p));
    expect(pol.allowDirs).toContain(projectAgentDir(p, "fe-member"));
    expect(pol.allowFiles).toEqual([sharedIndex(p)]); // the solo agent is its own lead: it writes its handoff notes
    const sys = buildSystemPrompt(p, p.agents["fe-member"]!);
    expect(sys).toMatch(/working alone/);
    expect(sys).toMatch(/type: done/);
    expect(sys).not.toMatch(/Teammates/);
    expect(sys).not.toMatch(/Asking the user/);
  });
});

describe("soloReviewProject", () => {
  it("soloReviewProject: reviewer may message only the implementer", () => {
    env = makeEnv();
    const p = soloReviewProject(env.project(), "fe-member", "qa-member");
    expect(p.lead).toBe("fe-member");
    expect(p.reviewer).toBe("qa-member");
    expect(p.agents["qa-member"]!.canMessage).toEqual(["fe-member"]);
    expect(p.agents["qa-member"]!.canAskUser).toBe(false);
    expect(p.agents["qa-member"]!.canEditAgentMd).toBe(false);
    expect(p.agents["fe-member"]!.canMessage).toEqual([]);
  });

  it("soloReviewProject: non-member reviewer has the soloProject sentence", () => {
    env = makeEnv();
    const plain = 'Agent "nobody" is not a member of project "demo" (members: lead, fe-member, qa-member).';
    const global = 'Agent "pm" is not a member of project "demo" (members: lead, fe-member, qa-member). "pm" is in the global library: use `agent-lyceum call pm` to run it outside the project.';
    const thrown = (reviewer: string, hints?: { globalAgents?: string[] }) => {
      try {
        soloReviewProject(env.project(), "fe-member", reviewer, hints);
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        return (e as Error).message;
      }
      throw new Error("did not throw");
    };
    expect(thrown("nobody")).toBe(plain);
    expect(thrown("pm", { globalAgents: ["pm"] })).toBe(global);
  });

  it("soloProject and soloReviewProject: an inherited Object property is not a member", () => {
    env = makeEnv();
    const sentence = 'Agent "toString" is not a member of project "demo" (members: lead, fe-member, qa-member).';
    const thrown = (fn: () => void) => {
      try {
        fn();
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        return (e as Error).message;
      }
      throw new Error("did not throw");
    };
    expect(thrown(() => soloProject(env.project(), "toString"))).toBe(sentence);
    expect(thrown(() => soloReviewProject(env.project(), "fe-member", "toString"))).toBe(sentence);
  });
});
