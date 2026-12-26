import { describe, expect, it } from "vitest";
import { rotationDelivery } from "../src/rotation-delivery.js";

type History = Parameters<typeof rotationDelivery>[0];
type Call = Parameters<typeof rotationDelivery>[1]["rows"][number];
const meta = { agent: "dev", round: 2, runtime: "codex" };
const prefix = { call: "a/1", bytes: 10, version: 1, sha256: "0".repeat(64) };
const rotation = { ...meta, phase: "rotation", completed: true, attempt: "a", calls: 1, prefixes: [prefix] };
const skill: Call["sources"][number] = {
  id: "skill:x", kind: "skill", required: true, selected: true, sent: "full",
  version: "1".repeat(64), sent_sha256: "2".repeat(64),
};
const wake: Call = { ...meta, purpose: "wake", call: "a/1", sources: [skill] };
function report(rows: Call[], timeline: History["timeline"] = [rotation]) {
  return rotationDelivery({ timeline, observedRotations: 1, incomplete: false }, { rows, unreadable: 0 });
}

describe("rotationDelivery", () => {
  it("uses actual required skill delivery and omits free-form diagnostics", () => {
    const result = report([{ ...wake, incomplete: "private", sources: [
      skill,
      { ...skill, id: "skill:y", sent: "partial", stage: "limit", reason: "private" },
      { ...skill, id: "skill:z", selected: false, sent: "none", version: null },
      { ...skill, id: "skill:w", sent: "unknown" },
      { ...skill, required: false, sent: "none" },
      { ...skill, kind: "protocol", sent: "none" },
    ] }]);
    expect(result).toEqual({
      rotations: 1, linked: 1, gaps: 2,
      skills: [
        { call: "a/1", agent: "dev", runtime: "codex", id: skill.id, sent: "full", version: skill.version },
        { call: "a/1", agent: "dev", runtime: "codex", id: "skill:y", sent: "partial", version: skill.version, stage: "limit" },
        { call: "a/1", agent: "dev", runtime: "codex", id: "skill:z", sent: "none", version: null },
        { call: "a/1", agent: "dev", runtime: "codex", id: "skill:w", sent: "unknown", version: skill.version },
      ],
      unknown: { "incomplete sources": 1, "unknown delivery": 1, "unknown version": 1 },
    });
  });

  it("does not substitute a resume or infer a rotation from a matching call", () => {
    for (const phase of ["resume", "post_rotation", "unknown"]) {
      expect(report([wake], [{ ...rotation, phase }])).toMatchObject({
        linked: 0, skills: [], unknown: { "unverified rotation": 1 },
      });
    }
  });

  it("rejects missing, ambiguous and conflicting evidence", () => {
    expect(report([]).unknown).toEqual({ "missing linkage": 1 });
    expect(report([wake], [{ ...rotation, prefixes: [] }]).linked).toBe(0);
    expect(report([wake, wake]).unknown).toEqual({ "ambiguous linkage": 1 });
    expect(report([wake, { ...wake, call: "a/2" }]).linked).toBe(0);
    expect(report([wake], [{ ...rotation, calls: 2 }]).linked).toBe(0);
    for (const change of [{ agent: "other" }, { round: 3 }, { runtime: "claude" }, { purpose: "review" as const }]) {
      expect(report([{ ...wake, ...change }]).unknown).toEqual({ "conflicting linkage": 1 });
    }
  });

  it("keeps both observed versions without treating a change as a gap", () => {
    const next = { ...rotation, attempt: "b", prefixes: [{ ...prefix, call: "b/1" }] };
    const version = "3".repeat(64);
    const result = rotationDelivery(
      { timeline: [rotation, next], observedRotations: 2, incomplete: false },
      { rows: [{ ...wake, call: "b/1", sources: [{ ...skill, version }] }, wake], unreadable: 0 },
    );
    expect(result.skills.map(s => s.version)).toEqual([skill.version, version]);
    expect(result.gaps).toBe(0);
    expect(result.unknown).toEqual({});
  });
});
