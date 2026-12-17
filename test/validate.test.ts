import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setOsSandboxForTest } from "../src/policy.js";
import { validateProject } from "../src/validate.js";
import { makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());
const errors = (env: TestEnv) => validateProject(env.project()).issues.filter((i) => i.level === "error").map((i) => i.message);

describe("validate", () => {

  it("accepts the generated template project", () => {
    env = makeEnv();
    expect(errors(env)).toEqual([]);
  });

  it("accepts a team of two (the lead and one member)", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace(/ {2}qa-member:[\s\S]*$/, ""));
    expect(Object.keys(env.project().agents)).toEqual(["lead", "fe-member"]);
    expect(errors(env)).toEqual([]);
  });

  it("requires a reviewer when the solo pipeline is enabled", () => {
    env = makeEnv();
    env.editProjectYaml((t) => `${t.trimEnd()}\nsolo:\n  pipeline:\n    enabled: true\n`);
    expect(errors(env)).toEqual([expect.stringContaining("solo.pipeline.reviewer is required")]);
    env.editProjectYaml((t) => `${t.trimEnd()}\n    reviewer: some-reviewer\n`);
    expect(errors(env)).toEqual([]);
  });

  it("does not ask for a reviewer when the pipeline is off", () => {
    env = makeEnv();
    env.editProjectYaml((t) => `${t.trimEnd()}\nsolo:\n  pipeline:\n    enabled: false\n`);
    expect(errors(env)).toEqual([]);
  });

  it("accepts a project with only its lead", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace(/ {2}fe-member:[\s\S]*$/, ""));
    expect(errors(env)).toEqual([]);
  });

  it("rejects an empty project and a lead that is not an own member", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("lead: lead", "lead: constructor").replace(/\nagents:[\s\S]*$/, "\nagents: {}\n"));
    expect(errors(env)).toEqual(expect.arrayContaining([
      "A project needs at least one agent.",
      'Lead "constructor" is not listed under agents.',
    ]));
  });

  it("rejects a team without a lead even when it has two members", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("lead: lead", "lead: ghost"));
    expect(errors(env).join("\n")).toMatch(/Lead "ghost"/);
  });

  it("requires the lead to be a listed agent", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("lead: lead", "lead: ghost"));
    expect(errors(env).join("\n")).toMatch(/Lead "ghost"/);
  });

  it("flags unknown can_message targets and missing AGENT.md", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("can_message: [lead]", "can_message: [nobody]"));
    fs.rmSync(path.join(env.home, "agents/qa-member/AGENT.md"));
    const e = errors(env).join("\n");
    expect(e).toMatch(/"nobody"/);
    expect(e).toMatch(/AGENT\.md not found/);
  });

  it("detects overlapping memory directories", () => {
    env = makeEnv();
    // lead's global memory is <home>/agents/lead/memory; put fe-member's inside it
    env.editProjectYaml((t) =>
      t.replace(
        "    # memory: { project: agents/fe-member/memory }",
        `    memory: { global: ${path.join(env.home, "agents/lead/memory/sub")} }`,
      ),
    );
    expect(errors(env).join("\n")).toMatch(/Memory dirs overlap/);
  });

  it("strict fails when protection is not OS-enforced", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("strict: false", "strict: true"));
    const res = validateProject(env.project());
    const osOk = res.enforcement.every((e) => e.memory === "os");
    expect(res.ok).toBe(osOk);
  });

  it("reports Codex repo instruction files as post-hoc", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("  fe-member:\n    can_message", "  fe-member:\n    runtime: codex\n    can_message"));
    const e = validateProject(env.project()).enforcement.find((x) => x.agent === "fe-member")!;
    expect(e.repoInstructions).toBe("post-hoc");
  });

  const feAgent = "  fe-member:\n    can_message";

  it("errors when runtime cannot be determined", () => {
    env = makeEnv();
    const file = path.join(env.home, "team.yaml");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/\n {4}runtime: claude-code\n {4}agent_md: agents\/fe-member/, "\n    agent_md: agents/fe-member"));
    env.editProjectYaml((t) => t.replace(feAgent, "  fe-member:\n    model: my-custom-model\n    can_message"));
    expect(errors(env).join("\n")).toMatch(/Agent "fe-member" has no runtime/);
  });

  it("rejects an effort level the runtime does not support", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace(feAgent, "  fe-member:\n    runtime: codex\n    effort: max\n    can_message"));
    expect(errors(env).join("\n")).toMatch(/effort "max" is not supported by codex/);

    env.editProjectYaml((t) => t.replace("effort: max", "effort: minimal").replace("runtime: codex", "runtime: claude-code"));
    expect(errors(env).join("\n")).toMatch(/effort "minimal" is not supported by claude-code/);
  });

  it("warns when runtime contradicts the model name", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace(feAgent, "  fe-member:\n    runtime: claude-code\n    model: gpt-5\n    can_message"));
    const res = validateProject(env.project());
    expect(res.ok).toBe(true);
    expect(res.issues.map((i) => i.message).join("\n")).toMatch(/model "gpt-5" looks like a codex model/);
  });
});

