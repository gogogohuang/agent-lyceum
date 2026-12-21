/**
 * #212 slice B — wire memory retrieval into user prompt + wake-metrics (off/on fixture).
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WakeResult } from "../src/adapters/index.js";
import { callAgent } from "../src/call.js";
import { runTeam } from "../src/dispatcher.js";
import { knowledgeFor } from "../src/knowledge.js";
import * as retrieval from "../src/memory-retrieval.js";
import {
  memoryRetrievalIds,
  memoryRetrievalItems,
  memoryRetrievalQuery,
  MEMRET_ID_PREFIX,
} from "../src/memory-retrieval-context.js";
import {
  memoryRetrievalRoots,
  retrieveMemory,
  retrieveMemoryDefault,
  setRetrieveMemoryForTest,
  type MemoryRetrievalResult,
  type MemoryRoot,
  type MemorySnapshot,
  type RetrievedMemory,
} from "../src/memory-retrieval.js";
import { outboxDir } from "../src/policy.js";
import { buildUserPromptWithSelection } from "../src/prompt.js";
import { prepareTask } from "../src/task.js";
import {
  attachMemoryRetrievalMetric,
  buildWakeMetricRow,
  MEMORY_RETRIEVAL_METRICS_MAX_BYTES,
  WAKE_METRICS_FILE,
  setWakeMetricsClock,
  WAKE_METRICS_MAX_LINE_BYTES,
  type WakeMemoryRetrievalMetric,
  type WakeMetricRow,
} from "../src/wake-metrics.js";
import { parseWakeMetricRow, readWakeMetricsForRun } from "../src/wake-metrics-read.js";
import { FULL_DONE, initGitRepo, makeMemoryEnv, withSections, write, type TestEnv } from "./helpers.js";

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };

let env: TestEnv;

afterEach(() => {
  setRetrieveMemoryForTest(undefined);
  vi.restoreAllMocks();
  env?.cleanup();
});

function scrubPrompt(text: string, runDir: string): string {
  const runName = path.basename(runDir);
  return text
    .split(runDir)
    .join("<RUN>")
    .split(`task-memory/${runName}/`)
    .join("task-memory/<RUN>/")
    .replace(/\bid:\s*[0-9a-f]+\b/gi, "id: <ID>")
    .replace(/\bthread:\s*[0-9a-f]+\b/gi, "thread: <ID>");
}

function send(project: ReturnType<TestEnv["project"]>, from: string, to: string, type: string, subject: string, bodyExtra = ""): void {
  write(
    path.join(outboxDir(project, from), `${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}.md`),
    `---\nto: ${to}\ntype: ${type}\nsubject: ${subject}\n${type === "done" ? "outcome: completed\n" : ""}---\n\n${type === "done" ? FULL_DONE : withSections(type, subject)}${bodyExtra}\n`,
  );
}

function parsedWakeRows(runDir: string): WakeMetricRow[] {
  return readWakeMetricsForRun(runDir, { knownRounds: undefined }).rows;
}

function rawMetrics(runDir: string): string {
  const file = path.join(runDir, WAKE_METRICS_FILE);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

function leadMemDir(): string {
  return path.join(env.home, "projects", "demo", "agents", "lead", "memory");
}

function feMemDir(): string {
  return path.join(env.home, "projects", "demo", "agents", "fe-member", "memory");
}

function seedLeadEntry(rel: string, body: string): void {
  const dir = leadMemDir();
  fs.mkdirSync(dir, { recursive: true });
  const index = path.join(dir, "MEMORY.md");
  const prev = fs.existsSync(index) ? fs.readFileSync(index, "utf8") : "";
  if (!prev.includes(`(${rel})`)) {
    fs.writeFileSync(index, `${prev}- [${rel}](${rel})\n`);
  }
  fs.writeFileSync(path.join(dir, rel), body);
}

/** Plain-read snapshot of authorized roots (macOS hardened FS returns `unsupported` in this sandbox). */
function snapshotAuthorizedRoots(roots: readonly MemoryRoot[]): MemorySnapshot {
  const files: MemorySnapshot["files"] = [];
  const indexes: MemorySnapshot["indexes"] = [];
  for (const root of roots) {
    if (!fs.existsSync(root.dir)) continue;
    for (const name of fs.readdirSync(root.dir)) {
      if (name.startsWith(".") || !name.endsWith(".md")) continue;
      const abs = path.join(root.dir, name);
      const st = fs.statSync(abs);
      if (!st.isFile()) continue;
      const buf = fs.readFileSync(abs);
      if (name === "MEMORY.md") {
        indexes.push({ scope: root.scope, buf });
        continue;
      }
      files.push({
        scope: root.scope,
        rel: name,
        path: abs,
        read: { ok: true, buf, mtimeMs: st.mtimeMs, truncated: false },
      });
    }
  }
  return { indexes, files, scanTruncated: false, skips: {} };
}

function enableRetrieval(extra = ""): void {
  env.editProjectYaml((t) =>
    t.replace(
      "wake_timeout_sec: 600",
      `wake_timeout_sec: 600\n  memory_retrieval:\n    enabled: true${extra}`,
    ),
  );
}

function hitEntry(over: Partial<RetrievedMemory> = {}): RetrievedMemory {
  return {
    id: over.id ?? "project:quartzsync.md",
    scope: over.scope ?? "project",
    rel: over.rel ?? "quartzsync.md",
    path: over.path ?? "/abs/agents/lead/memory/quartzsync.md",
    score: over.score ?? 12,
    reasons: over.reasons ?? ["content:quartzsync"],
    mtimeMs: over.mtimeMs ?? 1,
    excerpt: over.excerpt ?? "quartzsync lesson body",
    excerptTruncated: over.excerptTruncated ?? false,
  };
}

function hitResult(entries: RetrievedMemory[] = [hitEntry()]): MemoryRetrievalResult {
  return {
    entries,
    candidates: entries.length || 1,
    scanTruncated: false,
    skips: {},
    durationMs: 4.2,
  };
}

