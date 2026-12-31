import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { hostSnapshot } from "../skills/lyceum/scripts/intent-scope.mjs";
import { assess, contractFingerprint, verify } from "../skills/lyceum/scripts/intent.mjs";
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
  expected: c.expected,
  observed: c.id === "A" ? "Email stayed visible after timeout" : "Password field was empty after timeout",
  evidence: ["timeout regression"],
  verdict: "pass",
}));
const report = {
  contractFingerprint: contractFingerprint(spec),
  checks,
  diffReview: "only login handler",
  testsPassed: true,
  reviewPassed: true,
};
it("ignores JSON key order but binds evidence to the full ordered contract", () => {
  const { criteria, ...rest } = spec;
  const reordered = { criteria: criteria.map(({ id, expected }) => ({ expected, id })), ...rest };
  expect(contractFingerprint(reordered)).toBe(report.contractFingerprint);
  for (const change of [
    { request: "Preserve email after timeout" },
    { clarifications: ["Retain email only"] },
    { assumptions: ["Same browser"] },
    { sources: ["issue 18"] },
    { allow: ["login", "test"] },
    { exclude: ["login/providers", "login/admin"] },
    { criteria: [...spec.criteria].reverse() },
  ]) {
    const result = assess({ ...spec, ...change }, report, ["login/form"]);
    expect(result.verdict).toBe("unknown");
    expect(result.results).toMatchObject([{ verdict: "unknown" }, { verdict: "unknown" }]);
  }
});
it("blocks missing fingerprints and still reports specific scope failures", () => {
  const missing = { checks, diffReview: report.diffReview };
  expect(assess(spec, missing, []).verdict).toBe("unknown");
  const restricted = { ...spec, exclude: ["login/form"] };
  for (const evidence of [missing, report]) {
    expect(assess(restricted, evidence, ["login/form"])).toMatchObject({ verdict: "fail", outside: ["login/form"] });
  }
});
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
it("requires the exact current expectation even when the ID matches", () => {
  const { expected, ...missing } = checks[1];
  for (const check of [missing, { ...missing, expected: "password masked" }, { ...missing, expected: expected + " " }]) {
    const result = assess(spec, { ...report, checks: [checks[0], check] }, []);
    expect(result.results[1].verdict).toBe("unknown");
    expect(result.verdict).toBe("unknown");
  }
});
it.each(["login/../outside", "login/./providers/oauth", "login//providers/oauth", "login/..\\outside"])(
  "fails closed for a noncanonical changed path %s",
  (path) => {
    expect(assess(spec, report, [path])).toMatchObject({ verdict: "fail", outside: [path] });
  },
);
it("keeps a pass without actual evidence unknown even with green tests and review", () => {
  for (const evidence of [new Array<string>(1), ["   "], [null]]) {
    const result = assess(spec, { ...report, checks: [checks[0], { ...checks[1], evidence }] }, ["login/form"]);
    expect(result.results[1]).toMatchObject({ verdict: "unknown", evidence: [] });
    expect(result.verdict).toBe("unknown");
  }
});
it("rejects stale evidence and detects out-of-scope changes even with Git diff filters", () => {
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

    const nested = join(dir, "nested");
    mkdirSync(nested);
    git("config", "--local", "diff.relative", "true");
    expect(verify(nested, spec, { ...report, base, head }, base, head).outside).toEqual(["outside"]);

    git("update-index", "--add", "--cacheinfo", `160000,${base},vendor`);
    git("commit", "-qm", "add outside gitlink");
    const next = git("rev-parse", "HEAD");
    git("config", "--local", "diff.ignoreSubmodules", "all");
    expect(verify(dir, spec, { ...report, base: head, head: next }, head, next)).toMatchObject({
      verdict: "fail",
      outside: ["vendor"],
    });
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

it("preserves an explicit failure among duplicate checks even with a stale fingerprint", () => {
  const duplicate = { ...checks[0], verdict: "fail" };
  for (const entries of [[...checks, duplicate], [duplicate, ...checks]]) {
    expect(assess(spec, { ...report, contractFingerprint: "stale", checks: entries }, []).verdict).toBe("fail");
  }
});

it("blocks a legacy glob exclusion in a committed diff", () => {
  const dir = mkdtempSync(join(tmpdir(), "intent-glob-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=test", ...args], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
  try {
    git("init", "-q");
    git("commit", "--allow-empty", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test/a.ts"), "");
    git("add", ".");
    git("commit", "-qm", "new");
    const head = git("rev-parse", "HEAD");
    const contract = { ...spec, allow: ["test"], exclude: ["test/**"] };
    const evidence = { ...report, base, head, contractFingerprint: contractFingerprint(contract) };
    expect(verify(dir, contract, evidence, base, head)).toMatchObject({ verdict: "fail", outside: ["test/a.ts"] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("does not fall back to a wider legacy scope on unsupported or missing rules", () => {
  for (const patch of [
    { allow: [] },
    { allow: ["**"] },
    { contract: null },
    { exclude: ["login/**bad"] },
    { exclude: ["login/{a,b}"] },
    { exclude: ["./LOGIN"] },
  ]) {
    const intent = { ...spec, ...patch };
    const evidence = { ...report, contractFingerprint: contractFingerprint(intent) };
    expect(assess(intent, evidence, ["login/a"]).verdict).toBe("fail");
  }
  for (const value of ["login/**", "login/*", "login/**/*", "./login/**/*.ts"]) {
    const intent = { ...spec, exclude: [value] };
    expect(assess(intent, report, ["login/a.ts"]).outside).toEqual(["login/a.ts"]);
  }
});

it("REQ6 accepts only an empty read-only delivery", () => {
  const intent = { ...spec, allow: [], exclude: [], contract: { version: 1, paths: [], readOnly: true } };
  const evidence = { ...report, contractFingerprint: contractFingerprint(intent) };
  expect(assess(intent, evidence, []).verdict).toBe("pass");
  expect(assess(intent, evidence, ["report.md"]).verdict).toBe("fail");
});

it("REQ6 verifies the unchanged checkout and preserves actual changed paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "readonly-intent-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args],
    { cwd: dir, encoding: "utf8" }).trim();
  const intent = { ...spec, allow: [], exclude: [], contract: { version: 1, paths: [], readOnly: true } };
  try {
    git("init", "-q", "-b", "main");
    git("commit", "-qm", "base", "--allow-empty");
    const base = git("rev-parse", "HEAD");
    let ignoredBaseline = hostSnapshot(dir);
    const check = (head: string) => verify(dir, intent, { ...report, ignoredBaseline, base, head, contractFingerprint: contractFingerprint(intent) }, base, head);
    git("remote", "add", "origin", join(dir, "local.git"));
    writeFileSync(join(dir, ".git/info/exclude"), "dist/\n");
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist/existing"), "old");
    expect(check(base).verdict).toBe("fail");
    ignoredBaseline = hostSnapshot(dir);
    expect(check(base).verdict).toBe("pass");
    writeFileSync(join(dir, "dist/existing"), "updated");
    expect(check(base).verdict).toBe("fail");
    ignoredBaseline = hostSnapshot(dir);
    rmSync(join(dir, "dist/existing"));
    expect(check(base).verdict).toBe("fail");
    ignoredBaseline = hostSnapshot(dir);
    expect(check(base).verdict).toBe("pass");
    writeFileSync(join(dir, "left.txt"), "x");
    expect(check(base).verdict).toBe("fail");
    git("add", ".");
    git("commit", "-qm", "change");
    expect(check(git("rev-parse", "HEAD"))).toMatchObject({ verdict: "fail", outside: ["left.txt"] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
