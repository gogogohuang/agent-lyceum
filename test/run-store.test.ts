import { recordSkillDelivery } from "../src/semantic-session.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { assertName } from "../src/paths.js";
import { loadRunState, newRunId, newRunState, saveRunState } from "../src/run-store.js";

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "run-store-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("newRunId", () => {
  it("is unique across 10,000 ids generated at the same instant and always a valid name", () => {
    const at = new Date("2026-10-06T01:02:03.456Z");
    const ids = new Set<string>();
    for (let i = 0; i < 10_000; i++) {
      const id = newRunId(at);
      assertName("run", id);
      expect(id.length).toBeLessThanOrEqual(64);
      ids.add(id);
    }
    expect(ids.size).toBe(10_000);
  });

  it("starts with the UTC time down to the millisecond so ids sort by start time", () => {
    expect(newRunId(new Date("2026-10-06T01:02:03.456Z"))).toMatch(/^20261006T010203456Z-[0-9a-f]{32}$/);
    expect(newRunId(new Date("2026-10-06T01:02:03.456Z")) < newRunId(new Date("2026-10-06T01:02:03.457Z"))).toBe(true);
  });
});

describe("loadRunState", () => {
  it("fills missing collections of a v1 state and marks its mailbox as legacy", () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ run_id: "r1", rounds: 2, max_rounds: 9, last_wake: {}, end_reason: "done" }));
    const s = loadRunState(d);
    expect(s.schema_version).toBe(1);
    expect(s.mail_layout).toBe("legacy");
    expect(s.active).toEqual({});
    expect(s.wakes).toEqual([]);
    expect(s.sessions).toEqual({});
    expect(s.output_tokens).toBe(0);
    expect(s.end_reason).toBe("done");
  });

  it("round-trips a v2 state", () => {
    const d = tmp();
    const s = newRunState({ run_id: "r2", project: "p" });
    saveRunState(d, s);
    const back = loadRunState(d);
    expect(back.schema_version).toBe(2);
    expect(back.mail_layout).toBe("run");
    expect(back.run_id).toBe("r2");
  });

  it("round-trips review and needs_human_review", () => {
    const d = tmp();
    saveRunState(d, newRunState({ run_id: "r1", project: "demo", review: "exhausted", needs_human_review: true }));
    expect(loadRunState(d)).toMatchObject({ review: "exhausted", needs_human_review: true });
  });

  it("reads review_reason when present and leaves it absent when not (spec 36 D-11)", () => {
    const d = tmp();
    saveRunState(d, newRunState({ run_id: "r1", project: "demo", review: "skipped", needs_human_review: true, review_reason: "no-findings" }));
    expect(loadRunState(d)).toMatchObject({ review: "skipped", review_reason: "no-findings" });
    const e = tmp();
    saveRunState(e, newRunState({ run_id: "r2", project: "demo", review: "pass" }));
    expect("review_reason" in loadRunState(e)).toBe(false);
  });

  it("rejects a review_reason that is not a string, like the other typed fields", () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ run_id: "r", review_reason: 123 }));
    expect(() => loadRunState(d)).toThrow(/review_reason/);
  });

  it("explains broken JSON, an unknown schema version and wrongly typed fields", () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, "state.json"), "{not json");
    expect(() => loadRunState(d)).toThrow(/not valid JSON/);
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ run_id: "r", schema_version: 99 }));
    expect(() => loadRunState(d)).toThrow(/schema_version 99/);
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ run_id: "r", rounds: "many" }));
    expect(() => loadRunState(d)).toThrow(/rounds/);
    expect(() => loadRunState(path.join(d, "missing"))).toThrow(/state\.json/);
  });
});

describe("follow-up references", () => {
  it("round-trips references in order and leaves the field optional for existing runs", () => {
    const dir = tmp();
    const state = newRunState({ run_id: "r2", project: "p" });
    saveRunState(dir, state);
    expect(loadRunState(dir).followup_references).toBeUndefined();

    state.followup_references = ["PR #730", "LT-30591"];
    saveRunState(dir, state);
    expect(loadRunState(dir).followup_references).toEqual(["PR #730", "LT-30591"]);

    state.followup_references = undefined;
    saveRunState(dir, state);
    expect(loadRunState(dir).followup_references).toBeUndefined();
  });

  it.each([
    { value: "PR #730" },
    { value: ["PR #730", 2] },
  ])("rejects malformed follow-up references ($value)", ({ value }) => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ run_id: "r2", followup_references: value }));
    expect(() => loadRunState(dir)).toThrow(/followup_references/);
  });
});