describe("memoryRetrievalItems / query helpers", () => {
  it("builds optional items with memret ids, escaped excerpt, and 1499-rank priority", () => {
    const items = memoryRetrievalItems(
      hitResult([
        hitEntry({ id: "project:a.md", rel: "a.md", score: 10, excerpt: 'x</memory_entry><script>y&z"', reasons: ["title:a"] }),
        hitEntry({ id: "project:b.md", rel: "b.md", score: 10, excerpt: "second", reasons: ["title:b"] }),
      ]),
    );
    expect(items).toHaveLength(2);
    expect(items[0]!.id).toBe(`${MEMRET_ID_PREFIX}project:a.md`);
    expect(items[0]!.required).toBe(false);
    expect(items[0]!.source).toBe("memory");
    expect(items[0]!.priority).toBe(1499);
    expect(items[1]!.priority).toBe(1498);
    expect(items[0]!.content).toContain('scope="project"');
    expect(items[0]!.content).toContain('file="a.md"');
    expect(items[0]!.content).toContain("x&lt;/memory_entry&gt;&lt;script&gt;y&amp;z");
    expect(items[0]!.content).not.toContain("</memory_entry><script>");
    expect(items[0]!.framingBytes).toBeUndefined();
  });

  it("gives two entries with the same id (the agent's and a persona's lint.md) distinct item ids, so the selector and the manifest can tell them apart", () => {
    const items = memoryRetrievalItems(
      hitResult([
        hitEntry({ id: "project:lint.md", rel: "lint.md", score: 10, excerpt: "agent's", reasons: ["title:lint"] }),
        hitEntry({ id: "project:lint.md", rel: "lint.md", score: 9, excerpt: "persona's", reasons: ["title:lint"] }),
      ]),
    );
    expect(items.map((i) => i.id)).toEqual([`${MEMRET_ID_PREFIX}project:lint.md`, `${MEMRET_ID_PREFIX}project:lint.md#2`]);
    expect(memoryRetrievalIds(hitResult([hitEntry({ id: "project:a.md", rel: "a.md", score: 1, excerpt: "x", reasons: [] })]))).toEqual([`${MEMRET_ID_PREFIX}project:a.md`]);
  });

  it("returns no items for an empty retrieval result", () => {
    expect(memoryRetrievalItems(hitResult([]))).toEqual([]);
  });

  it("accounts for each wake entry's final rendered UTF-8 increment", () => {
    env = makeMemoryEnv();
    seedLeadEntry("required.md", "required index\n");
    const project = env.project();
    const result = hitResult([
      hitEntry({ excerpt: "FIRST_WAKE 中文😀" }),
      hitEntry({ id: "project:second.md", rel: "second.md", excerpt: "SECOND_WAKE 雙語🚀" }),
    ]);
    const legacy = memoryRetrievalItems(result);
    const wake = memoryRetrievalItems(result, "wake");
    const build = (retrievedMemories: typeof wake, maxOptionalBytes: number | null = null) =>
      buildUserPromptWithSelection(project, project.agents.lead!, [], 0, false, undefined, { retrievedMemories, maxOptionalBytes });
    const rendered = (built: ReturnType<typeof build>) => built.parts.map((part) => part.text).join("");
    const empty = build([]);
    const one = build(wake.slice(0, 1));
    const two = build(wake);
    const firstCost = Buffer.byteLength(rendered(one)) - Buffer.byteLength(rendered(empty));
    const bothCost = Buffer.byteLength(rendered(two)) - Buffer.byteLength(rendered(empty));
    expect(wake).toEqual(legacy.map((item) => ({ ...item, framingBytes: 1 })));
    expect(rendered(two)).toBe(rendered(build(legacy)));
    expect(rendered(empty)).toContain("required.md");
    expect(firstCost).toBe(Buffer.byteLength(legacy[0]!.content) + 1);
    expect(bothCost - firstCost).toBe(Buffer.byteLength(legacy[1]!.content) + 1);
    for (const [budget, expected, count, cost] of [
      [bothCost, two, 2, bothCost],
      [bothCost - 1, one, 1, firstCost],
      [firstCost, one, 1, firstCost],
      [0, empty, 0, 0],
    ] as const) {
      const actual = build(wake, budget);
      expect(rendered(actual)).toBe(rendered(expected));
      expect(actual.selection.included.filter((item) => !item.required)).toEqual(wake.slice(0, count));
      expect(actual.selection.excluded).toEqual(wake.slice(count));
      expect(actual.selection.optionalBytes).toBe(cost);
      expect(actual.selection.requiredBytes).toBe(empty.selection.requiredBytes);
      expect(actual.selection.totalBytes).toBe(empty.selection.requiredBytes + cost);
      expect(rendered(actual).includes("FIRST_WAKE")).toBe(count >= 1);
      expect(rendered(actual).includes("SECOND_WAKE")).toBe(count === 2);
    }

    write(path.join(env.home, "skills/framing/SKILL.md"), "---\nlyceum: {keywords: [framing]}\n---\nSKILL_WAKE 指引");
    write(path.join(env.home, "domains/framing/note.md"), "framing DOMAIN_WAKE 指引");
    const retrieveFromRoots = retrieval.retrieveMemoryFromRoots;
    vi.spyOn(retrieval, "retrieveMemoryFromRoots").mockImplementation((query, roots, settings) =>
      retrieveFromRoots(query, roots, settings, { snapshot: snapshotAuthorizedRoots }));
    const knowledge = knowledgeFor({ ...project, domains: [{ name: "framing", reviewers: [] }] }, "framing").items;
    expect(knowledge.map((item) => item.id)).toEqual(["domain:framing:note", "skill:framing"]);
    const knowledgeCost = knowledge.reduce((sum, item) => sum + Buffer.byteLength(item.content), 0);
    expect(build(knowledge).selection.optionalBytes).toBe(knowledgeCost);
    const mixed = build([...wake, ...knowledge]);
    expect(mixed.selection.optionalBytes).toBe(bothCost + knowledgeCost);
    expect(rendered(mixed)).toContain("SKILL_WAKE 指引");
    expect(rendered(mixed)).toContain("DOMAIN_WAKE 指引");
    const mixedExact = build([...wake, ...knowledge], bothCost + knowledgeCost);
    expect(rendered(mixedExact)).toBe(rendered(mixed));
    expect(mixedExact.selection.excluded).toEqual([]);
  });

  it("joins handled subject+body; initial lead pointer prefers full task text", () => {
    const handled = [
      {
        meta: {
          id: "abc",
          from: "user",
          to: "lead",
          type: "task",
          subject: "Big task",
          thread: "abc",
          created: "2026-01-01T00:00:00.000Z",
        },
        body: "Please read task.md\nFirst lines:\npreview only",
        file: "/tmp/x.md",
      },
    ];
    expect(memoryRetrievalQuery(handled, "full quartzsync body")).toBe(
      "Big task\nfull quartzsync body",
    );
    expect(memoryRetrievalQuery(handled)).toContain("preview only");
  });
});

