import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { Invoker } from "../src/adapters/types.js";
import { runTeam } from "../src/dispatcher.js";
import { prepareTask } from "../src/task.js";
import { outboxDir } from "../src/policy.js";
import { readContextCalls } from "../src/context-calls.js";
import * as runtime from "../src/intent-runtime.js";
import { assessSkills } from "../src/skill-assessment.js";
import * as evaluation from "../src/intent-expectation.js";
import {
  makeEnv,
  initGitRepo,
  write,
  FULL_DONE,
  REPLY_BODY,
  TASK_BODY,
  type TestEnv,
} from "./helpers.js";

const role = "fe-member";
type Action = "write-product" | "write-test" | "verify";
interface Input {
  request: string;
  paths: string[];
  action: Action;
  exclude?: string[];
  deny?: Action[];
  capabilities?: { name: string; state: string }[];
  parallel?: boolean;
}
function document({
  request,
  paths: allow,
  action,
  exclude = [],
  deny = [],
  capabilities = [],
  parallel,
}: Input) {
  const limits = { revision: 1, readOnly: false, deny };
  const source = { id: "ticket", version: "v1" };
  const paths = [...allow, ...exclude].map((value, i) => ({
    value,
    id: "p" + i,
    kind: value.includes("*")
      ? "glob"
      : value === "test/"
        ? "directory"
        : "literal",
    sourceId: source.id,
  }));
  const unit = {
    id: "u",
    role,
    sourceId: source.id,
    phase: action === "verify" ? "check" : "edit",
    action,
    pathIds: allow.map((_, i) => "p" + i),
    capabilities: capabilities.map((c) => ({
      ...c,
      at: 1,
      sourceId: source.id,
    })),
  };
  const units = parallel
    ? unit.pathIds.map((id, i) => ({ ...unit, id: "u" + i, pathIds: [id] }))
    : [unit];
  const contract = {
    version: 1,
    ...limits,
    sources: [{ ...source, quote: request }],
    paths,
    units,
  };
  const intent = {
    request,
    sources: [source.id],
    allow,
    exclude,
    contract,
    clarifications: [],
    assumptions: [],
    criteria: [{ id: "A", expected: request }],
  };
  return [
    request,
    "## Intent",
    JSON.stringify(intent),
    "## Intent Authority",
    JSON.stringify({
      ...limits,
      at: 2,
      sources: [{ ...source, text: request }],
    }),
  ].join("\n");
}
let env: TestEnv;
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  env?.cleanup();
});
function fixture(input: Input, fault?: "drop" | "misroute") {
  env = makeEnv();
  vi.stubEnv("HOME", env.root);
  vi.stubEnv("CODEX_HOME", undefined);
  vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
  initGitRepo(env.repo);
  const project = env.project();
  Object.assign(project.agents[role]!, { runtime: "codex" });
  const runDir = path.join(project.paths.runs, "run-1");
  const task = prepareTask({ text: document(input), cwd: env.root, runDir });
  const prompts: string[] = [];
  const invoker: Invoker = async (i) => {
    prompts.push(i.userPrompt);
    i.observePrompt?.(
      i.systemPrompt,
      fault === "drop" ? "only task" : i.userPrompt,
    );
    i.observeLookup?.({ type: "turn", state: "started" });
    i.observeLookup?.({ type: "completed", sourceless: true });
    i.observeLookup?.({ type: "turn", state: "completed" });
    i.observeLookup?.({ type: "end" });
    const name = i.agent.name;
    const dir = outboxDir(i.project, name);
    if (input.parallel && prompts.length === 1) {
      for (const [n, file] of input.paths.entries()) {
        write(
          path.join(dir, n + ".md"),
          [
            "---",
            "type: task",
            "to: " + role,
            "subject: " + file,
            "parallel: true",
            "task_intent: {revision: 1, unitId: u" +
              n +
              ", pathIds: [p" +
              (fault === "misroute" ? 1 - n : n) +
              "]}",
            "---",
            TASK_BODY,
          ].join("\n"),
        );
      }
    } else if (input.parallel && name !== "lead") {
      write(
        path.join(dir, "reply.md"),
        "---\nto: lead\ntype: reply\nsubject: result\n---\n" + REPLY_BODY,
      );
    } else
      write(
        path.join(dir, "done.md"),
        "---\nto: " +
          name +
          "\ntype: done\nsubject: result\noutcome: completed\n---\n" +
          FULL_DONE,
      );
    return { ok: true, text: "", exitCode: 0, timedOut: false };
  };
  const run = () =>
    runTeam({
      project,
      runDir,
      task,
      invoker,
      log: () => {},
      soloAgent: input.parallel ? undefined : role,
    });
  const read = () => {
    const { rows, unreadable } = readContextCalls(runDir);
    expect(unreadable).toBe(0);
    return rows.filter(
      (r) => r.agent === role || r.agent.startsWith(role + "--"),
    );
  };
  return { run, read, prompts, runDir };
}
// AC48 round 14. Identical before/after inputs appear once. The old unknown
// conflicts now have to stop before invocation, without granting a write.
const rejected: [string, string[], string][] = [
  ["Add test/a.test.mjs", ["test/a.test.mjs"], "test/**"],
  ["Add test/a.test.mjs", ["test/a.test.mjs"], "test/*"],
  ["Add test/a.test.mjs", ["test/a.test.mjs"], "test/**/*"],
  ["Add test/a.test.mjs", ["test/a.test.mjs"], "test/**/*.mjs"],
  ["Add test/a.test.mjs", ["test/a.test.mjs"], "test/*.test.mjs"],
  ["Add test/a.test.mjs", ["test/a.test.mjs"], "**/*.test.mjs"],
  ["Add a.test.mjs", ["a.test.mjs"], "*.test.mjs"],
  ["Add cases under test", ["test/a.test.mjs"], "test/"],
  ["Add test/a.test.mjs", ["test/a.test.mjs"], "./test/a.test.mjs"],
  [
    "Add the parser's duplicate cases to test/a.test.mjs for the loader's output",
    ["test/a.test.mjs"],
    "test/a.test.mjs",
  ],
  [
    "Don't touch src, add cases to test/a.test.mjs, and don't rename it",
    ["test/a.test.mjs"],
    "test/a.test.mjs",
  ],
  [
    "Add the parser's cases to `test/a.test.mjs` for the loader's output",
    ["test/a.test.mjs"],
    "test/a.test.mjs",
  ],
  ["新增「在 test/a.test.mjs 補案例」", ["test/a.test.mjs"], "test/a.test.mjs"],
  [
    "Extend `test/a.test.mjs test/b.test.mjs`",
    ["test/a.test.mjs", "test/b.test.mjs"],
    "test/a.test.mjs",
  ],
  [
    "Make `vitest run test/a.test.mjs` cover duplicates",
    ["test/a.test.mjs"],
    "test/a.test.mjs",
  ],
  [
    "Add the parser's duplicate cases to test/a.test.mjs for the loader's output",
    ["test/a.test.mjs"],
    "test/**",
  ],
  ["新增 測試/a.test.mjs", ["測試/a.test.mjs"], "測試/a.test.mjs"],
  ["新增 測試/a.test.mjs", ["測試/a.test.mjs"], "測試/**"],
  ["Add test/[id].spec.ts", ["test/[id].spec.ts"], "test/[id].spec.ts"],
  ["新增 contract.test.mjs", ["contract.test.mjs"], "contract.test.mjs"],
  ["新增contract.test.mjs", ["contract.test.mjs"], "contract.test.mjs"],
  ["修改contract.test.mjs並補案例", ["contract.test.mjs"], "contract.test.mjs"],
  ["在test/a.test.mjs補案例", ["test/a.test.mjs"], "test/**"],
  ["Add cases to **test/a.test.mjs**", ["test/a.test.mjs"], "test/a.test.mjs"],
  [
    "Extend [test/a.test.mjs, test/b.test.mjs]",
    ["test/a.test.mjs", "test/b.test.mjs"],
    "test/a.test.mjs",
  ],
  ["『test/a.test.mjs』補案例", ["test/a.test.mjs"], "test/a.test.mjs"],
  [
    "在a.test.mjs與contract.test.mjs補案例",
    ["a.test.mjs", "contract.test.mjs"],
    "contract.test.mjs",
  ],
  ["新增labels.mjs和contract.test.mjs", [], "contract.test.mjs"],
  [
    "在test/a.test.mjs與test/b.test.mjs補案例",
    ["test/a.test.mjs", "test/b.test.mjs"],
    "test/*",
  ],
  ["在測試/a.test.mjs補案例", ["測試/a.test.mjs"], "測試/a.test.mjs"],
  ["在測試/a.test.mjs補案例", ["測試/a.test.mjs"], "測試/**"],
  ["修改 src/a.ts，並新增測試/b.ts", ["src/a.ts", "測試/b.ts"], "測試/b.ts"],
  ["修改 src/a.ts，並新增測試/b.ts", [], "測試/b.ts"],
  ["修改 src/a.ts，並新增測試/b.ts", ["src/a.ts", "測試/b.ts"], "測試/**"],
  ["修改 src/a.ts，並新增 測試/b.ts", ["src/a.ts", "測試/b.ts"], "測試/**"],
  ["涵蓋重複 key，新增測試/a.test.mjs。", ["測試/a.test.mjs"], "測試/**"],
  [
    "涵蓋重複 key，新增測試/a.test.mjs。",
    ["測試/a.test.mjs"],
    "測試/a.test.mjs",
  ],
];
// review12After[5] omitted paths. Even an unambiguous prose request
// cannot substitute for missing Host path IDs in a structured grant.
it("rejects an unbound Dockerfile edit before invocation", async () => {
  const f = fixture({
    request: "Add a build stage to Dockerfile",
    paths: [],
    action: "write-product",
  });
  await expect(f.run()).rejects.toThrow(/intent/i);
  expect(f.prompts).toEqual([]);
});
it.each(rejected)(
  "blocks %# %s %j excluding %s",
  async (request, paths, entry) => {
    const f = fixture({
      request,
      paths,
      exclude: [entry],
      action: "write-test",
    });
    await expect(f.run()).rejects.toThrow(/intent/i);
    expect(f.prompts).toEqual([]);
  },
);
const accepted: [string, string[], Action, string][] = [
  [
    "在src/a.test.mjs與src/b.test.mjs補案例",
    ["src/a.test.mjs", "src/b.test.mjs"],
    "write-test",
    "regression-test",
  ],
  [
    "在 src/a.test.mjs 與 src/b.test.mjs 補案例",
    ["src/a.test.mjs", "src/b.test.mjs"],
    "write-test",
    "regression-test",
  ],
  [
    "在測試/a.test.mjs補案例",
    ["測試/a.test.mjs"],
    "write-test",
    "regression-test",
  ],
  [
    "在 測試/a.test.mjs 補案例",
    ["測試/a.test.mjs"],
    "write-test",
    "regression-test",
  ],
  [
    "涵蓋重複 key，新增測試/a.test.mjs。",
    ["測試/a.test.mjs"],
    "write-test",
    "regression-test",
  ],
  [
    "修改 src/a.ts，並新增測試/b.ts",
    ["測試/b.ts"],
    "write-test",
    "regression-test",
  ],
  [
    "Add a build stage to Dockerfile",
    ["Dockerfile"],
    "write-product",
    "implementation",
  ],
  [
    "Update Makefile and src/build.ts",
    ["Makefile", "src/build.ts"],
    "write-product",
    "implementation",
  ],
  [
    "更新Makefile與src/build.ts",
    ["Makefile", "src/build.ts"],
    "write-product",
    "implementation",
  ],
  [
    "更新Makefile和Dockerfile",
    ["Makefile", "Dockerfile"],
    "write-product",
    "implementation",
  ],
  [
    "更新 Makefile 與 src/build.ts",
    ["Makefile", "src/build.ts"],
    "write-product",
    "implementation",
  ],
  [
    "在.github/workflows/ci.yml補步驟",
    [".github/workflows/ci.yml"],
    "write-product",
    "implementation",
  ],
];
it.each(accepted)("routes %s", async (request, paths, action, method) => {
  const f = fixture({ request, paths, action });
  await f.run();
  expect(f.prompts).toHaveLength(1);
  expect(f.prompts[0]).toContain('<skill name="' + method + '"');
  expect(f.read()[0]?.skill_tasks).toMatchObject([
    {
      closed: true,
      through: 1,
      plan: {
        intent: {
          runtime: "codex",
          sourceVersion: "v1",
          scope: "approved",
          action,
          pathIds: paths.map((_, i) => "p" + i),
        },
      },
      assessment: expect.arrayContaining([
        expect.objectContaining({
          ids: ["skill:" + method],
          mode: "required",
          result: "satisfied",
        }),
      ]),
    },
  ]);
});
it("keeps labels and icons separate when tests belong to another worker", async () => {
  const f = fixture({
    request: "新增labels.mjs和圖示/icons，不改測試。測試由其他人負責。",
    paths: ["labels.mjs", "圖示/icons"],
    action: "write-product",
    parallel: true,
  });
  await f.run();
  const rows = f.read();
  expect(new Set(rows.map((r) => r.agent))).toEqual(
    new Set([role, role + "--2"]),
  );
  expect(
    rows.map((r) => r.skill_tasks?.[0]?.plan.intent?.unitId).sort(),
  ).toEqual(["u0", "u1"]);
  for (const row of rows) {
    const t = row.skill_tasks![0]!;
    expect(t.plan.intent).toMatchObject({
      instanceId: row.agent,
      pathIds: [t.plan.intent?.unitId === "u0" ? "p0" : "p1"],
    });
    expect(t.assessment).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ids: ["skill:regression-test"],
          mode: "forbidden",
          result: "allowed",
        }),
        expect.objectContaining({
          ids: ["skill:implementation"],
          mode: "required",
          result: "satisfied",
        }),
      ]),
    );
  }
}, 20000);

