import { describe, expect, it } from "vitest";
import type { ResolvedAgent } from "../src/config.js";
import { tidyAgent } from "../src/memory-tidy.js";

const reviewer = { name: "r", runtime: "codex", model: "gpt-6.2-sol", effort: "high" } as unknown as ResolvedAgent;

describe("tidyAgent", () => {
  it("without a tidy setting: keeps runtime and effort, drops the model", () => {
    expect(tidyAgent(reviewer, undefined)).toMatchObject({ runtime: "codex", model: undefined, effort: "high" });
  });
  it("a tidy setting replaces runtime and model; effort is dropped when the runtime changes", () => {
    expect(tidyAgent(reviewer, { runtime: "claude-code", model: "claude-sonnet-5-5" })).toMatchObject({ runtime: "claude-code", model: "claude-sonnet-5-5", effort: undefined });
  });
  it("an explicit tidy effort wins", () => {
    expect(tidyAgent(reviewer, { runtime: "claude-code", effort: "low" })).toMatchObject({ runtime: "claude-code", model: undefined, effort: "low" });
  });
});

describe("tidyRunProject", () => {
  it("a tidy run puts every agent on the tidy setting and drops tiers and fallback; a normal run is untouched", async () => {
    const { tidyRunProject } = await import("../src/run-session.js");
    const project = { agents: { r: { ...reviewer, tiers: ["a"], fallback: [{ runtime: "cursor", model: "x" }] } }, tidy: { runtime: "claude-code", model: "claude-sonnet-5-5" } } as never;
    expect(tidyRunProject(project, true).agents.r).toMatchObject({ runtime: "claude-code", model: "claude-sonnet-5-5", tiers: undefined, fallback: [] });
    expect(tidyRunProject(project, false)).toBe(project);
  });
});
