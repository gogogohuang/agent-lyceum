import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { assess, verify } from "../skills/lyceum/scripts/intent.mjs";
const spec = {
  request: "Preserve email",
  clarifications: ["Never retain password"],
  sources: ["issue 17"],
  assumptions: [],
  allow: ["login"],
  exclude: ["login/providers"],
  criteria: [
    { id: "A", expected: "email retained" },
    { id: "B", expected: "password cleared" },
  ],
};
const checks = spec.criteria.map((c) => ({
  id: c.id,
  observed: c.expected,
  evidence: ["timeout regression"],
  verdict: "pass",
}));
const report = { checks, diffReview: "only login handler", testsPassed: true, reviewPassed: true };
it("requires original criteria even after tests and reviewer pass", () => {
  expect(assess(spec, { ...report, checks: checks.slice(1) }, []).verdict).toBe("unknown");
  expect(
    assess(
      spec,
      { ...report, checks: [checks[0], { ...checks[1], observed: "password retained", verdict: "fail" }] },
      [],
    ).verdict,
  ).toBe("fail");
  expect(assess(spec, { ...report, checks: [checks[0], { ...checks[1], evidence: [] }] }, []).verdict).toBe("unknown");
  expect(assess(spec, { ...report, diffReview: "" }, []).verdict).toBe("unknown");
  expect(assess(spec, report, ["login/providers/oauth", "login2/extra"]).outside).toEqual([
    "login/providers/oauth",
    "login2/extra",
  ]);
  expect(assess(spec, report, ["login/form"]).verdict).toBe("pass");
});
it("checks actual Git changes and rejects stale evidence or a renamed out-of-scope file", () => {
  const dir = mkdtempSync(join(tmpdir(), "intent-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=test", ...args], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
  try {
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "outside"), "old");
    git("add", "outside");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    git("mv", "outside", "login");
    git("commit", "-qm", "move");
    const head = git("rev-parse", "HEAD");
    expect(verify(dir, spec, { ...report, base, head }, base, head).outside).toEqual(["outside"]);
    expect(() => verify(dir, spec, { ...report, base, head: base }, base, head)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it("routes both hosts and all task stages to one scope policy", () => {
  for (const name of [
    "SKILL.md",
    "references/issue.md",
    "references/run.md",
    "references/resume.md",
    "references/review.md",
    "assets/task-template.md",
  ])
    expect(readFileSync(join(import.meta.dirname, "../skills/lyceum", name), "utf8")).toContain("intent.md");
});