describe("memoryRetrievalRoots extra roots", () => {
  it("adds extra roots after the agent's own and dedupes by resolved path", () => {
    env = makeMemoryEnv();
    const agent = env.project().agents.lead!;
    const own = memoryRetrievalRoots(agent);
    const ownDir = own[0]!.dir;
    const roots = memoryRetrievalRoots(agent, [
      { scope: "project", dir: "/m/frontend" },
      { scope: "project", dir: `${ownDir}/` },
    ]);
    expect(roots.map((r) => r.dir)).toEqual([...own.map((r) => r.dir), "/m/frontend"]);
    expect(memoryRetrievalRoots(agent).map((r) => r.dir)).toEqual(own.map((r) => r.dir));
  });

  it("threads extra through retrieveMemory to the implementation as the fifth argument", () => {
    env = makeMemoryEnv();
    const agent = env.project().agents.lead!;
    const extra = [{ scope: "project" as const, dir: "/m/frontend" }];
    const seen: unknown[] = [];
    setRetrieveMemoryForTest((_q, _a, _s, _d, x) => {
      seen.push(x);
      return hitResult([]);
    });
    retrieveMemory("quartzsync", agent, { enabled: true } as never, undefined, extra);
    expect(seen).toEqual([extra]);
  });
});

describe("attachMemoryRetrievalMetric / reader", () => {
  it("omits the field on legacy rows and accepts a well-formed memoryRetrieval", () => {
    const legacy = buildWakeMetricRow({
      runId: "r",
      round: 1,
      agentId: "lead",
      reason: "init",
      attempt: 0,
      durationMs: 1,
      ok: true,
    });
    expect(legacy).not.toHaveProperty("memoryRetrieval");
    expect(parseWakeMetricRow(legacy)).toEqual(expect.objectContaining({ kind: "wake", runId: "r" }));

    const withField = attachMemoryRetrievalMetric(legacy, {
      durationMs: 5,
      candidates: 2,
      retrieved: [{ id: "memret:project:a.md", score: 3, reasons: ["content:a"] }],
    });
    expect(withField.memoryRetrieval).toEqual({
      durationMs: 5,
      candidates: 2,
      retrieved: [{ id: "memret:project:a.md", score: 3, reasons: ["content:a"] }],
    });
    const parsed = parseWakeMetricRow(withField);
    expect(parsed).toEqual(expect.objectContaining({ memoryRetrieval: withField.memoryRetrieval }));
  });

  it("accepts { error: exception } and rejects malformed memoryRetrieval", () => {
    const base = buildWakeMetricRow({
      runId: "r",
      round: 1,
      agentId: "lead",
      reason: "init",
      attempt: 0,
      durationMs: 1,
      ok: true,
    });
    const errRow = attachMemoryRetrievalMetric(base, { error: "exception" });
    expect(errRow.memoryRetrieval).toEqual({ error: "exception" });
    expect(parseWakeMetricRow(errRow)).toEqual(expect.objectContaining({ memoryRetrieval: { error: "exception" } }));

    expect(
      parseWakeMetricRow({
        ...base,
        memoryRetrieval: { durationMs: 1, candidates: 0, retrieved: [{ id: "x", score: 1, reasons: [], path: "/abs" }] },
      }),
    ).toBeUndefined();
  });

  it("keeps the 16 KiB incremental budget under the line cap", () => {
    expect(MEMORY_RETRIEVAL_METRICS_MAX_BYTES).toBe(16 * 1024);
    expect(WAKE_METRICS_MAX_LINE_BYTES).toBe(64 * 1024);
    const base = buildWakeMetricRow({
      runId: "r",
      round: 1,
      agentId: "lead",
      reason: "init",
      attempt: 0,
      durationMs: 1,
      ok: true,
      includedContext: [{ id: "queued:1", source: "mailbox" }],
      excludedContext: [],
    });
    const many: WakeMemoryRetrievalMetric = {
      durationMs: 1,
      candidates: 50,
      retrieved: Array.from({ length: 50 }, (_, i) => ({
        id: `memret:project:${"p".repeat(40)}-${i}.md`,
        score: 50 - (i % 40),
        reasons: Array.from({ length: 16 }, (_, j) => `content:${"k".repeat(60)}${j}`),
      })),
    };
    // Pretend selector kept all retrieval ids.
    const withRefs: WakeMetricRow = {
      ...base,
      includedContext: [
        ...(base.includedContext ?? []),
        ...many.retrieved.map((r) => ({ id: r.id, source: "memory" as const })),
      ],
    };
    const attached = attachMemoryRetrievalMetric(withRefs, many);
    expect(attached.memoryRetrieval).toBeDefined();
    if (attached.memoryRetrieval && !("error" in attached.memoryRetrieval)) {
      expect(attached.memoryRetrieval.telemetryTruncated).toBe(true);
      const trimmed =
        attached.memoryRetrieval.retrieved.length < 50 ||
        attached.memoryRetrieval.retrieved.some((r) => r.reasons.length === 0);
      expect(trimmed).toBe(true);
      const raw = JSON.stringify(attached.memoryRetrieval);
      expect(raw).not.toContain("/abs/");
      expect(Buffer.byteLength(JSON.stringify(attached), "utf8")).toBeLessThanOrEqual(WAKE_METRICS_MAX_LINE_BYTES);
      const delta =
        Buffer.byteLength(JSON.stringify(attached), "utf8") - Buffer.byteLength(JSON.stringify(withRefs), "utf8");
      expect(delta).toBeLessThanOrEqual(MEMORY_RETRIEVAL_METRICS_MAX_BYTES);
    }
  });
});

