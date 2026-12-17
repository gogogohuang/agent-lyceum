import { describe, expect, it } from "vitest";
import { stageLogger } from "../src/stage-log.js";

describe("stageLogger", () => {
  it("adds schema_version and stage to every event", () => {
    const seen: [string, Record<string, unknown>][] = [];
    const s = stageLogger((e, d) => seen.push([e, d ?? {}]));
    s.start("review", { round: 1 });
    s.end("review", { verdict: "pass" });
    expect(seen).toEqual([
      ["stage-start", { schema_version: 1, stage: "review", round: 1 }],
      ["stage-end", { schema_version: 1, stage: "review", verdict: "pass" }],
    ]);
  });
  it("does not let the data override the stage or the schema version", () => {
    const seen: Record<string, unknown>[] = [];
    stageLogger((_e, d) => seen.push(d ?? {})).start("fix", { stage: "x", schema_version: 9 });
    expect(seen[0]).toMatchObject({ stage: "fix", schema_version: 1 });
  });
});
