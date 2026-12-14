/**
 * #246 S2/S3 — provider fact fixtures: facts match a fixed environment and
 * unavailable/ambiguous are never presented as resolved. Fake runner only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  resolveConfiguredProviders,
  type ContextFact,
  type ContextGitResult,
  type ContextGitRunner,
} from "../src/context-resolve.js";
import {
  DIR_PLACEHOLDER,
  PROVIDER_CASES,
  PROVIDER_FIXTURE_VERSION,
  type ProviderCase,
} from "./context-quality/provider-fixtures.js";

const NOW = new Date("2026-01-01T00:00:00.000Z");
const ALLOWED_GIT = new Set(["rev-parse", "remote"]);
const FORBIDDEN_GIT = ["fetch", "ls-remote", "pull", "clone", "push"];

let root: string;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ctx-quality-provider-"));
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function caseDir(c: ProviderCase): string {
  const dir = path.join(root, c.id);
  if (c.dir === "create") {
    fs.mkdirSync(dir, { recursive: true });
    for (const [rel, content] of Object.entries(c.files ?? {})) fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

function run(c: ProviderCase) {
  const dir = caseDir(c);
  const calls: string[][] = [];
  const runner: ContextGitRunner = (_cwd, args) => {
    calls.push([...args]);
    return c.git[args.join(" ")] ?? ({ ok: false } satisfies ContextGitResult);
  };
  const facts = resolveConfiguredProviders(c.providers, dir, runner, () => NOW, undefined, c.workspace).map((r) => r.fact);
  return { dir, calls, facts };
}

const norm = (v: string | undefined, dir: string) => v?.split(dir).join(DIR_PLACEHOLDER);

function summarize(c: ProviderCase, facts: ContextFact[], dir: string) {
  let matched = 0;
  const providers = c.providers.map((p) => {
    const fact = facts.find((f) => f.provider === p)!;
    const exp = c.expected[p]!;
    const actualValue = norm(fact.value, dir);
    const match =
      fact.status === exp.status && fact.reason === exp.reason && actualValue === exp.value;
    if (match) matched++;
    return {
      provider: p,
      expected: { status: exp.status, reason: exp.reason ?? null, value: exp.value ?? null },
      actual: { status: fact.status, reason: fact.reason ?? null, value: actualValue ?? null },
      match,
    };
  });
  const settings = {
    providers: c.providers,
    directory: c.dir,
    files: c.files ?? {},
    workspace: c.workspace,
  };
  return { id: c.id, settings, providers, matched, total: providers.length };
}

describe("provider fixtures", () => {
  it("has the expected sub-case shape", () => {
    expect(PROVIDER_CASES.length).toBeGreaterThanOrEqual(8);
    expect(new Set(PROVIDER_CASES.map((c) => c.id)).size).toBe(PROVIDER_CASES.length);
    const covered = new Set(PROVIDER_CASES.flatMap((c) => c.providers));
    expect([...covered].sort()).toEqual(["repository", "verification_environment", "workspace"]);
  });

  for (const c of PROVIDER_CASES) {
    it(`${c.id}: facts match the fixture`, () => {
      const { dir, calls, facts } = run(c);
      expect(facts.map((f) => f.provider)).toEqual(c.providers);
      for (const fact of facts) {
        const exp = c.expected[fact.provider]!;
        expect(fact.status).toBe(exp.status);
        expect(fact.reason).toBe(exp.reason);
        if (exp.status === "resolved") {
          expect(norm(fact.value, dir)).toBe(exp.value);
        } else {
          // unavailable/ambiguous must never look resolved
          expect(exp.value).toBeUndefined();
          expect(fact.status).not.toBe("resolved");
          expect(fact.value).toBeUndefined();
        }
        expect(fact.observedAt).toBe(NOW.toISOString());
      }
      // only local, read-only git subcommands
      for (const args of calls) {
        expect(ALLOWED_GIT.has(args[0]!)).toBe(true);
        for (const bad of FORBIDDEN_GIT) expect(args).not.toContain(bad);
      }
      if (c.providers.includes("verification_environment") && c.providers.length === 1) expect(calls).toEqual([]);
    });

    it(`${c.id}: two runs with a fixed now are identical`, () => {
      const a = run(c);
      const b = run(c);
      expect(a.facts).toEqual(b.facts);
      expect(a.calls).toEqual(b.calls);
    });
  }

  it("never leaks credentials from a remote into any fact", () => {
    const c = PROVIDER_CASES.find((x) => x.id === "repository-normal-userinfo-stripped")!;
    expect(JSON.stringify(run(c).facts)).not.toContain("s3cret-token");
  });

  it("matches the committed baseline report", async () => {
    const cases = PROVIDER_CASES.map((c) => {
      const { dir, facts } = run(c);
      return summarize(c, facts, dir);
    });
    const matched = cases.reduce((n, c) => n + c.matched, 0);
    const total = cases.reduce((n, c) => n + c.total, 0);
    const report = {
      fixtureVersion: PROVIDER_FIXTURE_VERSION,
      settings: { now: NOW.toISOString() },
      cases,
      aggregate: { cases: total, matched, mismatched: total - matched },
    };
    expect(report.aggregate.mismatched).toBe(0);
    expect(report).toHaveProperty("settings.now", "2026-01-01T00:00:00.000Z");
    expect(cases.find((c) => c.id === "workspace-normal")).toHaveProperty("settings", {
      providers: ["workspace"],
      directory: "create",
      files: {},
      workspace: { projectDir: "/fixture/project", readOnly: false },
    });
    expect(cases.find((c) => c.id === "verification-environment-normal")).toHaveProperty("settings", {
      providers: ["verification_environment"],
      directory: "create",
      files: { "package.json": "{}", "pnpm-lock.yaml": "lockfileVersion: 9\n" },
    });
    expect(cases.find((c) => c.id === "verification-environment-missing-dir")).toHaveProperty("settings", {
      providers: ["verification_environment"],
      directory: "absent",
      files: {},
    });
    const json = `${JSON.stringify(report, null, 2)}\n`;
    expect(json).not.toContain(root);
    await expect(json).toMatchFileSnapshot("./context-quality/__baseline__/provider.json");
  });
});