describe("fake-invoker memory retrieval wiring", () => {
  it("charges the actual wake framing at one byte short", async () => {
    env = makeMemoryEnv();
    initGitRepo(env.repo);
    seedLeadEntry("keep-index.md", "required index\n");
    enableRetrieval();
    const result = hitResult([hitEntry({ excerpt: "UNIQUE_WAKE_MARKER 中文😀" })]);
    const items = memoryRetrievalItems(result);
    const project = env.project();
    const render = (retrievedMemories: typeof items) => buildUserPromptWithSelection(
      project, project.agents.lead!, [], 0, false, undefined, { retrievedMemories },
    ).parts.map((part) => part.text).join("");
    const cost = Buffer.byteLength(render(items)) - Buffer.byteLength(render([]));
    expect(cost).toBe(Buffer.byteLength(items[0]!.content) + 1);
    setRetrieveMemoryForTest(() => result);
    env.editProjectYaml((t) => t.replace("wake_timeout_sec: 600", `wake_timeout_sec: 600\n  max_optional_bytes: ${cost - 1}`));
    const runDir = path.join(project.paths.runs, "mr-framing");
    let prompt = "";
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: "quartzsync", cwd: env.root, runDir }),
      runDir,
      log: () => {},
      invoker: async (i) => {
        if (!prompt) prompt = i.userPrompt;
        send(i.project, "lead", "lead", "done", "framing");
        return OK;
      },
    });
    expect(prompt).toContain("keep-index.md");
    expect(prompt).not.toContain("UNIQUE_WAKE_MARKER");
    const row = parsedWakeRows(runDir)[0]!;
    expect(row.memoryRetrieval).toMatchObject({ retrieved: [{ id: items[0]!.id }] });
    expect(row.includedContext?.map((i) => i.id)).not.toContain(items[0]!.id);
    expect(row.excludedContext?.map((i) => i.id)).toContain(items[0]!.id);
    expect(row.contextBytesBeforeSelection! - row.contextBytes!).toBe(cost);
  });

  it("off (absent and enabled:false): prompt+metrics byte-identical; retrieveMemory never called", async () => {
    env = makeMemoryEnv();
    initGitRepo(env.repo);
    const spy = vi.fn(() => hitResult());
    setRetrieveMemoryForTest(spy);

    const absentDir = path.join(env.project().paths.runs, "mr-absent");
    let absentPrompt = "";
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: "quartzsync please", cwd: env.root, runDir: absentDir }),
      runDir: absentDir,
      log: () => {},
      invoker: async (i) => {
        if (!absentPrompt && i.agent.name === "lead") absentPrompt = i.userPrompt;
        send(i.project, "lead", "lead", "done", "absent");
        return OK;
      },
    });
    expect(spy).not.toHaveBeenCalled();
    const absentRows = parsedWakeRows(absentDir);
    expect(absentRows.length).toBeGreaterThan(0);
    for (const row of absentRows) expect(row).not.toHaveProperty("memoryRetrieval");
    expect(absentPrompt).not.toContain("<memory_entry");

    env.editProjectYaml((t) =>
      t.replace("wake_timeout_sec: 600", "wake_timeout_sec: 600\n  memory_retrieval:\n    enabled: false"),
    );
    const falseDir = path.join(env.project().paths.runs, "mr-false");
    let falsePrompt = "";
    spy.mockClear();
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: "quartzsync please", cwd: env.root, runDir: falseDir }),
      runDir: falseDir,
      log: () => {},
      invoker: async (i) => {
        if (!falsePrompt && i.agent.name === "lead") falsePrompt = i.userPrompt;
        send(i.project, "lead", "lead", "done", "false");
        return OK;
      },
    });
    expect(spy).not.toHaveBeenCalled();
    const falseRows = parsedWakeRows(falseDir);
    for (const row of falseRows) expect(row).not.toHaveProperty("memoryRetrieval");
    expect(scrubPrompt(falsePrompt, falseDir)).toBe(scrubPrompt(absentPrompt, absentDir));
    // Metric rows (minus volatile ids/times) stay free of the new key in both modes.
    expect(rawMetrics(falseDir)).not.toContain("memoryRetrieval");
    expect(rawMetrics(absentDir)).not.toContain("memoryRetrieval");
  });

  it("on with matches: items in prompt Top-K order; metrics ids/scores/reasons only", async () => {
    env = makeMemoryEnv();
    initGitRepo(env.repo);
    enableRetrieval();
    setRetrieveMemoryForTest(() =>
      hitResult([
        hitEntry({ id: "project:first.md", rel: "first.md", score: 20, excerpt: "FIRST_EXCERPT_TOKEN", reasons: ["content:quartzsync"] }),
        hitEntry({ id: "project:second.md", rel: "second.md", score: 10, excerpt: "SECOND_EXCERPT_TOKEN", reasons: ["title:quartzsync"] }),
      ]),
    );

    const onDir = path.join(env.project().paths.runs, "mr-on");
    let leadPrompt = "";
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: "need quartzsync guidance", cwd: env.root, runDir: onDir }),
      runDir: onDir,
      log: () => {},
      invoker: async (i) => {
        if (!leadPrompt && i.agent.name === "lead") leadPrompt = i.userPrompt;
        send(i.project, "lead", "lead", "done", "on");
        return OK;
      },
    });

    expect(fs.existsSync(path.join(env.repo, ".ctx"))).toBe(false);
    expect(leadPrompt).toContain("<memory_entry");
    expect(leadPrompt.indexOf("FIRST_EXCERPT_TOKEN")).toBeLessThan(leadPrompt.indexOf("SECOND_EXCERPT_TOKEN"));
    expect(leadPrompt).toContain('file="first.md"');
    expect(leadPrompt).toContain('file="second.md"');

    const rows = parsedWakeRows(onDir);
    expect(rows.length).toBeGreaterThan(0);
    const row = rows[0]!;
    expect(row.memoryRetrieval).toBeDefined();
    expect(row.memoryRetrieval).not.toHaveProperty("error");
    if (row.memoryRetrieval && !("error" in row.memoryRetrieval)) {
      expect(row.memoryRetrieval.retrieved.map((r) => r.id)).toEqual([
        "memret:project:first.md",
        "memret:project:second.md",
      ]);
      expect(row.memoryRetrieval.retrieved[0]).toEqual({
        id: "memret:project:first.md",
        score: 20,
        reasons: ["content:quartzsync"],
      });
    }
    const mr = JSON.stringify(row.memoryRetrieval);
    expect(mr).not.toContain("FIRST_EXCERPT_TOKEN");
    expect(mr).not.toContain("/abs/");
    expect(mr).not.toContain(leadMemDir());
    expect(mr).not.toMatch(/"path"\s*:/);
  });

  it("on with zero matches: prompt identical to off; metrics retrieved: [] (no history fallback)", async () => {
    env = makeMemoryEnv();
    initGitRepo(env.repo);
    seedLeadEntry("unrelated.md", "nothing useful here\n");

    const offDir = path.join(env.project().paths.runs, "mr-zero-off");
    let offPrompt = "";
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: "quartzsync please", cwd: env.root, runDir: offDir }),
      runDir: offDir,
      log: () => {},
      invoker: async (i) => {
        if (!offPrompt && i.agent.name === "lead") offPrompt = i.userPrompt;
        send(i.project, "lead", "lead", "done", "off");
        return OK;
      },
    });

    enableRetrieval();
    setRetrieveMemoryForTest(() => hitResult([]));
    const onDir = path.join(env.project().paths.runs, "mr-zero-on");
    let onPrompt = "";
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: "quartzsync please", cwd: env.root, runDir: onDir }),
      runDir: onDir,
      log: () => {},
      invoker: async (i) => {
        if (!onPrompt && i.agent.name === "lead") onPrompt = i.userPrompt;
        send(i.project, "lead", "lead", "done", "on");
        return OK;
      },
    });

    expect(onPrompt).not.toContain("<memory_entry");
    expect(scrubPrompt(onPrompt, onDir)).toBe(scrubPrompt(offPrompt, offDir));
    const row = parsedWakeRows(onDir)[0]!;
    expect(row.memoryRetrieval).toEqual(
      expect.objectContaining({ candidates: expect.any(Number), retrieved: [] }),
    );
  });

  it("invalidated, superseded, and another agent's entries never reach prompt or metrics", async () => {
    env = makeMemoryEnv();
    initGitRepo(env.repo);
    enableRetrieval();
    seedLeadEntry("live.md", "---\n---\nquartzsync live body\n");
    seedLeadEntry("dead.md", "---\nstatus: invalidated\n---\nquartzsync dead body\n");
    seedLeadEntry(
      "newer.md",
      "---\nname: newer\nsupersedes: [older]\n---\nquartzsync newer body\n",
    );
    seedLeadEntry("older.md", "---\nname: older\n---\nquartzsync older body\n");
    fs.mkdirSync(feMemDir(), { recursive: true });
    fs.writeFileSync(path.join(feMemDir(), "MEMORY.md"), "- [secret](secret.md)\n");
    fs.writeFileSync(path.join(feMemDir(), "secret.md"), "quartzsync foreign secret body\n");

    // Through run-session → retrieveMemory → authorized roots + ranker filters (plain-read snapshot).
    setRetrieveMemoryForTest((query, agent, settings) =>
      retrieveMemoryDefault(query, agent, settings, {
        snapshot: (roots) => snapshotAuthorizedRoots(roots.length ? roots : memoryRetrievalRoots(agent)),
      }),
    );

    const runDir = path.join(env.project().paths.runs, "mr-auth");
    let leadPrompt = "";
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: "please use quartzsync", cwd: env.root, runDir }),
      runDir,
      log: () => {},
      invoker: async (i) => {
        if (!leadPrompt && i.agent.name === "lead") leadPrompt = i.userPrompt;
        send(i.project, "lead", "lead", "done", "auth");
        return OK;
      },
    });

    expect(leadPrompt).toContain("quartzsync live body");
    expect(leadPrompt).toContain("quartzsync newer body");
    expect(leadPrompt).not.toContain("quartzsync dead body");
    expect(leadPrompt).not.toContain("quartzsync older body");
    expect(leadPrompt).not.toContain("foreign secret");
    expect(leadPrompt).not.toContain("secret.md");

    const mr = JSON.stringify(parsedWakeRows(runDir)[0]!.memoryRetrieval);
    expect(mr).toContain("memret:project:live.md");
    expect(mr).not.toContain("dead.md");
    expect(mr).not.toContain("older.md");
    expect(mr).not.toContain("secret.md");
    expect(mr).not.toContain(feMemDir());
    expect(mr).not.toContain(leadMemDir());
  });

  it("tight max_optional_bytes drops retrieved items into excludedContext; required blocks stay", async () => {
    env = makeMemoryEnv();
    initGitRepo(env.repo);
    seedLeadEntry("keep-index.md", "index pointer only\n");
    env.editProjectYaml((t) =>
      t.replace(
        "wake_timeout_sec: 600",
        "wake_timeout_sec: 600\n  max_optional_bytes: 1\n  memory_retrieval:\n    enabled: true",
      ),
    );
    setRetrieveMemoryForTest(() =>
      hitResult([hitEntry({ excerpt: "HUGE_OPTIONAL_MEMORY_BLOCK that must be dropped by the selector" })]),
    );

    const runDir = path.join(env.project().paths.runs, "mr-budget");
    let leadPrompt = "";
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: "quartzsync", cwd: env.root, runDir }),
      runDir,
      log: () => {},
      invoker: async (i) => {
        if (!leadPrompt && i.agent.name === "lead") leadPrompt = i.userPrompt;
        send(i.project, "lead", "lead", "done", "budget");
        return OK;
      },
    });

    expect(leadPrompt).not.toContain("HUGE_OPTIONAL_MEMORY_BLOCK");
    expect(leadPrompt).toContain("<memory"); // required MEMORY.md indexes remain
    const row = parsedWakeRows(runDir)[0]!;
    expect(row.excludedContext?.some((c) => c.id.startsWith(MEMRET_ID_PREFIX))).toBe(true);
    expect(row.includedContext?.some((c) => c.id.startsWith("memory:") && !c.id.startsWith(MEMRET_ID_PREFIX))).toBe(
      true,
    );
  });

  it("retrieveMemory throwing leaves wake ok, prompt like off, metrics error exception", async () => {
    env = makeMemoryEnv();
    initGitRepo(env.repo);

    const offDir = path.join(env.project().paths.runs, "mr-throw-off");
    let offPrompt = "";
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: "quartzsync", cwd: env.root, runDir: offDir }),
      runDir: offDir,
      log: () => {},
      invoker: async (i) => {
        if (!offPrompt && i.agent.name === "lead") offPrompt = i.userPrompt;
        send(i.project, "lead", "lead", "done", "off");
        return OK;
      },
    });

    enableRetrieval();
    setRetrieveMemoryForTest(() => {
      throw new Error("boom");
    });
    const onDir = path.join(env.project().paths.runs, "mr-throw-on");
    let onPrompt = "";
    const summary = await runTeam({
      project: env.project(),
      task: prepareTask({ text: "quartzsync", cwd: env.root, runDir: onDir }),
      runDir: onDir,
      log: () => {},
      invoker: async (i) => {
        if (!onPrompt && i.agent.name === "lead") onPrompt = i.userPrompt;
        send(i.project, "lead", "lead", "done", "on");
        return OK;
      },
    });
    expect(summary.outcome).toBe("completed");
    expect(scrubPrompt(onPrompt, onDir)).toBe(scrubPrompt(offPrompt, offDir));
    expect(parsedWakeRows(onDir)[0]!.memoryRetrieval).toEqual({ error: "exception" });
  });

  it("call never reaches retrieval; tidy skips retrieval even when enabled", async () => {
    env = makeMemoryEnv();
    initGitRepo(env.repo);
    enableRetrieval();
    const spy = vi.fn(() => hitResult());
    setRetrieveMemoryForTest(spy);

    await callAgent({
      home: env.home,
      agent: "lead",
      task: "quartzsync call task",
      dir: env.repo,
      invoker: async () => OK,
    });
    expect(spy).not.toHaveBeenCalled();

    // Direct prompt path used by call: no retrievedMemories option exists on buildCallUserPrompt.
    const project = env.project();
    const callPrompt = (await import("../src/prompt.js")).buildCallUserPrompt(project.agents.lead!, "quartzsync");
    expect(callPrompt).not.toContain("<memory_entry");

    // buildUserPromptWithSelection without retrievedMemories stays free of entries (tidy/call never pass them).
    const built = buildUserPromptWithSelection(project, project.agents.lead!, [], 0);
    expect(built.parts.map((p) => p.text).join("")).not.toContain("<memory_entry");

    spy.mockClear();
    const tidyDir = path.join(project.paths.runs, "mr-tidy");
    await runTeam({
      project,
      task: prepareTask({ text: "quartzsync tidy", cwd: env.root, runDir: tidyDir }),
      runDir: tidyDir,
      tidy: true,
      log: () => {},
      invoker: async (i) => {
        send(i.project, "lead", "lead", "done", "tidy");
        return OK;
      },
    });
    expect(spy).not.toHaveBeenCalled();
    for (const row of parsedWakeRows(tidyDir)) {
      expect(row).not.toHaveProperty("memoryRetrieval");
    }
  });
});

