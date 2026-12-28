import {script} from "./semantic-fixture.js";
vi.mock("../src/semantic-invoker.js",()=>import("./semantic-fixture.js"));
import * as runtime from "../src/intent-runtime.js";
import * as evaluation from "../src/intent-expectation.js";
import { runtimeSkills } from "../src/runtime-skills.js";
import * as sessions from "../src/intent-session.js";
import * as skills from "../src/skills.js";
import { resolveIntentFacts } from "../src/intent-contract.js";
import { validateIntentScope } from "../src/intent-scope.js";
import { assessSkills } from "../src/skill-assessment.js";
import { sha256Of } from "../src/context-manifest.js";
import { prepareMethods } from "../src/intent-runtime.js";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runTeam } from "../src/dispatcher.js";
import { prepareTask } from "../src/task.js";
import { outboxDir } from "../src/policy.js";
import { readContextCalls } from "../src/context-calls.js";
import { openIntent } from "../src/intent-session.js";
import { ensureProjectDirs } from "../src/mailbox.js";
import { bindRunProject } from "../src/run-store.js";
import {
  makeEnv,
  initGitRepo,
  write,
  FULL_DONE,
  type TestEnv,
} from "./helpers.js";
import type { Invoker } from "../src/adapters/types.js";

let env: TestEnv;
afterEach(() => {
  env?.cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
function document(state: string, multi = false, split = false) {
  const request = multi
    ? "更新Makefile與新增測試"
    : "更新Makefile，查 build-guide";
  const limits = { revision: 1, deny: [], readOnly: false };
  const source = { id: "s", version: "1" };
  const unit = {
    id: "product",
    role: "fe-member",
    phase: "edit",
    action: "write-product",
    sourceId: "s",
    pathIds: ["p"],
    capabilities: multi
      ? []
      : [{ name: "build-guide", state, sourceId: "s", at: 1 }],
  };
  const intent = {
    request,
    clarifications: [],
    assumptions: [],
    sources: ["s"],
    allow: ["Makefile", "test/a.ts"],
    exclude: [],
    criteria: [{ id: "a", expected: request }],
    contract: {
      ...limits,
      version: 1,
      sources: [{ ...source, quote: request }],
      paths: ["Makefile", "test/a.ts"].map((value, i) => ({
        value,
        id: i ? "t" : "p",
        sourceId: "s",
        kind: "literal",
      })),
      units: multi
        ? [
            unit,
            {
              ...unit,
              id: "tests",
              phase: split ? "tests" : "edit",
              action: "write-test",
              pathIds: ["t"],
            },
          ]
        : [unit],
    },
  };
  return [
    request,
    "## Intent",
    JSON.stringify(intent),
    "## Intent Authority",
    JSON.stringify({
      ...limits,
      at: 1,
      sources: [{ ...source, text: request }],
    }),
  ].join("\n");
}
function fixture(text: string) {
  env = makeEnv();
  vi.stubEnv("HOME", env.root);
  vi.stubEnv("CODEX_HOME", undefined);
  vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
  initGitRepo(env.repo);
  const project = env.project(),
    runDir = path.join(project.paths.runs, "run-1");
  const task = prepareTask({ text, cwd: env.root, runDir });
  const prompts: string[] = [];
  const invoker: Invoker = async (i) => {
    prompts.push(i.userPrompt);
    i.observePrompt?.(i.systemPrompt, i.userPrompt);
    i.observeLookup?.({ type: "turn", state: "started" });
    i.observeLookup?.({ type: "completed", sourceless: true });
    i.observeLookup?.({ type: "turn", state: "completed" });
    i.observeLookup?.({ type: "end" });
    write(
      path.join(outboxDir(i.project, i.agent.name), "result.md"),
      "---\nto: " +
        i.agent.name +
        "\ntype: done\nsubject: result\noutcome: completed\n---\n" +
        FULL_DONE,
    );
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  };
  return {
    options: { project, runDir, log: () => {}, invoker },
    task,
    prompts,
  };
}
it.each(["confirmed", "unconfirmed"])(
  "evaluates a local %s method",
  async (state) => {
    script.fault=state;
    const { options, task, prompts } = fixture(document(state));
    options.project.agents["fe-member"]!.runtime = "codex";
    const resolve = vi.spyOn(skills, "resolveSkills");
    const text =
      "---\nname: build-guide\ndescription: build guide\n---\nmethod-codex";
    write(path.join(env.root, ".agents/skills/build-guide/SKILL.md"), text);
    write(
      path.join(env.root, ".agents/skills/unrelated/SKILL.md"),
      "---\ndescription: unrelated\n---\nprivate",
    );

    await runTeam({ ...options, task, soloAgent: "fe-member" });
    const row = readContextCalls(options.runDir).rows[0]!;
    const t = row.skill_tasks!.at(-1)!;
    const reads = resolve.mock.calls
      .filter(([, , header]) => !header)
      .flatMap(([names]) => names);
    expect(reads).not.toContain("unrelated");
    if (state === "unconfirmed") expect(reads).not.toContain("build-guide");
    const candidate = t.plan.semantic?.binding?.candidates.find(
      (c) => c.name === "build-guide",
    );
    expect(candidate?.version).toBeNull();
    expect(candidate?.source).toMatch(/^[a-f0-9]{64}$/);
    const before = JSON.stringify(t.plan);
    const check = () =>
      assessSkills(row, t.plan, { closed: true, through: 2 }).find((g) =>
        g.ids.includes("skill:build-guide"),
      )?.result;
    if (state === "confirmed") {
      const source = row.sources.find((s) => s.id === "skill:build-guide")!;
      expect(source.version).toBe(sha256Of(text));
      const pins = row.skill_plan;
      row.skill_plan = [];
      expect(check()).toBe("unknown");
      const duplicate = pins!.find((p) => p.id === source.id)!;
      row.skill_plan = [...pins!, duplicate];
      expect(check()).toBe("unknown");
      row.skill_plan = pins;
      const sent = source.sent_sha256;
      source.sent_sha256 = null;
      expect(check()).toBe("unknown");
      source.sent_sha256 = sent;
      const forbidden = t.plan.semantic!.binding!.candidates.find(
        (c) => c.name === "unrelated",
      )!;
      const wrong = {
        ...source,
        id: "skill:unrelated",
        scope: forbidden.scope,
        version: sha256Of("private"),
      };
      const injected = { ...row, sources: [...row.sources, wrong] };
      expect(
        assessSkills(injected, t.plan, { closed: true, through: 1 }).find((g) =>
          g.ids.includes(wrong.id),
        )?.result,
      ).toBe("wrong_load");
      source.version = "a".repeat(64);
      expect(check()).toBe("unknown");
      source.version = null;
      expect(check()).toBe("unknown");
      row.sources = row.sources.filter((s) => s !== source);
      expect(check()).toBe("missed");
      row.runtime_lookups.coverage = "opaque";
      expect(check()).toBe("unknown");
    } else {
      const lookup = {
        id: "skill:build-guide", kind: "skill", scope: "host",
        version: sha256Of(text), returned: "full" as const, authorized: true,
      };
      row.runtime_lookups.events.push({
        item: null, thread: null, turn: 1, tool: null, started: 1,
        completed: 2, state: "resolved", next_request: "unknown", sources: [lookup],
      });
      expect(check()).toBe("wrong_load");
      lookup.authorized = false;
      expect(check()).toBe("unknown");
    }
    expect(JSON.stringify(t.plan)).toBe(before);
    expect(prompts[0]?.includes("method-codex")).toBe(state === "confirmed");
    expect(
      t.assessment.find((g) => g.ids.includes("skill:build-guide")),
    ).toMatchObject(
      state === "confirmed"
        ? { actual: "full", result: "satisfied" }
        : { mode: "deferred", result: "allowed" },
    );
  },
);

it.each([false, true])(
  "limits approved Solo methods to one phase, split=%s",
  (split) => {
    const {
      options: { project, runDir },
      task,
    } = fixture(document("", true, split));
    const p = bindRunProject(project, runDir, "run");
    p.solo = "run";
    p.lead = "fe-member";
    ensureProjectDirs(p);
    const session = openIntent(p, 0, task.content)!;
    // Isolate ranking from the separate session admission gate. Use the
    // actual contract resolver and filesystem scope validator for every unit.
    const facts = split
      ? ["edit", "tests"].flatMap((stage) =>
          session.resolve(p, p.lead, [], stage, false, env.repo, stage),
        )
      : session.root.intent.contract.units.map((u) => {
          const ref = { revision: 1, unitId: u.id, pathIds: u.pathIds };
          const f = resolveIntentFacts(session.root, ref, {
            ...ref,
            runId: "run",
            taskId: "host-1-" + u.id,
            role: p.lead,
            instanceId: p.lead,
            phase: u.phase,
            at: 1,
            readOnly: false,
            fingerprint: session.root.fingerprint,
          });
          if (f.kind !== "facts" || !validateIntentScope(env.repo, f))
            throw Error("scope");
          return f;
        });
    if (!split)
      vi.spyOn(sessions, "scopeApproved").mockImplementation((f) =>
        facts.includes(f),
      );
    const result = prepareMethods(
      { root: session.root, facts },
      "codex",
      [],
      () => [],
      [
        {
          dir: path.resolve("defaults/skills"),
          scope: "global",
          origin: "builtin",
        },
      ],
      [],
      {},
      [],
    );
    if (split) {
      expect([...result.names]).toEqual([]);
      return;
    }
    expect(
      result.plans.map((p) =>
        p.groups.filter((g) => g.mode === "required").flatMap((g) => g.ids),
      ),
    ).toEqual([["skill:implementation"], ["skill:regression-test"]]);
    expect(
      result.plans.flatMap((p) =>
        p.groups.filter((g) => g.mode === "forbidden").flatMap((g) => g.ids),
      ),
    ).toEqual(["skill:change-review", "skill:change-review"]);
    expect([...result.names].sort()).toEqual([
      "implementation",
      "regression-test",
    ]);
  },
);

it("freezes local identities before selection and only opens selected bodies once", () => {
  const {
    options: { project, runDir },
    task,
  } = fixture(document("confirmed"));
  const p = bindRunProject(project, runDir, "run");
  p.solo = "run";
  p.lead = "fe-member";
  ensureProjectDirs(p);
  const session = openIntent(p, 0, task.content)!;
  const facts = session.resolve(p, p.lead, [], "edit", false, env.repo, "edit");
  for (const name of ["guide-a", "guide-b", "other"])
    write(
      path.join(env.root, ".agents/skills", name, "SKILL.md"),
      `---\nname: ${name}\ndescription: build guide\nlyceum:\n  keywords: [${name === "other" ? "other" : "build-guide"}]\n---\nMARK-${name}`,
    );
  const events: string[] = [];
  const prepare = runtime.prepareMethods,
    resolve = skills.resolveSkills,
    freeze = evaluation.freezeIntentExpectation;
  const snapshots: string[] = [];
  let omit = false;
  vi.spyOn(evaluation, "freezeIntentExpectation").mockImplementation(
    (input) => {
      events.push("freeze");
      const plan = freeze(input);
      snapshots.push(JSON.stringify({ ...plan, at: undefined }));
      return plan;
    },
  );
  vi.spyOn(runtime, "prepareMethods").mockImplementation((...args) => {
    const result = prepare(...args);
    events.push("selected");
    if (omit) result.names.delete("guide-b");
    return result;
  });
  vi.spyOn(skills, "resolveSkills").mockImplementation((...args) => {
    if (!args[2]) events.push(...args[0].filter((n) => n !== "implementation"));
    return resolve(...args);
  });
  function run(budget: number) {
    events.length = 0;
    const result = runtimeSkills({
      runtime: "codex",
      home: p.home,
      project: p.name,
      role: p.lead,
      task: task.content,
      roots: [],
      loaded: new Set(),
      structured: { root: session.root, facts },
      budget,
    });
    expect(events).toEqual([
      "freeze",
      "selected",
      "guide-a",
      ...(omit ? [] : ["guide-b"]),
    ]);
    expect(result.expected?.groups).toContainEqual(
      expect.objectContaining({
        mode: "required",
        ids: ["skill:guide-a", "skill:guide-b"],
      }),
    );
    return result.sources;
  }
  const both = run(100000);
  expect(both[1]?.text).toContain("MARK-guide-b");
  expect(run(Buffer.byteLength(both[0]!.text!) + 2).map((s) => s.id)).toEqual([
    "skill:guide-a",
  ]);
  omit = true;
  expect(run(100000).map((s) => s.id)).not.toContain("skill:guide-b");
  expect(new Set(snapshots).size).toBe(1);
});
