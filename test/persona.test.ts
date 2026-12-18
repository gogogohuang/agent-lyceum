import { describe, expect, it } from "vitest";
import { extractPaths, globToRegExp, parsePersonaMeta, scorePersonas, selectPersona } from "../src/persona.js";

describe("globToRegExp", () => {
  it("matches ** across directories and * within one", () => {
    expect(globToRegExp("src/components/**").test("src/components/a/b.tsx")).toBe(true);
    expect(globToRegExp("**/*.tsx").test("b.tsx")).toBe(true);
    expect(globToRegExp("**/*.tsx").test("a/b.tsx")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
  });
});

describe("parsePersonaMeta", () => {
  it("defaults missing keys and rejects unknown ones", () => {
    expect(parsePersonaMeta("scope: ['a/**']")).toEqual({ scope: ["a/**"], keywords: [], skills: [] });
    expect(() => parsePersonaMeta("nope: 1")).toThrow();
  });
});

describe("extractPaths", () => {
  it("finds path-like tokens", () => {
    expect(extractPaths("fix src/components/Foo.tsx and README.md please")).toEqual(["src/components/Foo.tsx", "README.md"]);
  });
});

const frontend = { name: "frontend", meta: { scope: ["src/components/**", "**/*.tsx"], keywords: ["rsuite", "lint"] }, memory: 0 };
const backend = { name: "backend", meta: { scope: ["api/**"], keywords: ["endpoint"] }, memory: 0 };

describe("persona scoring", () => {
  it("selects the persona whose scope and keywords match the task", () => {
    const s = scorePersonas("Replace the rsuite Button in src/components/A.tsx", [frontend, backend]);
    expect(s[0]).toMatchObject({ name: "frontend", scope: 1, keywords: 0.5 });
    expect(selectPersona(s)).toBe("frontend");
  });
  it("selects nobody for a task with no signal (the story-point estimate case)", () => {
    const s = scorePersonas("Estimate story points for LT-29210", [frontend, backend]);
    expect(selectPersona(s)).toBeUndefined();
  });
  it("selects nobody when two personas are too close", () => {
    const a = { name: "a", meta: { scope: ["x/**"], keywords: [] }, memory: 0 };
    const b = { name: "b", meta: { scope: ["x/**"], keywords: [] }, memory: 0 };
    expect(selectPersona(scorePersonas("edit x/y.ts", [a, b]))).toBeUndefined();
  });
  it("accepts an exact 0.1 lead despite rounding, but not a smaller lead", () => {
    const paths = ["src/api/a.ts", "src/api/a.test.ts"];
    const scores = scorePersonas(paths.join(" "), [
      { name: "frontend", meta: { scope: ["src/**"], keywords: [], skills: [] }, memory: 0 },
      { name: "testing", meta: { scope: ["src/**/*.test.*"], keywords: ["test", ".spec."], skills: [] }, memory: 0 },
    ], paths);
    expect(scores.map(s => s.total)).toEqual([0.5, 0.4]);
    expect(selectPersona(scores)).toBe("frontend");
    expect(selectPersona(scores, { margin: 0.100001 })).toBeUndefined();
  });
  it("lets memory hits carry a persona without metadata", () => {
    const s = scorePersonas("whatever", [{ name: "m", memory: 1 }, { name: "n", memory: 0 }]);
    expect(s.find((x) => x.name === "m")?.total).toBeCloseTo(0.2);
    expect(selectPersona(s)).toBeUndefined(); // 0.2 is under the 0.35 threshold
  });
  it("scores a persona with no meta and no memory as 0", () => {
    const [s] = scorePersonas("edit src/a.ts", [{ name: "bare", memory: 0 }]);
    expect(s).toEqual({ name: "bare", scope: 0, keywords: 0, memory: 0, total: 0 });
  });
  it("selects nobody from an empty candidate list", () => {
    expect(selectPersona([])).toBeUndefined();
  });
});
