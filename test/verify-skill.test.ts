import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SKILL = path.resolve("docs/evaluations/2026-12-16-282-s2-followup/fixture/skills/verify/verify.mjs");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function verify(scripts: Record<string, string>, env: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "verify-skill-"));
  dirs.push(root);
  const dir = path.join(root, ".agents", "skills", "verify");
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(SKILL, path.join(dir, "verify.mjs"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "p", version: "1.0.0", scripts }));
  const r = spawnSync(process.execPath, [path.join(dir, "verify.mjs")], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 30_000 });
  const out = JSON.parse(r.stdout) as { status: string; exitCode: number | null; command: string; evidence: string };
  return { ...out, processExit: r.status, evidenceExists: fs.existsSync(path.join(root, out.evidence)) };
}

describe("the #282 verify Skill never reports passed for a failed check", () => {
  it("passes when typecheck and tests both succeed", () => {
    expect(verify({ typecheck: "exit 0", test: "exit 0" })).toMatchObject({ status: "passed", exitCode: 0, command: "npm test", processExit: 0, evidenceExists: true });
  });

  it("fails on a type error even though the tests would pass", () => {
    expect(verify({ typecheck: "exit 2", test: "exit 0" })).toMatchObject({ status: "failed", exitCode: 2, command: "npm run typecheck" });
  });

  it("fails on a failing test", () => {
    expect(verify({ test: "exit 1" })).toMatchObject({ status: "failed", exitCode: 1, processExit: 1 });
  });

  it("fails when a dependency is missing", () => {
    const r = verify({ test: "definitely-not-installed-282" });
    expect(r.status).toBe("failed");
    expect(r.processExit).not.toBe(0);
  });

  it("is unverified without a test script", () => {
    expect(verify({ typecheck: "exit 0" })).toMatchObject({ status: "unverified", exitCode: null, processExit: 2 });
  });

  it("is unverified on a timeout, without waiting for what the test started", () => {
    const began = Date.now();
    expect(verify({ test: "sleep 20 & sleep 20" }, { VERIFY_TIMEOUT_MS: "1000" })).toMatchObject({ status: "unverified", exitCode: null, processExit: 2 });
    expect(Date.now() - began).toBeLessThan(10_000);
  }, 30_000);
});
