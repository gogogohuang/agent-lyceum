import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { describeVerificationEnvironment, describeVerificationExecution, type VerificationContext } from "../src/verification-environment.js";

const execution: VerificationContext = {
  primaryRuntime: "codex",
  allowances: { network: "domains", localBinding: true, unixSockets: false },
  dispatchDir: "/checkout/lead",
};

it("reports the verification context and historical result with a normalized timestamp", () => {
  const result = describeVerificationExecution({
    ...execution,
    commands: [
      { name: "tests", run: " pnpm test ", timeout_sec: 60 },
      { name: "custom", run: "TOKEN=example-secret ./verify.sh", timeout_sec: 60 },
    ],
    lastCheck: { at: "2026-12-15T09:14:00+08:00", passed: true, source: "done", commands: [] },
  });
  expect(result).toContain("primary agent runtime=codex; applied sandbox allowances: network=domains, local binding=enabled, Unix sockets=none");
  expect(result).toContain("effective test capabilities (including loopback and IPC) unprobed");
  expect(result).toContain('dispatcher runs outside the agent sandbox in "/checkout/lead"');
  expect(result).toContain("configured checks: tests (pnpm test), custom");
  expect(result).not.toContain("example-secret");
  expect(result).toContain("last dispatcher verification at 2026-12-15T01:14:00.000Z: passed (historical result)");
});

it("caps command descriptions and omits malformed history timestamps", () => {
  const commands = Array.from({ length: 9 }, (_, i) => ({
    name: i === 0 ? "x".repeat(70) : `check-${i + 1}`,
    run: i === 0 ? "npm test && echo TOKEN=example-secret" : "npm run type:check",
    timeout_sec: 30,
  }));
  const result = describeVerificationExecution({
    ...execution, commands, lastCheck: { at: "invalid time", passed: false, source: "done", commands: [] },
  });
  expect(result).toContain(`configured checks: ${"x".repeat(64)}, check-2 (npm run type:check)`);
  expect(result).toContain("check-8 (npm run type:check), …");
  expect(result).not.toMatch(/x{65}|check-9|invalid time|example-secret/);
  expect(result).toContain("last dispatcher verification: failed (historical result)");
});

it("preserves the runtime lockfile comparison for a shared node_modules directory", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verification-environment-"));
  try {
    const checkout = path.join(dir, "checkout");
    const modules = path.join(dir, "shared-dependencies");
    fs.mkdirSync(checkout);
    fs.mkdirSync(path.join(modules, ".pnpm"), { recursive: true });
    fs.writeFileSync(path.join(checkout, "package.json"), "{}");
    fs.writeFileSync(path.join(checkout, "pnpm-lock.yaml"), "fixture lock");
    fs.writeFileSync(path.join(modules, ".pnpm", "lock.yaml"), "fixture lock");
    fs.symlinkSync(modules, path.join(checkout, "node_modules"));

    expect(describeVerificationEnvironment(checkout)).toEqual({
      value: `".": pnpm-lock.yaml; node_modules present (lockfile match; resolves to ${JSON.stringify(fs.realpathSync(modules))})`,
      truncated: false,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
