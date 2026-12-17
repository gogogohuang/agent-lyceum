import { describe, expect, it } from "vitest";
import { ProjectConfig } from "../src/schema.js";

const base = { dir: "/tmp/p", team: { lead: "frontend" } };

describe("solo.pipeline config", () => {
  it("is optional", () => {
    expect(ProjectConfig.parse(base).solo).toBeUndefined();
  });
  it("accepts enabled and max_review_rounds up to 2", () => {
    const p = ProjectConfig.parse({ ...base, solo: { pipeline: { enabled: true, max_review_rounds: 2 } } });
    expect(p.solo?.pipeline?.enabled).toBe(true);
  });
  it("accepts a reviewer and rejects an empty one", () => {
    expect(ProjectConfig.parse({ ...base, solo: { pipeline: { enabled: true, reviewer: "frontend-reviewer" } } }).solo?.pipeline?.reviewer).toBe(
      "frontend-reviewer",
    );
    expect(() => ProjectConfig.parse({ ...base, solo: { pipeline: { reviewer: "" } } })).toThrow();
  });
  it("rejects more than 2 rounds and unknown keys", () => {
    expect(() => ProjectConfig.parse({ ...base, solo: { pipeline: { max_review_rounds: 3 } } })).toThrow();
    expect(() => ProjectConfig.parse({ ...base, solo: { pipeline: { nope: 1 } } })).toThrow();
  });
});

it("accepts only common agent runtime settings", () => {
  const config = (common_agent: unknown) => ProjectConfig.parse({ ...base, solo: { pipeline: { common_agent } } });
  expect(config({ runtime: "codex", model: "gpt-5", effort: "low" }).solo?.pipeline?.common_agent?.effort).toBe("low");
  expect(() => config({ sandbox: {} })).toThrow();
});
