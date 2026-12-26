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

  describe("planned skill freshness", () => {
    const request_sha256 = "4".repeat(64);
    const entry = { id: skill.id, version: skill.version, rendered_sha256: "3".repeat(64) };
    const current: Call = { ...wake, request_sha256, skill_plan: [entry] };
    const prior: Call = { ...wake, request_sha256, call: "old/1", round: 1 };
    const conflict = { known: 1, unknown: 0, conflicts: 1, confirmedStale: 0 };
    const unknown = { known: 0, unknown: 1, conflicts: 0, confirmedStale: 0 };
    const oldDigest = skill.sent_sha256!;
    const omitted: Call = { ...wake, request_sha256, skill_renders: [oldDigest],
      sources: [{ ...skill, kind: "protocol", id: "protocol" }] };

    it("counts each distinct earlier render once with no selected skills or plan", () => {
      const other = "5".repeat(64);
      const earlier = { ...prior, sources: [skill, { ...skill, id: "skill:y", sent_sha256: other }] };
      expect(report([earlier, { ...omitted, skill_renders: [oldDigest, other, oldDigest] }]).freshness)
        .toEqual({ known: 2, unknown: 0, conflicts: 2, confirmedStale: 2 });
      expect(report([earlier, { ...omitted, skill_renders: [] }]).freshness)
        .toEqual({ ...unknown, unknown: 0 });
    });

    it("detects a previous block replacing a different selection or accompanying its fresh render", () => {
      const next = { ...skill, id: "skill:y", sent_sha256: entry.rendered_sha256 };
      const planned = { ...current, skill_plan: [{ ...entry, id: next.id }] };
      expect(report([prior, { ...planned, sources: [{ ...next, sent: "none", sent_sha256: null }],
        skill_renders: [oldDigest] }]).freshness).toEqual({ ...conflict, confirmedStale: 1 });
      expect(report([prior, { ...planned, sources: [next],
        skill_renders: [next.sent_sha256, oldDigest] }]).freshness)
        .toEqual({ ...conflict, known: 2, confirmedStale: 1 });
    });

    it("does not count a source conflict again through observed blocks", () => {
      expect(report([prior, { ...current, skill_renders: [oldDigest, oldDigest] }]).freshness)
        .toEqual({ ...conflict, confirmedStale: 1 });
    });

    it("requires complete request evidence and the exact earlier selected block, including its header", () => {
      for (const change of [
        { purpose: "review" as const }, { agent: "other" }, { round: 2 }, { incomplete: "missing" },
        { request_sha256: null }, { sources: [{ ...skill, selected: false }] },
        { sources: [{ ...skill, sent: "partial" as const }] },
        { sources: [{ ...skill, stage: "limit" as const }] },
        { sources: [{ ...skill, sent_sha256: entry.rendered_sha256 }] },
      ]) {
        expect(report([{ ...prior, ...change }, omitted]).freshness).toEqual(unknown);
      }
      expect(report([prior, { ...omitted, request_sha256: null }]).freshness).toEqual(unknown);
      expect(report([prior, { ...omitted, incomplete: "missing" }]).freshness).toEqual(unknown);
      expect(report([prior, { ...omitted, sources: [skill] }]).freshness).toEqual(unknown);
      expect(report([prior, { ...current, incomplete: "missing", skill_renders: [oldDigest] }]).freshness)
        .toEqual(unknown);
    });

    it("compares optional skills by scoped render, independently of source version", () => {
      const result = report([{ ...current, sources: [
        { ...skill, required: false, scope: "project" },
        { ...skill, kind: "protocol" },
        { ...skill, sent: "none", required: false },
      ], skill_plan: [entry, { ...entry, scope: "project", version: null, rendered_sha256: skill.sent_sha256 }] }]);
      expect(result.freshness).toEqual({ ...conflict, conflicts: 0 });
      expect(result.skills).toEqual([]);
    });

    it("keeps missing or ambiguous evidence and partial renders unknown", () => {
      for (const change of [
        { skill_plan: [] }, { skill_plan: [{ ...entry, scope: "other" }] },
        { skill_plan: [entry, { ...entry, rendered_sha256: skill.sent_sha256 }] },
        { skill_plan: [{ ...entry, rendered_sha256: null }] },
        { request_sha256: null }, { sources: [{ ...skill, sent_sha256: null }] },
        { sources: [{ ...skill, sent: "partial" as const }] },
      ]) {
        expect(report([prior, { ...current, ...change }]).freshness).toEqual(unknown);
      }
    });

    it("confirms a conflict as stale only with the same agent's earlier full request digest", () => {
      expect(report([current]).freshness).toEqual(conflict);
      expect(report([prior, current]).freshness).toEqual({ ...conflict, confirmedStale: 1 });
      for (const change of [
        { agent: "other" }, { round: 2 }, { round: 3 }, { request_sha256: null },
        { sources: [{ ...skill, id: "skill:y" }] },
        { sources: [{ ...skill, sent: "partial" as const }] },
        { sources: [{ ...skill, sent_sha256: entry.rendered_sha256 }] },
      ]) {
        expect(report([{ ...prior, ...change }, current]).freshness).toEqual(conflict);
      }
    });
  });
});

it("AC57 separates partial handoff notes and missing checkpoint from required Skill gaps", () => {
  const note = { ...skill, kind: "handoff", id: "handoff:MEMORY.md", required: false, sent: "partial" as const, stage: "limit" as const };
  const checkpoint = { ...skill, kind: "handoff", id: "handoff:checkpoint", sent: "none" as const, sent_sha256: null };
  const result = report([{ ...wake, sources: [skill, note, checkpoint] }]);
  expect(result.gaps).toBe(0);
  expect(result.handoffs).toMatchObject([
    { call: "a/1", id: note.id, sent: "partial", stage: "limit", required: false },
    { call: "a/1", id: checkpoint.id, sent: "none", required: true },
  ]);
});
