import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildContextAudit, DUP_SIGNIFICANT_BYTES, formatContextAudit } from "../src/eval-context.js";
import type { EvalRun } from "../src/eval-metrics.js";
import { commonFile, recordsKindDir } from "../src/policy.js";
import { COMMON_LIMIT, MEMORY_INDEX_LIMIT } from "../src/prompt.js";
import { RECORDS_BUDGET } from "../src/records.js";
import { buildWakeMetricRow, WAKE_METRICS_FILE } from "../src/wake-metrics.js";
import { makeEnv, type TestEnv, write } from "./helpers.js";

let env: TestEnv;
let tmp: string | undefined;
afterEach(() => {
  env?.cleanup();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

const para = (seed: string, n = 100): string => `${seed} `.repeat(Math.ceil(n / (seed.length + 1))).slice(0, n);
const PARA = para("alpha");

function setup() {
  env = makeEnv();
  const p = env.project();
  return p;
}

function mkRun(id: string, rows?: string): EvalRun {
  tmp ??= fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-ec-"));
  const runDir = path.join(tmp, id);
  fs.mkdirSync(runDir, { recursive: true });
  if (rows !== undefined) fs.writeFileSync(path.join(runDir, WAKE_METRICS_FILE), rows);
  return { id, clean: true, rounds: 1, outputTokens: 0, wakes: 1, failedWakes: 0, playbook: "unknown", runDir, wakeRounds: [{ round: 1, interrupted: false }] };
}

const row = (runId: string, ids: (string | { id: string; source: "memory" | "mailbox" | "project" })[]): string =>
  `${JSON.stringify(buildWakeMetricRow({ runId, round: 1, agentId: "lead", reason: "init", attempt: 0, ok: true, includedContext: ids.map((id) => (typeof id === "string" ? { id, source: "memory" as const } : id)) }))}\n`;

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

function scratch(): string {
  tmp ??= fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-ec-"));
  return tmp;
}

/** The lines under a section header, up to the next blank line. */
function section(text: string, header: string): string[] {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => l.startsWith(header));
  if (i < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(i + 1)) {
    if (l.trim() === "") break;
    out.push(l);
  }
  return out;
}

describe("buildContextAudit", () => {
  it("counts a paragraph shared by persona and COMMON.md; verdict flips at the threshold", () => {
    const p = setup();
    const lead = p.agents.lead!;
    write(lead.agentMd, `# Lead\n\n${PARA}\n`);
    write(commonFile(p), `${PARA}\n`);
    let r = buildContextAudit(p, []);
    expect(r.agents.find((a) => a.name === "lead")!.samePromptDuplicateBytes).toBe(bytes(PARA));
    expect(r.agents.find((a) => a.name === "lead")!.groups[0]!.labels).toEqual(["persona", "COMMON.md"]);
    expect(r.significant).toBe(false);
    expect(formatContextAudit(r)).toContain("no significant duplication");
    const big = para("beta", DUP_SIGNIFICANT_BYTES + 200);
    write(lead.agentMd, `# Lead\n\n${big}\n`);
    write(commonFile(p), `${big}\n`);
    r = buildContextAudit(p, []);
    expect(r.significant).toBe(true);
    const text = formatContextAudit(r);
    expect(text).toContain("significant duplication (>= 1024 B in at least one agent)");
    expect(text).not.toContain("no significant duplication");
  });

  it("separates cross-agent persona duplicates from same-prompt ones", () => {
    const p = setup();
    write(p.agents.lead!.agentMd, `${PARA}\n`);
    write(p.agents["fe-member"]!.agentMd, `${PARA}\n`);
    const r = buildContextAudit(p, []);
    for (const a of r.agents) expect(a.samePromptDuplicateBytes).toBe(0);
    expect(r.crossFile.persona.duplicateBytes).toBeGreaterThan(0);
  });

  it("ignores superseded records", () => {
    const p = setup();
    write(commonFile(p), `${PARA}\n`);
    const dir = recordsKindDir(p, "decisions");
    write(path.join(dir, "old.md"), `---\nstatus: superseded\ndate: 2026-01-01\ntitle: Old\n---\n${PARA}\n`);
    expect(buildContextAudit(p, []).agents.every((a) => a.samePromptDuplicateBytes === 0)).toBe(true);
    write(path.join(dir, "new.md"), `---\nstatus: active\ndate: 2026-01-01\ntitle: New\n---\n${PARA}\n`);
    expect(buildContextAudit(p, []).agents.some((a) => a.samePromptDuplicateBytes > 0)).toBe(true);
  });

  it("handles an empty project", () => {
    const p = setup();
    const r = buildContextAudit(p, []);
    expect(r.significant).toBe(false);
    expect(r.agents.every((a) => a.samePromptDuplicateBytes === 0)).toBe(true);
    expect(r.crossFile.persona.duplicateBytes).toBe(0);
    const text = formatContextAudit(r);
    expect(text).toContain("no significant duplication");
    expect(text).toContain("skipped files: 0");
    expect(section(text, "Injection frequency")).toEqual(["  unknown"]);
  });

  it("skips a symlinked memory dir", () => {
    const p = setup();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-ec-"));
    const real = path.join(tmp, "real");
    write(path.join(real, "a.md"), `${PARA}\n`);
    const link = path.join(tmp, "link");
    fs.symlinkSync(real, link);
    write(commonFile(p), `${PARA}\n`);
    p.agents.lead!.memory = { project: link };
    const r = buildContextAudit(p, []);
    expect(r.skippedFiles).toBe(1);
    expect(r.agents.find((a) => a.name === "lead")!.samePromptDuplicateBytes).toBe(0);
  });

  it("counts injections across runs; unknown without metrics", () => {
    const p = setup();
    const r = buildContextAudit(p, [mkRun("r1", row("r1", ["m1", "m2"])), mkRun("r2", row("r2", ["m1"]))]);
    expect(r.injections?.find((i) => i.label === "m1")?.count).toBe(2);
    expect(r.wakesWithItems).toBe(2);
    const none = buildContextAudit(p, [mkRun("r3")]);
    expect(none.injections).toBeNull();
    expect(section(formatContextAudit(none), "Injection frequency")).toEqual(["  unknown"]);
    expect(section(formatContextAudit(r), "Injection frequency")).toEqual(["  wakes with includedContext: 2", "  m1: 2", "  m2: 1"]);
  });

  it("never prints the duplicated text", () => {
    const p = setup();
    const secret = para("zzsecret", 200);
    write(p.agents.lead!.agentMd, `${secret}\n`);
    write(commonFile(p), `${secret}\n`);
    const text = formatContextAudit(buildContextAudit(p, []));
    expect(text).not.toContain("zzsecret");
  });

  it("legacy run: rows without includedContext and torn/invalid lines give unknown, valid rows still count", () => {
    const p = setup();
    const legacy = `${JSON.stringify(buildWakeMetricRow({ runId: "r1", round: 1, agentId: "lead", reason: "init", attempt: 0, ok: true }))}\nnot json\n{"kind":"wake","runId":"r1"`;
    const only = buildContextAudit(p, [mkRun("r1", legacy)]);
    expect(only.injections).toBeNull();
    expect(only.wakesWithItems).toBeNull();
    expect(section(formatContextAudit(only), "Injection frequency")).toEqual(["  unknown"]);
    expect(section(formatContextAudit(only), "Required memory indexes")).toEqual(["  unknown"]);
    const mixed = buildContextAudit(p, [mkRun("r1", legacy), mkRun("r2", row("r2", ["queued:m-1"]))]);
    expect(mixed.wakesWithItems).toBe(1);
    expect(mixed.injections).toEqual([{ label: "queued:m-1", count: 1 }]);
  });
});

describe("injection labels never carry absolute paths (C1)", () => {
  it("redacts paths and counts distinct recorded memory index ids separately", () => {
    const p = setup();
    const base = scratch();
    const projDir = path.join(base, "secret-home", "proj-mem");
    const globDir = path.join(base, "secret-home", "glob-mem");
    p.agents.lead!.memory = { global: globDir, project: projDir };
    const unknownDir = path.join(base, "secret-home", "gone");
    const runs = [
      mkRun(
        "r1",
        row("r1", [`memory:${projDir}`, `memory:${globDir}`, `memory:${projDir}#1`, `memory:${unknownDir}`, "queued:abc", `memret:${path.join(base, "secret-home", "t.md")}`, { id: "env/repo:main", source: "project" }]),
      ),
      mkRun("r2", row("r2", [`memory:${projDir}`])),
    ];
    const r = buildContextAudit(p, runs);
    const text = formatContextAudit(r);
    const json = JSON.stringify(r);
    for (const out of [text, json]) {
      expect(out).not.toContain(base);
      expect(out).not.toContain("secret-home");
      expect(out).not.toContain(projDir);
    }
    const indexes = r.requiredInjections!;
    expect(indexes.map((i) => i.count)).toEqual([2, 1, 1, 1]);
    expect(new Set(indexes.map((i) => i.label)).size).toBe(4);
    for (const i of indexes) expect(i.label).toMatch(/^memory:unknown#[0-9a-f]{8}$/);
    const labels = r.injections!.map((i) => i.label);
    expect(labels).toContain("queued:abc");
    expect(labels.some((l) => /^memory:#[0-9a-f]{8}$/.test(l))).toBe(true);
    expect(labels.some((l) => /^project:#[0-9a-f]{8}$/.test(l))).toBe(true);
    expect(labels.some((l) => l.startsWith("memory:unknown#"))).toBe(false);
    expect(text).toContain("Required memory indexes");
    expect(section(text, "Required memory indexes")).toContain(`  ${indexes[0]!.label}: 2`);
  });

  it("AC31: changing current memory roots cannot regroup recorded indexes", () => {
    const p = setup();
    const a = path.join(scratch(), "a");
    const b = path.join(scratch(), "b");
    p.agents.lead!.memory = { project: a };
    p.agents["fe-member"]!.memory = { project: b };
    const runs = [mkRun("r1", row("r1", [`memory:${a}`, `memory:${b}`]))];
    const before = buildContextAudit(p, runs);
    p.agents["fe-member"]!.memory = { global: b };
    const after = buildContextAudit(p, runs);
    expect(after.requiredInjections).toEqual(before.requiredInjections);
    expect(after.requiredInjections?.map((i) => i.count)).toEqual([1, 1]);
    expect(section(formatContextAudit(after), "Required memory indexes")).toEqual(
      section(formatContextAudit(before), "Required memory indexes"),
    );
  });
});

describe("current prompt file diagnostics", () => {
  function memSetup() {
    const p = setup();
    const base = scratch();
    const g = path.join(base, "g");
    const pr = path.join(base, "p");
    p.agents.lead!.memory = { global: g, project: pr };
    return { p, g, pr, base };
  }
  const lead = (r: ReturnType<typeof buildContextAudit>) => r.agents.find((a) => a.name === "lead")!;

  it("AC31: changing today's persona changes file diagnostics for the same run, preserving recorded samples", () => {
    const p = setup();
    const run = mkRun("r1", row("r1", ["queued:m-1"]));
    write(commonFile(p), PARA);
    write(p.agents.lead!.agentMd, "# Lead\n\n");
    const before = buildContextAudit(p, [run]);
    write(p.agents.lead!.agentMd, `# Lead\n\n${PARA}`);
    const after = buildContextAudit(p, [run]);
    expect(lead(after).promptFileBytes).toBe(lead(before).promptFileBytes + bytes(PARA));
    expect(lead(after).samePromptDuplicateBytes).toBe(bytes(PARA));
    expect(after.injections).toEqual(before.injections);
    expect(after.injections).toEqual([{ label: "queued:m-1", count: 1 }]);
    expect(JSON.parse(JSON.stringify(after)).provenance).toMatchObject({
      currentFiles: ["agents", "crossFile", "skippedFiles", "significant"],
      historicalSamples: expect.arrayContaining(["injections", "requiredInjections", "wakesWithItems"]),
      historicalPromptFileBytes: "unknown",
      historicalPromptDuplication: "unknown",
    });
    expect(formatContextAudit(after)).toMatch(/Current file diagnostics[\s\S]*no significant duplication[\s\S]*Historical samples\nPrompt file bytes and duplication at injection time: unknown/);
  });

  it("finds the same paragraph in two scopes' MEMORY.md (I1) with scope-qualified labels", () => {
    const { p, g, pr, base } = memSetup();
    write(path.join(g, "MEMORY.md"), `${PARA}\n`);
    write(path.join(pr, "MEMORY.md"), `${PARA}\n`);
    const r = buildContextAudit(p, []);
    expect(lead(r).samePromptDuplicateBytes).toBe(bytes(PARA));
    expect(lead(r).groups[0]!.labels).toEqual(["memory:global/MEMORY.md", "memory:project/MEMORY.md"]);
    expect(JSON.stringify(r)).not.toContain(base);
  });

  it("does not count non-index memory files (I2)", () => {
    const { p, pr } = memSetup();
    write(path.join(pr, "MEMORY.md"), "- [topic](topic.md)\n");
    write(path.join(pr, "topic.md"), `${PARA}\n`);
    write(commonFile(p), `${PARA}\n`);
    expect(lead(buildContextAudit(p, [])).samePromptDuplicateBytes).toBe(0);
  });

  it("cuts MEMORY.md and COMMON.md at their prompt limits (I2)", () => {
    const { p, pr } = memSetup();
    const filler = (n: number) => "short line\n".repeat(Math.ceil(n / 11));
    write(path.join(pr, "MEMORY.md"), `${filler(MEMORY_INDEX_LIMIT + 10)}\n${PARA}\n`);
    write(p.agents.lead!.agentMd, `${PARA}\n`);
    expect(lead(buildContextAudit(p, [])).samePromptDuplicateBytes).toBe(0);
    write(commonFile(p), `${filler(COMMON_LIMIT + 10)}\n${PARA}\n`);
    expect(lead(buildContextAudit(p, [])).samePromptDuplicateBytes).toBe(0);
  });

  it("counts only records that fit in the prompt budget (I2)", () => {
    const p = setup();
    write(commonFile(p), `${PARA}\n`);
    const dir = recordsKindDir(p, "decisions");
    write(path.join(dir, "old.md"), `---\nstatus: active\ndate: 2026-01-01\ntitle: Old\n---\n${PARA}\n`);
    expect(buildContextAudit(p, []).agents.every((a) => a.samePromptDuplicateBytes === bytes(PARA))).toBe(true);
    write(path.join(dir, "big.md"), `---\nstatus: active\ndate: 2026-02-01\ntitle: Big\n---\n${"word ".repeat(RECORDS_BUDGET / 5 + 10)}\n`);
    expect(buildContextAudit(p, []).agents.every((a) => a.samePromptDuplicateBytes === 0)).toBe(true);
  });

  it("includes shared memory and dedupes dirs by resolved path (I3)", () => {
    const { p, pr, base } = memSetup();
    const sg = path.join(base, "shared-g");
    p.agents.lead!.sharedMemory = { global: sg, project: `${pr}/.` };
    write(path.join(sg, "MEMORY.md"), `${PARA}\n`);
    write(commonFile(p), `${PARA}\n`);
    let r = buildContextAudit(p, []);
    expect(lead(r).groups[0]!.labels).toEqual(["COMMON.md", "memory:shared-global/MEMORY.md"]);
    write(commonFile(p), "");
    write(path.join(pr, "MEMORY.md"), `${para("gamma")}\n`);
    r = buildContextAudit(p, []);
    // The project dir is listed twice (shared project and own project): read once, so no self-duplicate.
    expect(lead(r).samePromptDuplicateBytes).toBe(0);
  });

  it("a missing memory dir is not an error and not skipped", () => {
    const p = setup();
    p.agents.lead!.memory = { project: path.join(scratch(), "nope") };
    const r = buildContextAudit(p, []);
    expect(r.skippedFiles).toBe(0);
    expect(lead(r).samePromptDuplicateBytes).toBe(0);
  });

  it("reads COMMON.md once: a symlinked COMMON.md is skipped once, not per agent (M1)", () => {
    const p = setup();
    const real = path.join(scratch(), "common-real.md");
    fs.writeFileSync(real, `${PARA}\n`);
    fs.rmSync(commonFile(p), { force: true });
    fs.mkdirSync(path.dirname(commonFile(p)), { recursive: true });
    fs.symlinkSync(real, commonFile(p));
    expect(Object.keys(p.agents).length).toBeGreaterThan(1);
    expect(buildContextAudit(p, []).skippedFiles).toBe(1);
  });

  it("counts CJK duplicates in UTF-8 bytes at report level", () => {
    const p = setup();
    const c = "每次提交變更之前都必須先執行完整的測試套件並確認全部通過，不得有任何例外情況發生，請務必遵守這項規定以維持品質，並且在每一次審查流程中重新確認。";
    write(p.agents.lead!.agentMd, `${c}\n`);
    write(commonFile(p), `${c}\n`);
    const r = buildContextAudit(p, []);
    expect(lead(r).samePromptDuplicateBytes).toBe(bytes(c));
    expect(formatContextAudit(r)).toContain(`lead: ${bytes(c)} B duplicated`);
    expect(formatContextAudit(r)).not.toContain("每次提交");
  });
});

describe("AC57 recorded rework", () => {
  it("reports one row per task using only explicit flags and keeps state private and unchanged", () => {
    const p = setup();
    const run = mkRun("mixed");
    const file = path.join(run.runDir!, "state.json");
    const reopened = [true, false, undefined, undefined, true].map((review_fix, i) => ({
      at: new Date(i * 1000).toISOString(), review_fix, text: "private-followup",
    }));
    const state = JSON.stringify({ run_id: run.id, wakes: [], reopened });
    write(file, state);
    const report = buildContextAudit(p, [run, run]);
    expect(report.rework).toEqual([{ run: "mixed", recorded: { reviewFixes: 2, userFollowups: 1, unknown: 2 } }]);
    const text = formatContextAudit(report);
    expect(section(text, "Recorded reopens")).toEqual(["  mixed: review fixes=2, user follow-ups=1, unknown=2"]);
    expect(text).not.toContain("private-followup");
    expect(JSON.stringify(report)).not.toContain("private-followup");
    expect(fs.readFileSync(file, "utf8")).toBe(state);
  });

  it("distinguishes empty history from missing or unreadable evidence", () => {
    const p = setup();
    const empty = mkRun("empty");
    const legacy = mkRun("legacy");
    const broken = mkRun("broken");
    write(path.join(empty.runDir!, "state.json"), JSON.stringify({ run_id: empty.id, wakes: [], reopened: [] }));
    write(path.join(legacy.runDir!, "state.json"), JSON.stringify({ run_id: legacy.id, wakes: [] }));
    write(path.join(broken.runDir!, "state.json"), "{");
    const report = buildContextAudit(p, [empty, legacy, broken]);
    expect(report.rework).toEqual([
      { run: "empty", recorded: { reviewFixes: 0, userFollowups: 0, unknown: 0 } },
      { run: "legacy", recorded: null },
      { run: "broken", recorded: null },
    ]);
    expect(formatContextAudit(report)).toContain("  legacy: unknown");
  });
});

it("separates comparable window changes from savings and preserves unknown measurements", () => {
  const p = setup();
  const run = mkRun("r1");
  const audit = () => formatContextAudit(buildContextAudit(p, [run]));
  expect(audit()).toContain("rotationOccupancy: 0/0 comparable, coverage unknown");
  const events = ["a", "b", "c"].flatMap((attempt, i) => {
    const base = { agent: "lead", runtime: "codex", attempt };
    return [
      { ...base, event: "session_plan", previous: i ? (i === 1 ? "a" : "b").repeat(64) : null,
        budget: { tokens: 40, window: 100 }, ...(i === 1 ? { handoffBytes: 0, checkpointReloadBytes: 12 } : {}) },
      { ...base, event: "session_result", ok: true, session: attempt.repeat(64),
        context_tokens: 50, context_window: i === 2 ? 200 : 100 },
    ];
  });
  write(path.join(p.paths.runs, run.id, "log.jsonl"), events.map(e => JSON.stringify(e)).join("\n") + "\n");
  write(path.join(run.runDir!, "state.json"), JSON.stringify({
    run_id: run.id, wakes: [], reopened: [{ at: "2026-01-01T00:00:00Z", review_fix: true }],
  }));
  const text = audit();
  expect(section(text, "Recorded reopens")).toEqual(["  r1: review fixes=1, user follow-ups=0, unknown=0"]);
  expect(text).toContain("0/2 rotations linked, unknown observed delivery gaps");
  expect(text).toContain("rotationOccupancy: 1/2 comparable, coverage 50.0%");
  expect(text).toContain("lead b window decrease (old minus new): -10 tokens");
  expect(text.match(/window decrease/g)).toHaveLength(1);
  expect(text).toContain("unknown (window mismatch): 1");
  expect(text).toContain("handoffBytes=0, checkpointReloadBytes=12");
  expect(text).toContain("handoffBytes=unknown, checkpointReloadBytes=unknown");
  expect(text).toContain("Token savings, cost savings and quality unknown");
  expect(text).toContain("Window occupancy is not cumulative billing");
  expect(text).not.toContain("run lyceum eval");
});

it("reports only the captured scope even when the current scope changes", () => {
  const p = setup();
  const dir = path.join(scratch(), "confidential");
  p.agents.lead!.memory = { global: dir };
  const packet = JSON.parse(row("r1", ["memory:" + dir]));
  packet.includedContext[0].memoryScope = "shared-project";
  const run = () => buildContextAudit(p, [mkRun("r1", JSON.stringify(packet) + "\n")]);
  expect(run().requiredInjections).toEqual([{ label: expect.stringMatching(/^memory:shared-project#[a-f0-9]{8}$/), count: 1 }]);
  const text = formatContextAudit(run());
  expect(text).toContain("memory:shared-project#");
  expect(text).not.toContain("scope unknown");
  packet.includedContext[0].memoryScope = dir;
  expect(run().requiredInjections).toEqual([{ label: expect.stringMatching(/^memory:unknown#[a-f0-9]{8}$/), count: 1 }]);
});
