import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildContextAudit, DUP_SIGNIFICANT_BYTES, formatContextAudit } from "../src/eval-context.js";
import type { EvalRun } from "../src/eval-metrics.js";
import { commonFile, recordsKindDir } from "../src/policy.js";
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

const row = (runId: string, ids: string[]): string =>
  `${JSON.stringify(buildWakeMetricRow({ runId, round: 1, agentId: "lead", reason: "init", attempt: 0, ok: true, includedContext: ids.map((id) => ({ id, source: "memory" })) }))}\n`;

describe("buildContextAudit", () => {
  it("counts a paragraph shared by persona and COMMON.md; verdict flips at the threshold", () => {
    const p = setup();
    const lead = p.agents.lead!;
    write(lead.agentMd, `# Lead\n\n${PARA}\n`);
    write(commonFile(p), `${PARA}\n`);
    let r = buildContextAudit(p, []);
    expect(r.agents.find((a) => a.name === "lead")!.samePromptDuplicateBytes).toBeGreaterThan(0);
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
    expect(() => formatContextAudit(r)).not.toThrow();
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
    expect(r.skippedFiles).toBeGreaterThanOrEqual(1);
    expect(r.agents.find((a) => a.name === "lead")!.samePromptDuplicateBytes).toBe(0);
  });

  it("counts injections across runs; n/a without metrics", () => {
    const p = setup();
    const r = buildContextAudit(p, [mkRun("r1", row("r1", ["m1", "m2"])), mkRun("r2", row("r2", ["m1"]))]);
    expect(r.injections?.find((i) => i.id === "m1")?.count).toBe(2);
    expect(r.wakesWithItems).toBe(2);
    const none = buildContextAudit(p, [mkRun("r3")]);
    expect(none.injections).toBeNull();
    expect(formatContextAudit(none)).toContain("n/a");
    expect(formatContextAudit(r)).toContain("bytes per source and selector savings: run lyceum eval wakes");
  });

  it("never prints the duplicated text", () => {
    const p = setup();
    const secret = para("zzsecret", 200);
    write(p.agents.lead!.agentMd, `${secret}\n`);
    write(commonFile(p), `${secret}\n`);
    const text = formatContextAudit(buildContextAudit(p, []));
    expect(text).not.toContain("zzsecret");
  });
});