const BIG_TAIL = "zzbeyondcap";
function bigTask(): string {
  return `# Big spec\n${"x".repeat(70 * 1024)}\n${"filler\n".repeat(12)}${BIG_TAIL}\n`;
}
function captureQueries(): string[] {
  const queries: string[] = [];
  setRetrieveMemoryForTest((q) => {
    queries.push(q);
    return hitResult([]);
  });
  return queries;
}

describe("query source (spec 34 §2.3)", () => {
  it("fresh initial pointer matches a keyword beyond 64 KiB", async () => {
    env = makeMemoryEnv();
    initGitRepo(env.repo);
    enableRetrieval();
    const queries = captureQueries();
    const runDir = path.join(env.project().paths.runs, "mr-big");
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: bigTask(), cwd: env.root, runDir }),
      runDir,
      log: () => {},
      invoker: async (i) => {
        send(i.project, "lead", "lead", "done", "big");
        return OK;
      },
    });
    expect(queries[0]).toContain(BIG_TAIL);
  });

  it("follow-up after reopen queries only the follow-up mail", async () => {
    env = makeMemoryEnv();
    initGitRepo(env.repo);
    enableRetrieval();
    const queries = captureQueries();
    const runDir = path.join(env.project().paths.runs, "mr-follow");
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: "originalkeyword work", cwd: env.root, runDir }),
      runDir,
      log: () => {},
      invoker: async (i) => {
        send(i.project, "lead", "lead", "done", "first");
        return OK;
      },
    });
    queries.length = 0;
    await runTeam({
      project: env.project(),
      resume: (await import("../src/run-store.js")).loadRunState(runDir),
      runDir,
      followup: { text: "followupkeyword more" },
      log: () => {},
      invoker: async (i) => {
        send(i.project, "lead", "lead", "done", "second");
        return OK;
      },
    });
    expect(queries.length).toBeGreaterThan(0);
    expect(queries[0]).toContain("followupkeyword");
    expect(queries[0]).not.toContain("originalkeyword");
  });

  it("resumed initial pointer reads task.md no-follow and rejects a symlink", async () => {
    env = makeMemoryEnv();
    initGitRepo(env.repo);
    enableRetrieval();
    const queries = captureQueries();
    const runDir = path.join(env.project().paths.runs, "mr-resume");
    // First segment fails before the initial mail is consumed.
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: bigTask(), cwd: env.root, runDir }),
      runDir,
      log: () => {},
      invoker: async () => ({ ok: false, text: "", exitCode: 1, timedOut: false }),
    });
    const { loadRunState } = await import("../src/run-store.js");
    const resumeOnce = async () => {
      queries.length = 0;
      await runTeam({
        project: env.project(),
        resume: loadRunState(runDir),
        runDir,
        log: () => {},
        invoker: async (i) => {
          send(i.project, "lead", "lead", "done", "resumed");
          return OK;
        },
      });
      return queries[0];
    };
    const first = await resumeOnce();
    expect(first).toContain(BIG_TAIL);

    // Symlinked task.md: never followed → falls back to the handled mail (pointer preview, no tail keyword).
    const runDir2 = path.join(env.project().paths.runs, "mr-resume-link");
    await runTeam({
      project: env.project(),
      task: prepareTask({ text: bigTask(), cwd: env.root, runDir: runDir2 }),
      runDir: runDir2,
      log: () => {},
      invoker: async () => ({ ok: false, text: "", exitCode: 1, timedOut: false }),
    });
    const real = path.join(env.root, "elsewhere.md");
    fs.copyFileSync(path.join(runDir2, "task.md"), real);
    fs.rmSync(path.join(runDir2, "task.md"), { force: true });
    const link = path.join(runDir2, "task.md");
    fs.symlinkSync(real, link);
    const opens = vi.spyOn(fs, "openSync");
    const resume = loadRunState(runDir2);
    // Stripping the evidence marker and lowering the schema must not unlock a workflow.
    await expect(runTeam({
      project: env.project(),
      resume: { ...resume, schema_version: 5, workflow: { name: "feature", accepted: [] } },
      runDir: runDir2,
      log: () => {},
      invoker: async () => OK,
    })).rejects.toThrow(/Cannot check verify_done/);
    queries.length = 0;
    await runTeam({
      project: env.project(),
      resume,
      runDir: runDir2,
      log: () => {},
      invoker: async (i) => {
        send(i.project, "lead", "lead", "done", "resumed2");
        return OK;
      },
    });
    // A safe retrieval query alone does not protect the separate prompt read.
    const flags = opens.mock.calls.filter(([file]) => file === link).map(([, mode]) => mode);
    expect(flags.filter((mode) => typeof mode !== "number" || !(mode & fs.constants.O_NOFOLLOW))).toEqual([]);
    expect(queries[0]).toBeDefined();
    expect(queries[0]).not.toContain(BIG_TAIL);
  });
});