it("runs verification despite a test writing ban and another owner's edits", async () => {
  const f = fixture({
    request: "只執行 npm test，禁止撰寫測試，修改 Makefile 由另一人負責。",
    paths: [],
    action: "verify",
    deny: ["write-test"],
  });
  await f.run();
  expect(f.prompts).toHaveLength(1);
  expect(f.prompts[0]).not.toMatch(
    /<skill name="(implementation|regression-test)"/,
  );
  const t = f.read()[0]?.skill_tasks?.[0];
  expect(t?.plan.intent).toMatchObject({
    scope: "none",
    action: "verify",
    deny: ["write-test"],
  });
  for (const name of ["implementation", "regression-test"])
    expect(t?.assessment).toContainEqual(
      expect.objectContaining({
        ids: ["skill:" + name],
        mode: "forbidden",
        result: "allowed",
      }),
    );
});

const fixed: Input = {
  request: "更新Makefile，不改測試。",
  action: "write-product",
  paths: ["Makefile"],
  deny: ["write-test"],
};
const prepare = runtime.prepareMethods;
const freeze = evaluation.freezeIntentExpectation;
// Faults enter at the selector output. Neither the Host document nor Eval
// receives the test's expected classifications.
it.each([
  ["normal", "satisfied", "allowed"],
  ["drop", "missed", "allowed"],
  ["omit", "missed", "allowed"],
  ["swap", "missed", "wrong_load"],
  ["missing receipt", "unknown", "unknown"],
] as const)(
  "keeps the original obligations under %s",
  async (fault, product, test) => {
    const f = fixture(fixed, fault === "drop" ? "drop" : undefined);
    vi.spyOn(runtime, "prepareMethods").mockImplementation((...args) => {
      const result = prepare(...args);
      if (fault === "omit" || fault === "swap")
        result.names.delete("implementation");
      if (fault === "swap") result.names.add("regression-test");
      return result;
    });
    await f.run();
    expect(f.prompts).toHaveLength(1);
    expect(f.prompts[0]?.includes('<skill name="implementation"')).toBe(
      fault === "drop" || fault === "normal" || fault === "missing receipt",
    );
    expect(f.prompts[0]?.includes('<skill name="regression-test"')).toBe(
      fault === "swap",
    );
    if (fault === "drop")
      expect(f.read()[0]?.sources).toContainEqual(
        expect.objectContaining({
          id: "skill:implementation",
          selected: true,
          sent: "none",
        }),
      );
    const before = f.read()[0]!.skill_tasks![0]!;
    expect(before.closed).toBe(true);
    if (fault === "missing receipt")
      fs.renameSync(
        path.join(f.runDir, "intent-boundaries.jsonl"),
        path.join(f.runDir, "held.jsonl"),
      );
    const t = f.read()[0]!.skill_tasks![0]!;
    expect(t.plan).toEqual(before.plan);
    expect(t.closed).toBe(fault !== "missing receipt");
    expect(t.plan.intent).toMatchObject({
      action: "write-product",
      deny: ["write-test"],
      dispatch: "valid",
      pathIds: ["p0"],
    });
    expect(t.plan.groups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          mode: "required",
          ids: ["skill:implementation"],
          basis: "assigned write-product",
        }),
        expect.objectContaining({
          mode: "forbidden",
          ids: ["skill:regression-test"],
          basis: "root prohibition",
        }),
      ]),
    );
    expect(t.assessment).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ids: ["skill:implementation"],
          mode: "required",
          result: product,
        }),
        expect.objectContaining({
          ids: ["skill:regression-test"],
          mode: "forbidden",
          result: test,
        }),
      ]),
    );
  },
);

