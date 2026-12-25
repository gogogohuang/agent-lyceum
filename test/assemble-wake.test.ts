import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assembleWake } from "../src/assemble-wake.js";
import { MEMORY_RETRIEVAL_DEFAULTS } from "../src/memory-retrieval.js";
import { makeEnv, plainMemorySnapshot, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

function run(query: string, personas: Record<string, { yaml?: string; memory?: Record<string, string> }>) {
  env = makeEnv();
  const project = { ...env.project(), pipeline: { enabled: true, maxReviewRounds: 2 } };
  for (const [name, o] of Object.entries(personas)) {
    const dir = path.join(project.paths.agentsDir, name);
    write(path.join(dir, "AGENT.md"), `# ${name}\n`);
    if (o.yaml) write(path.join(dir, "persona.yaml"), o.yaml);
    for (const [f, t] of Object.entries(o.memory ?? {})) write(path.join(project.paths.root,"memory",name,f), `${t}\n`);
  }
  const runDir = path.join(project.paths.runs, "r1");
  const a = assembleWake({ project, agent: project.agents["fe-member"]!, runDir, round: 2, taskText: query, query, settings: MEMORY_RETRIEVAL_DEFAULTS, repoDir: env.root, deps: { snapshot: plainMemorySnapshot } });
  return { a, runDir };
}

describe("assembleWake", () => {
  it("scores each candidate's memory against the best one (with a floor) and writes the manifest under the wake's round", () => {
    const { a, runDir } = run("fix the quartz sync retry gardening", {
      alpha: { yaml: 'keywords: ["quartz"]\n', memory: { "quartz.md": "quartz sync retry backoff" } },
      beta: { yaml: 'keywords: ["gardening"]\n', memory: { "other.md": "unrelated gardening notes" } },
    });
    const mem = Object.fromEntries(a.manifest.persona_candidates.map((c) => [c.name, c.memory]));
    expect(mem.alpha!).toBeGreaterThan(mem.beta!);
    expect(mem.beta!).toBeGreaterThan(0);
    // Both hits are weak (a few keywords), so even the best does not reach a full 1.0: the floor stops a lone weak hit from counting as strong.
    expect(mem.alpha!).toBeLessThan(1);
    expect(a.stageDir).toBe(path.join(runDir, "stages", "assemble-r2"));
    expect(a.manifest.round).toBe(2);
    expect(fs.existsSync(a.stageDir)).toBe(false);
  });
  it("does not scan the memory of a persona that cannot reach the threshold even with a perfect memory hit", () => {
    const { a } = run("fix the quartz sync retry", { alpha: { memory: { "quartz.md": "quartz sync retry backoff" } } });
    expect(a.manifest.persona_candidates.find((c) => c.name === "alpha")).toMatchObject({ scope: 0, keywords: 0, memory: 0 });
  });
  it("a memory hit alone never selects a persona (it weighs 0.2, below the 0.35 threshold)", () => {
    const { a } = run("fix the quartz sync retry", { alpha: { memory: { "quartz.md": "quartz sync retry backoff" } } });
    expect(a.persona).toBeUndefined();
  });
  it("the agent running the task is not a candidate", () => {
    const { a } = run("anything", { "fe-member": { yaml: 'keywords: ["anything"]\n' } });
    expect(a.manifest.persona_candidates.map((c) => c.name)).not.toContain("fe-member");
  });
  it("the chosen persona's memory is retrieved and recorded as a manifest item", () => {
    const { a } = run("change src/a.tsx for rsuite quartz", { frontend: { yaml: 'scope: ["src/**"]\nkeywords: ["rsuite"]\n', memory: { "q.md": "rsuite quartz rule" } } });
    expect(a.persona?.name).toBe("frontend");
    expect(a.retrieved.entries.map((e) => e.rel)).toContain("q.md");
    expect(a.manifest.items.filter((i) => i.kind === "memory").map((i) => path.basename(i.source))).toContain("q.md");
  });

  it("keeps the agent's lint.md and a persona's lint.md apart in the manifest: distinct ids, each with its own text", () => {
    env = makeEnv();
    const project = { ...env.project(), pipeline: { enabled: true, maxReviewRounds: 2 } };
    const agent = project.agents["fe-member"]!;
    // The agent's own project memory root: give it one (the test agent has none configured).
    const own = path.join(project.paths.root, "memory", "fe-member");
    agent.memory.project = own;
    write(path.join(own, "quartz.md"), "quartz from the agent\n");
    const pdir = path.join(project.paths.agentsDir, "alpha");
    write(path.join(pdir, "AGENT.md"), "# alpha\n");
    write(path.join(project.paths.root,"memory","alpha","quartz.md"), "quartz from the persona\n");
    const q = "quartz";
    const a = assembleWake({ project, agent, runDir: path.join(project.paths.runs, "r1"), round: 1, taskText: q, query: q, override: "alpha", settings: MEMORY_RETRIEVAL_DEFAULTS, repoDir: env.root, deps: { snapshot: plainMemorySnapshot } });
    const mem = a.manifest.items.filter((i) => i.kind === "memory");
    expect(mem).toHaveLength(2);
    expect(new Set(mem.map((i) => i.id)).size).toBe(2);
    const texts = mem.map((i) => a.manifest.snapshots.get(i.sha256) ?? "").join("\n");
    expect(texts).toContain("quartz from the agent");
    expect(texts).toContain("quartz from the persona");
  });
});

it.each([[0, ["misc.md"]], [128, []]])("keeps a proper name's spelling next to a plan hint while both fit the keyword limit (%i extra words)", (extra, expected) => {
  env = makeEnv();
  const project = env.project();
  const agent = project.agents["fe-member"]!;
  write(path.join(agent.memory.global!, "misc.md"), "---\nname: assorted facts\n---\nFalcon pauses its queue over the weekend.\n");
  const query = ["Investigate why Falcon payout reports arrive late", ...Array.from({ length: extra }, (_, i) => "topic" + i)].join(" ");
  const plan: import("../src/plan.js").Plan = {
    v:1, run:"r1", at:"2026-12-17T00:00:00Z", source:"common-agent", playbook:"fix", declared_playbook:null, plan_id:"a".repeat(64),
    choice:{persona:null,skills:[],tier:null,memory:{hint:"quartz",scopes:["global"]}}, baseline:{persona:null,skills:[],persona_candidates:[]},
    playbook_guideline:{}, confidence:1, reasons:{}, fallback_reason:null,
  };
  const a = assembleWake({ project,agent,plan,runDir:env.root,round:1,taskText:"fix",query,settings:MEMORY_RETRIEVAL_DEFAULTS,repoDir:env.repo,deps:{snapshot:plainMemorySnapshot} });
  expect(a.retrieved.entries.map(e => path.basename(e.path))).toEqual(expected);
});

it.each([["quartz", "quartz"], ["sign-in", "authentication"]])("keeps hint-only and mail-only hits when the unread query fills the keyword limit (hint %s)", (hint, title) => {
  env = makeEnv();
  const project = env.project();
  const agent = project.agents["fe-member"]!;
  write(path.join(agent.memory.global!, "hint.md"), `---\nname: ${title}\n---\n`);
  write(path.join(agent.memory.global!, "mail.md"), "---\nname: topic0\n---\n");
  const query = Array.from({length:128}, (_,i)=>"topic"+i).join(" ");
  const plan: import("../src/plan.js").Plan = {
    v:1, run:"r1", at:"2026-12-17T00:00:00Z", source:"common-agent", playbook:"fix", declared_playbook:null, plan_id:"a".repeat(64),
    choice:{persona:null,skills:[],tier:null,memory:{hint,scopes:["global"]}}, baseline:{persona:null,skills:[],persona_candidates:[]},
    playbook_guideline:{}, confidence:1, reasons:{}, fallback_reason:null,
  };
  const a = assembleWake({ project,agent,plan,runDir:env.root,round:1,taskText:"fix",query,settings:MEMORY_RETRIEVAL_DEFAULTS,repoDir:env.repo,deps:{snapshot:plainMemorySnapshot} });
  expect(a.retrieved.entries.map(e => path.basename(e.path)).sort()).toEqual(["hint.md","mail.md"]);
});