describe("retrieved priority and telemetry budget", () => {
  it("retrieved priority stays between queued titles and facts", async () => {
    const { MEMRET_PRIORITY_FLOOR, MEMRET_PRIORITY_CEILING } = await import("../src/memory-retrieval-context.js");
    expect(MEMRET_PRIORITY_FLOOR).toBe(1000);
    expect(MEMRET_PRIORITY_CEILING).toBe(1500);
    const entries = Array.from({ length: 50 }, (_, i) => hitEntry({ id: `project:e${i}.md`, rel: `e${i}.md`, score: 51_200 - i }));
    const items = memoryRetrievalItems(hitResult(entries));
    for (const it of items) {
      expect(it.priority!).toBeGreaterThan(MEMRET_PRIORITY_FLOOR);
      expect(it.priority!).toBeLessThan(MEMRET_PRIORITY_CEILING);
    }
    // Reviewer's case: a budget that fits one item keeps the repository fact, drops the memory.
    const { selectContext } = await import("../src/context-select.js");
    const { environmentFactItems } = await import("../src/context-resolve.js");
    const [fact] = environmentFactItems([{
      provider: "repository", status: "resolved", value: "example.com/owner/repo",
      source: "git origin", observedAt: "", scope: "/project",
    }]);
    expect(fact?.priority).toBe(MEMRET_PRIORITY_CEILING);
    const mem = items[0]!;
    const budget = Math.max(Buffer.byteLength(fact!.content), Buffer.byteLength(mem.content)) + 8;
    const sel = selectContext([mem, fact!], budget);
    expect(sel.included.map((i) => i.id)).toEqual(["environment:repository"]);
    expect(sel.excluded.map((i) => i.id)).toEqual([mem.id]);
  });

  const baseRowWith = (extra: Partial<Parameters<typeof buildWakeMetricRow>[0]> = {}) =>
    buildWakeMetricRow({ runId: "r", round: 1, agentId: "lead", reason: "init", attempt: 0, durationMs: 1, ok: true, ...extra });

  function manyHits(n: number, idFor: (i: number) => string): WakeMemoryRetrievalMetric {
    return {
      durationMs: 1,
      candidates: n,
      retrieved: Array.from({ length: n }, (_, i) => ({ id: `memret:${idFor(i)}`, score: n - i, reasons: ["content:k"] })),
    };
  }
  const refsOf = (m: WakeMemoryRetrievalMetric) =>
    "error" in m ? [] : m.retrieved.map((r) => ({ id: r.id, source: "memory" as const }));

  it("metrics row with 50 long retrieval ids stays readable", () => {
    const metric = manyHits(50, (i) => `project:${"é".repeat(480)}-${i}.md`);
    const base = baseRowWith({ includedContext: refsOf(metric), excludedContext: [] });
    const row = attachMemoryRetrievalMetric(base, metric);
    expect(Buffer.byteLength(JSON.stringify(row), "utf8")).toBeLessThanOrEqual(WAKE_METRICS_MAX_LINE_BYTES);
    const parsed = parseWakeMetricRow(JSON.parse(JSON.stringify(row)));
    expect(parsed).toBeDefined();
  });

  it("metrics truncation evicts summaries and refs together", () => {
    const metric = manyHits(50, (i) => `project:${"p".repeat(300)}-${i}.md`);
    const base = baseRowWith({ includedContext: refsOf(metric), excludedContext: [] });
    const row = attachMemoryRetrievalMetric(base, metric);
    const mr = row.memoryRetrieval as Exclude<WakeMemoryRetrievalMetric, { error: "exception" }>;
    expect(mr.telemetryTruncated).toBe(true);
    expect(mr.retrieved.length).toBeLessThan(50);
    const summaries = mr.retrieved.map((r) => r.id).sort();
    const refs = (row.includedContext ?? []).filter((r) => r.id.startsWith("memret:")).map((r) => r.id).sort();
    expect(refs).toEqual(summaries);
    // Budget is measured against the feature-free base.
    const free = baseRowWith({ includedContext: [], excludedContext: [] });
    expect(Buffer.byteLength(JSON.stringify(row)) - Buffer.byteLength(JSON.stringify(free))).toBeLessThanOrEqual(
      MEMORY_RETRIEVAL_METRICS_MAX_BYTES,
    );
  });

  describe("fixed-cap cuts set telemetryTruncated", () => {
    const mrOf = (row: ReturnType<typeof baseRowWith>) =>
      row.memoryRetrieval as Exclude<WakeMemoryRetrievalMetric, { error: "exception" }>;
    const one = (hit: { id: string; reasons: string[] }): WakeMemoryRetrievalMetric => ({
      durationMs: 1,
      candidates: 1,
      retrieved: [{ id: hit.id, score: 1, reasons: hit.reasons }],
    });

    it("17 reasons keep 16 and flag the cut", () => {
      const reasons = Array.from({ length: 17 }, (_, i) => `r${i}`);
      const mr = mrOf(attachMemoryRetrievalMetric(baseRowWith(), one({ id: "memret:project:a.md", reasons })));
      expect(mr.retrieved[0]!.reasons).toHaveLength(16);
      expect(mr.telemetryTruncated).toBe(true);
    });

    it("an over-long reason is cut and flagged", () => {
      const mr = mrOf(attachMemoryRetrievalMetric(baseRowWith(), one({ id: "memret:project:a.md", reasons: ["x".repeat(65)] })));
      expect(Buffer.byteLength(mr.retrieved[0]!.reasons[0]!, "utf8")).toBeLessThanOrEqual(64);
      expect(mr.telemetryTruncated).toBe(true);
    });

    it("a hit with an over-long id is dropped and flagged", () => {
      const mr = mrOf(attachMemoryRetrievalMetric(baseRowWith(), one({ id: `memret:${"p".repeat(1100)}`, reasons: ["k"] })));
      expect(mr.retrieved).toEqual([]);
      expect(mr.telemetryTruncated).toBe(true);
    });

    it("nothing cut leaves the field absent", () => {
      const reasons = Array.from({ length: 16 }, () => "x".repeat(64));
      const mr = mrOf(attachMemoryRetrievalMetric(baseRowWith(), one({ id: "memret:project:a.md", reasons })));
      expect(mr.retrieved[0]!.reasons).toHaveLength(16);
      expect(mr).not.toHaveProperty("telemetryTruncated");
    });
  });

  it("rejects unknown top-level key in memoryRetrieval success", () => {
    const row = attachMemoryRetrievalMetric(baseRowWith(), { durationMs: 1, candidates: 0, retrieved: [] });
    expect(parseWakeMetricRow(JSON.parse(JSON.stringify(row)))).toBeDefined();
    const bad = JSON.parse(JSON.stringify(row));
    bad.memoryRetrieval.extra = 1;
    expect(parseWakeMetricRow(bad)).toBeUndefined();
  });
});