describe("validate fallback", () => {
  afterEach(() => setOsSandboxForTest(undefined));
  const setFallback = (env: TestEnv, line: string) =>
    env.editProjectYaml((t) => t.replace("  fe-member:\n    can_message: [lead]", `  fe-member:\n    fallback: ${line}\n    can_message: [lead]`));

  it("accepts a sound chain", () => {
    env = makeEnv();
    // the codex entry needs the OS sandbox (Linux CI has no bubblewrap): see "write-scope parity"
    setOsSandboxForTest(true);
    setFallback(env, "[{ model: haiku }, { runtime: codex, model: gpt-5, effort: high }]");
    expect(errors(env)).toEqual([]);
  });

  it("rejects an entry with neither model nor runtime", () => {
    env = makeEnv();
    setFallback(env, "[{ effort: high }]");
    expect(errors(env).join("\n")).toMatch(/agent fe-member: fallback #1 needs a model or a runtime/);
  });

  it("rejects an effort the entry's runtime does not accept", () => {
    env = makeEnv();
    setFallback(env, "[{ runtime: codex, model: gpt-5, effort: max }]");
    expect(errors(env).join("\n")).toMatch(/fallback codex\/gpt-5: effort "max" is not supported by codex/);
  });

  it("rejects an agent's own fallback identical to its primary, ignoring case and whitespace", () => {
    env = makeEnv();
    env.editProjectYaml((t) => t.replace("  fe-member:\n    can_message: [lead]", "  fe-member:\n    runtime: claude-code\n    model: sonnet\n    fallback: [{ runtime: claude-code, model: ' Sonnet ' }]\n    can_message: [lead]"));
    expect(errors(env).join("\n")).toMatch(/fallback claude-code\/.*Sonnet.* is the same as the primary/);
  });

  it("silently skips an identical entry when the chain comes from dispatcher.fallback", () => {
    env = makeEnv();
    env.editProjectYaml((t) =>
      t
        .replace(/dispatcher:[^\n]*\n/, "dispatcher:\n  fallback: [{ model: sonnet }, { model: haiku }]\n")
        .replace("  fe-member:\n    can_message: [lead]", "  fe-member:\n    runtime: claude-code\n    model: sonnet\n    can_message: [lead]"),
    );
    expect(errors(env)).toEqual([]);
  });

  describe("write-scope parity", () => {
    const chain = (env: TestEnv, primary: string, fb: string) =>
      env.editProjectYaml((t) => t.replace("  fe-member:\n    can_message: [lead]", `  fe-member:\n    runtime: ${primary}\n    model: m1\n    fallback: [{ runtime: ${fb}, model: m2 }]\n    can_message: [lead]`));

    it("accepts claude-code -> codex when the OS sandbox exists", () => {
      env = makeEnv();
      setOsSandboxForTest(true);
      chain(env, "claude-code", "codex");
      expect(errors(env)).toEqual([]);
    });

    it("refuses claude-code -> codex without the OS sandbox", () => {
      env = makeEnv();
      setOsSandboxForTest(false);
      chain(env, "claude-code", "codex");
      expect(errors(env).join("\n")).toMatch(/agent fe-member: fallback codex\/m2 cannot enforce memory \(tool-rules -> prompt-only\)/);
    });

    it("accepts codex -> claude-code in both environments", () => {
      env = makeEnv();
      chain(env, "codex", "claude-code");
      for (const os of [true, false]) {
        setOsSandboxForTest(os);
        expect(errors(env)).toEqual([]);
      }
    });

    it("does not treat allow_web or can_ask_user as a parity problem", () => {
      env = makeEnv();
      setOsSandboxForTest(true);
      chain(env, "claude-code", "codex");
      env.editProjectYaml((t) => t.replace("    fallback:", "    allow_web: fetch\n    can_ask_user: false\n    fallback:"));
      expect(errors(env)).toEqual([]);
    });
  });

  describe("ship without a verify command", () => {
    const warns = (e: TestEnv) => validateProject(e.project()).issues.filter((i) => i.level === "warn" && /ship/.test(i.message)).map((i) => i.message);
    const shipOn = (t: string) => t.replace("  fe-member:\n    can_message", "  fe-member:\n    ship: true\n    can_message");

    it("warns, naming the agent and the fix, when ship is on and nothing resolves", () => {
      env = makeEnv();
      env.editProjectYaml(shipOn);
      const w = warns(env);
      expect(w).toHaveLength(1);
      expect(w[0]).toContain('"fe-member"');
      expect(w[0]).toContain("ship.verify");
      expect(w[0]).toContain("verify:");
    });

    it("is clean with a project verify chain or ship.verify, and when ship is off", () => {
      env = makeEnv();
      expect(warns(env)).toEqual([]);
      env.editProjectYaml((t) => shipOn(t).replace(/\n$/, "\nverify:\n  commands:\n    - { name: unit, run: npm test }\n"));
      expect(warns(env)).toEqual([]);
      env.editProjectYaml((t) => t.replace("ship: true\n", "ship:\n      verify: npm test\n").replace(/\nverify:[\s\S]*$/, "\n"));
      expect(warns(env)).toEqual([]);
    });
  });
});