describe("legacy state", () => {
  it("still reads a state.json written before schema_version existed", () => {
    const dir = tmp();
    const here = path.dirname(fileURLToPath(import.meta.url));
    fs.copyFileSync(path.join(here, "fixtures", "legacy", "state-v1.json"), path.join(dir, "state.json"));
    const s = loadRunState(dir);
    expect(s.mail_layout).toBe("legacy");
    expect(s.rounds).toBe(3);
    expect(s.sessions).toEqual({ lead: "sess-1" });
    expect(s.wakes).toHaveLength(1);
  });

  it("names the field when state.json is invalid", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ run_id: "r", rounds: "three" }));
    expect(() => loadRunState(dir)).toThrow(/Run state is invalid .*rounds/);
  });
});

describe("waiting runs", () => {
  it("round-trips end_reason waiting and the ask rejection counts", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "al-rs-"));
    const s = { ...newRunState({ run_id: "r1" }), end_reason: "waiting" as const, outcome: "waiting" as const, ask_rejections: { lead: 1 } };
    saveRunState(d, s);
    const back = loadRunState(d);
    expect(back.end_reason).toBe("waiting");
    expect(back.outcome).toBe("waiting");
    expect(back.ask_rejections).toEqual({ lead: 1 });
  });
});

describe("fallback state", () => {
  it("round-trips cooldowns, the new wake and last_wake fields, and failure.tried", () => {
    const d = tmp();
    const s = {
      ...newRunState({ run_id: "r1" }),
      cooldowns: { "claude-code/": { until: "2026-10-16T10:05:00.000Z", kind: "rate_limit" as const } },
      wakes: [{ round: 1, agent: "lead", at: "t", duration_ms: 1, ok: true, handling: [], runtime: "codex" as const, model: "gpt-5", fallback_from: "claude-code", kind: undefined }],
      last_wake: { lead: { at: "t", ok: true, runtime: "codex" as const, model: "gpt-5" } },
      failure: { agent: "lead", error: "x", attempts: 2, tried: [{ runtime: "claude-code" as const, kind: "rate_limit" as const, error: "429" }, { runtime: "codex" as const, model: "gpt-5", kind: "network" as const, error: "x" }] },
    };
    saveRunState(d, s);
    const back = loadRunState(d);
    expect(back.cooldowns).toEqual(s.cooldowns);
    expect(back.wakes[0]).toMatchObject({ runtime: "codex", model: "gpt-5", fallback_from: "claude-code" });
    expect(back.last_wake.lead).toEqual({ at: "t", ok: true, runtime: "codex", model: "gpt-5" });
    expect(back.failure).toEqual(s.failure);
  });

  it("reads an older state without them", () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ run_id: "r", schema_version: 2, failure: { agent: "lead", attempts: 3 }, wakes: [{ round: 1, agent: "lead", at: "t", duration_ms: 1, ok: false, handling: [] }] }));
    const s = loadRunState(d);
    expect(s.cooldowns).toBeUndefined();
    expect(s.failure).toEqual({ agent: "lead", attempts: 3 });
    expect(s.wakes[0]!.runtime).toBeUndefined();
  });
});

describe("state.cooldowns", () => {
  it("drops malformed entries instead of failing the whole state", () => {
    const d = tmp();
    const good = { until: "2026-01-01T00:00:00.000Z", kind: "rate_limit" };
    fs.writeFileSync(
      path.join(d, "state.json"),
      JSON.stringify({ run_id: "r", cooldowns: { "claude-code/": good, "a/b": { until: 5, kind: "rate_limit" }, "c/d": { until: "x", kind: "nope" }, "e/f": "junk" } }),
    );
    expect(loadRunState(d).cooldowns).toEqual({ "claude-code/": good });
    fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ run_id: "r", cooldowns: "garbage" }));
    expect(loadRunState(d).cooldowns).toBeUndefined();
  });
});

it("preserves pending Skill deliveries across restarts and task ordering changes", () => {
  const dir = tmp();
  const state = newRunState({ run_id: "skills", project: "p" });
  recordSkillDelivery(state, "worker", ["a", "b"], [], "missing");
  saveRunState(dir, state);
  const resumed = loadRunState(dir);
  recordSkillDelivery(resumed, "worker", ["a"], ["skill:x"]);
  expect(resumed.skill_issue).toBe("missing");
  recordSkillDelivery(resumed, "worker", ["b", "a"], ["skill:x"]);
  saveRunState(dir, resumed);
  expect(loadRunState(dir).skill_issue).toBeUndefined();
  expect(loadRunState(dir).skill_delivery_issues).toBeUndefined();
});