describe("off mode compatibility oracle", () => {
  it("off mode matches pinned prompt and attempt-row golden", async () => {
    env = makeMemoryEnv();
    initGitRepo(env.repo);
    const project = env.project();
    const agent = project.agents.lead!;
    // Oracle built from the base builder without any retrieval option (pre-wiring path), not from the wiring.
    const opts = { maxOptionalBytes: null, environmentFacts: [] };
    const baseline = buildUserPromptWithSelection(project, agent, [], 0, false, undefined, opts);
    const emptyRetrieval = buildUserPromptWithSelection(project, agent, [], 0, false, undefined, { ...opts, retrievedMemories: [] });
    expect(emptyRetrieval.parts).toEqual(baseline.parts);
    expect(emptyRetrieval.selection.included).toEqual(baseline.selection.included);
    expect(emptyRetrieval.selection.excluded).toEqual(baseline.selection.excluded);
    expect(emptyRetrieval.parts.map((p) => p.text).join("")).not.toMatch(/memret|<memory_entry/);

    // Attempt row from a real off run: exact serialized key set, no new field.
    setWakeMetricsClock(() => 0);
    try {
      const runDir = path.join(project.paths.runs, "mr-golden");
      await runTeam({
        project,
        task: prepareTask({ text: "golden", cwd: env.root, runDir }),
        runDir,
        log: () => {},
        invoker: async (i) => {
          send(i.project, "lead", "lead", "done", "golden");
          return OK;
        },
      });
      const line = rawMetrics(runDir).trim().split("\n")[0]!;
      const keys = Object.keys(JSON.parse(line)).sort();
      expect(keys).toEqual(GOLDEN_OFF_ROW_KEYS);
      expect(line).not.toMatch(/memret|memoryRetrieval/);
    } finally {
      setWakeMetricsClock(undefined);
    }
  });
});

const GOLDEN_OFF_ROW_KEYS: string[] = [
  "agentId",
  "attempt",
  "contextBuildMs",
  "contextBytes",
  "contextBytesBeforeSelection",
  "contextSources",
  "durationMs",
  "excludedContext",
  "includedContext",
  "kind",
  "outcome",
  "reason",
  "runId",
  "runtime",
  "runtimeMs",
  "wakeId",
];