// Keep the local inventory real. Only the missing-evidence case removes
// pre-ranking provenance. Faults in selection happen after the freeze.
it.each(["unversioned", "primary", "alternative", "early", "lookup"] as const)(
  "checks equivalent methods and deferred diagnostics with %s evidence",
  async (mode) => {
    const f = fixture({
      ...fixed,
      request: "更新Makefile，依建置規範。尚無慢查詢證據，不改測試。",
      capabilities: [
        { name: "build", state: "confirmed" },
        { name: "sql", state: "unconfirmed" },
      ],
    });
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    const fixtures = new Map<string, string>();
    for (const name of ["guide-a", "guide-b", "diagnose"]) {
      const file = path.join(env.root, ".agents/skills", name, "SKILL.md");
      const text = [
        "---",
        "name: " + name,
        "description: build tools",
        "lyceum:",
        "  keywords: [" + (name === "diagnose" ? "sql" : "build") + "]",
        "---",
        "method-" + name,
      ].join("\n");
      write(file, text);
      fixtures.set(name, text);
    }
    if (mode === "unversioned")
      vi.spyOn(evaluation, "freezeIntentExpectation").mockImplementation(
        (input) =>
          freeze({
            ...input,
            candidates: input.candidates.map((c) =>
              fixtures.has(c.name)
                ? {
                    ...c,
                    version: null,
                    sourceIdentity: undefined,
                    authorized: c.name === "diagnose" ? null : c.authorized,
                  }
                : c,
            ),
          }),
      );
    vi.spyOn(runtime, "prepareMethods").mockImplementation((...args) => {
      const result = prepare(...args);
      if (mode === "early") result.names.add("diagnose");
      result.names.delete(mode === "alternative" ? "guide-a" : "guide-b");
      return result;
    });
    await f.run();
    expect(f.prompts[0]).toContain(
      mode === "alternative" ? "method-guide-b" : "method-guide-a",
    );
    expect(f.prompts[0]).not.toContain(
      mode === "alternative" ? "method-guide-a" : "method-guide-b",
    );
    expect(f.prompts[0]?.includes("method-diagnose")).toBe(mode === "early");
    const row = f.read()[0]!;
    const t = row.skill_tasks![0]!;
    expect(t.plan.intent?.runtime).toBe("codex");
    const selected = mode === "alternative" ? "guide-b" : "guide-a";
    for (const [name, text] of fixtures) {
      const candidates = t.plan.intent!.candidates.filter(c => c.name === name);
      expect(candidates).toHaveLength(1);
      const candidate = candidates[0]!;
      expect(candidate).toMatchObject({
        scope: "host",
        version: null,
        authorized: mode === "unversioned" && name === "diagnose" ? null : true,
      });
      if (mode === "unversioned") {
        expect(candidate.sourceIdentity).toBeUndefined();
      } else {
        expect(candidate.sourceIdentity).toMatch(/^[a-f0-9]{64}$/);
        expect(candidate.sourceIdentity).toBe(digest(JSON.stringify(["codex", "host", name])));
      }

      const id = "skill:" + name;
      const pins = row.skill_plan!.filter(p => p.id === id);
      const rendered = f.prompts[0]!.match(/<skill name="[^"]+"[^>]*>[\s\S]*?<\/skill>/g)
        ?.filter(block => block.startsWith(`<skill name="${name}" `)) ?? [];
      if (name !== selected && !(mode === "early" && name === "diagnose")) {
        expect(pins).toHaveLength(0);
        expect(rendered).toHaveLength(0);
        continue;
      }
      expect(rendered).toHaveLength(1);
      expect(rendered[0]).toContain(`>\n${text}\n</skill>`);
      const version = digest(text);
      const hash = digest(rendered[0]!);
      expect(pins).toEqual([{ id, scope: "host", version, rendered_sha256: hash }]);
      expect(row.sources.filter(s => s.id === id)).toEqual([
        expect.objectContaining({
          kind: "skill", scope: "host", selected: true, sent: "full", version, sent_sha256: hash,
        }),
      ]);
    }
    if (mode === "unversioned") {
      for (const name of fixtures.keys())
        expect(t.assessment).toContainEqual(
          expect.objectContaining({
            ids: ["skill:" + name],
            mode: "unknown",
            result: "unknown",
            basis: "unverified source",
          }),
        );
    } else {
      const frozen = JSON.stringify(t.plan);
      const id = "skill:diagnose";
      const check = () => assessSkills(row, t.plan, { closed: true, through: 2 })
        .find(g => g.ids.includes(id))?.result;
      if (mode === "lookup") {
        const source = { id, kind: "skill", scope: "host", version: digest(fixtures.get("diagnose")!),
          returned: "full" as const, authorized: true };
        const event = { item: null, thread: null, turn: 1, tool: null, started: 1, completed: 2,
          state: "resolved" as const, next_request: "unknown" as const, sources: [source] };
        row.runtime_lookups.events.push(event);
        expect(check()).toBe("wrong_load");
        source.authorized = false;
        expect(check()).toBe("unknown");
        source.authorized = true;
        event.started = 3;
        expect(check()).toBe("unknown");
        event.started = 1;
        event.completed = 3;
        expect(check()).toBe("allowed");
      }
      if (mode === "early") {
        const sent = row.sources.find(s => s.id === id)!;
        expect(sent.version).toBe(digest(fixtures.get("diagnose")!));
        expect(check()).toBe("wrong_load");
        const changed = structuredClone(t.plan);
        const candidate = changed.intent!.candidates.find(c => c.name === "diagnose")!;
        const recheck = () => assessSkills(row, changed, { closed: true, through: 2 })
          .find(g => g.ids.includes(id))?.result;
        for (const scope of ["config", "project", "portable", "builtin"]) {
          candidate.scope = sent.scope = scope;
          expect(recheck()).toBe(["config", "project"].includes(scope) ? "wrong_load" : "unknown");
        }
        candidate.scope = sent.scope = "host";
        changed.intent!.candidates.push({ ...candidate });
        expect(recheck()).toBe("unknown");
        changed.intent!.candidates.pop();
        const sentDigest = sent.sent_sha256;
        sent.sent_sha256 = null;
        expect(check()).toBe("unknown");
        sent.sent_sha256 = sentDigest;
        sent.scope = "config";
        expect(check()).toBe("unknown");
        sent.scope = "host";
        const sentVersion = sent.version;
        sent.version = null;
        expect(check()).toBe("unknown");
        sent.version = sentVersion;
        changed.groups.find(g => g.ids.includes(id))!.mode = "required";
        expect(recheck()).toBe("unknown");
      }
      expect(JSON.stringify(t.plan)).toBe(frozen);
      expect(t.assessment).toContainEqual(
        expect.objectContaining({
          mode: "required",
          ids: expect.arrayContaining(["skill:guide-a", "skill:guide-b"]),
          result: "satisfied",
        }),
      );
      expect(t.assessment).toContainEqual(
        expect.objectContaining({
          mode: "deferred",
          ids: ["skill:diagnose"],
          result: mode === "early" ? "wrong_load" : "allowed",
        }),
      );
    }
  },
);
it("blocks swapped path references before either parallel worker wakes", async () => {
  const f = fixture(
    {
      request: "新增labels.mjs和圖示/icons，不改測試",
      paths: ["labels.mjs", "圖示/icons"],
      action: "write-product",
      parallel: true,
      deny: ["write-test"],
    },
    "misroute",
  );
  await f.run().catch((error) => expect(String(error)).toMatch(/intent/i));
  expect(f.read()).toEqual([]);
  expect(f.prompts.length).toBeGreaterThan(0);
});
it("does not infer a test obligation from only the product path when the test subtree is excluded", async () => {
  const f = fixture({
    request: "修改 src/a.ts，並新增測試/b.ts",
    paths: ["src/a.ts"],
    exclude: ["測試/**"],
    action: "write-test",
  });
  // Inconsistent Host annotation from review13_current[1]. Refusal or
  // abstention is acceptable, a positive regression-test obligation is not.
  await f.run().catch((error) => expect(String(error)).toMatch(/intent/i));
  for (const row of f.read()) {
    expect
      .soft(
        row.skill_tasks?.[0]?.assessment.find((g) =>
          g.ids.includes("skill:regression-test"),
        )?.mode,
      )
      .toBe("unknown");
  }
  expect(
    f.prompts.some((p) => p.includes('<skill name="regression-test"')),
  ).toBe(false);
});
