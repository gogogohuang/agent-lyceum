import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import childProcess from "node:child_process";
import net from "node:net";
import { expect, it, vi } from "vitest";
import { scanVerificationEnvironment, describeVerificationEnvironment, describeVerificationExecution, type VerificationContext } from "../src/verification-environment.js";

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

function scanFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-"));
  const put = (name: string, text: string) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o755 });
  };
  const scan = () => scanVerificationEnvironment(root, ["npm run check"]);
  return { root, put, scan, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

it("finds the seventh package and reports directory truncation independently of the text cap", () => {
  const { root, put, scan, cleanup } = scanFixture();
  try {
    for (let i = 1; i <= 6; i++) put(`packages/p${i}/package.json`, "{}");
    put("packages/p7/package.json", JSON.stringify({ devDependencies: { eslint: "*" }, scripts: { check: "eslint ." } }));
    expect(describeVerificationEnvironment(root).truncated).toBe(true);
    expect(scan()).toContainEqual(expect.objectContaining({ packagePath: "packages/p7", status: "missing", reason: expect.stringContaining("eslint") }));
    for (let i = 0; i < 129; i++) fs.mkdirSync(path.join(root, `d${i}`));
    expect(scan()).toContainEqual({ status: "unknown", packagePath: ".", reason: "directory scan truncated" });
  } finally {
    cleanup();
  }
});

it("resolves a hoisted executable in shared modules without exposing the target", () => {
  const { root, put, scan, cleanup } = scanFixture();
  const shared = scanFixture();
  try {
    put("apps/web/package.json", JSON.stringify({ devDependencies: { typescript: "*" }, scripts: { check: "tsc -p x" } }));
    put("pnpm-lock.yaml", "same");
    shared.put(".pnpm/lock.yaml", "same");
    shared.put("typescript/package.json", "{}");
    shared.put(".bin/tsc", "#!/bin/sh\nexit 1");
    fs.symlinkSync(shared.root, path.join(root, "node_modules"));
    expect(scan()).toEqual([{ packagePath: "apps/web", status: "available", reason: expect.any(String) }]);
    fs.chmodSync(path.join(shared.root, ".bin/tsc"), 0o644);
    const findings = scan();
    expect(findings).toContainEqual(expect.objectContaining({ status: "missing", installDir: "." }));
    expect(JSON.stringify(findings)).not.toContain(shared.root);
    expect(JSON.stringify(findings)).not.toContain(root);
  } finally {
    cleanup();
    shared.cleanup();
  }
});

it("keeps unavailable lock evidence unknown even with a working executable", () => {
  const { put, scan, cleanup } = scanFixture();
  try {
    put("package.json", JSON.stringify({ scripts: { check: "tsc -p x" } }));
    put("node_modules/.bin/tsc", "fixture");
    put("pnpm-lock.yaml", "expected");
    expect(scan()).toEqual([{ packagePath: ".", status: "unknown", reason: "lockfile match unknown" }]);
    put("node_modules/.pnpm/lock.yaml", "x".repeat(4 * 1024 * 1024 + 1));
    expect(scan().map(f => f.status)).toEqual(["unknown"]);
  } finally {
    cleanup();
  }
});

it("does not write, launch project code, connect or echo shell arguments", () => {
  const { root, put, scan, cleanup } = scanFixture();
  try {
    put("pnpm-lock.yaml", "same");
    put("node_modules/.pnpm/lock.yaml", "same");
    put("package.json", JSON.stringify({ scripts: { check: `tsc && touch ${root}/marker` } }));
    const calls = [
      vi.spyOn(childProcess, "spawnSync"), vi.spyOn(childProcess, "execFileSync"),
      vi.spyOn(childProcess, "execSync"), vi.spyOn(childProcess, "spawn"),
      vi.spyOn(net.Socket.prototype, "connect"), vi.spyOn(globalThis, "fetch"),
      vi.spyOn(fs, "writeFileSync"), vi.spyOn(fs, "mkdirSync"),
    ];
    const findings = scan();
    for (const call of calls) expect(call).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, "marker"))).toBe(false);
    expect(findings).toEqual([{ packagePath: ".", status: "unknown", reason: "cannot confirm verification script" }]);
  } finally {
    vi.restoreAllMocks();
    cleanup();
  }
});

it("finds npm bins above a registered subdirectory and keeps the parent path private", () => {
  const { root, put, cleanup } = scanFixture();
  try {
    put("web/package.json", JSON.stringify({ scripts: { check: "eslint ." } }));
    put("node_modules/.bin/eslint", "fixture");
    const findings = scanVerificationEnvironment(path.join(root, "web"), ["npm run check"]);
    expect(findings).toEqual([{ packagePath: ".", status: "unknown", reason: "lockfile match unknown" }]);
    expect(JSON.stringify(findings)).not.toContain(root);
  } finally {
    cleanup();
  }
});

it("detects missing web react despite a matching pnpm lock and accepts hoisting", () => {
  const { root, put, cleanup } = scanFixture();
  try {
    put("web/package.json", JSON.stringify({ dependencies: { react: "*" } }));
    put("web/pnpm-lock.yaml", "same");
    put("web/node_modules/.pnpm/lock.yaml", "same");
    const inspect = () => scanVerificationEnvironment(root, ["npm test"]);
    expect(inspect()).toEqual([{ packagePath: "web", installDir: "web", status: "missing", reason: expect.stringContaining("react") }]);
    put("node_modules/react/package.json", "{}");
    expect(inspect()).toEqual([{ packagePath: "web", status: "available", reason: expect.any(String) }]);
  } finally {
    cleanup();
  }
});

it("keeps unsafe dependency names unknown and skips optional overrides", () => {
  const { root, put, scan, cleanup } = scanFixture();
  try {
    put("package.json", JSON.stringify({
      dependencies: { [root]: "*", extra: "*" },
      optionalDependencies: { extra: "*" },
      scripts: { check: "eslint ." },
    }));
    put("node_modules/.bin/eslint", "fixture");
    put("pnpm-lock.yaml", "same");
    put("node_modules/.pnpm/lock.yaml", "same");
    expect(scan()).toEqual([{ packagePath: ".", status: "unknown", reason: "cannot confirm dependency name" }]);
  } finally {
    cleanup();
  }
});

it("keeps malformed dependency lists unknown", () => {
  const { put, scan, cleanup } = scanFixture();
  try {
    put("package.json", JSON.stringify({ dependencies: ["react"], scripts: { check: "eslint ." } }));
    put("node_modules/.bin/eslint", "fixture");
    put("pnpm-lock.yaml", "same");
    put("node_modules/.pnpm/lock.yaml", "same");
    expect(scan().map(item => item.status)).toEqual(["unknown"]);
  } finally {
    cleanup();
  }
});

it.each(["cargo test", "go test ./...", "pytest", "docker version", "custom-tool check"])(
  "keeps a possible PATH command unknown without node_modules: %s", command => {
    const { root, put, cleanup } = scanFixture();
    try {
      put("package.json", "{}");
      const findings = scanVerificationEnvironment(root, [command]);
      expect(findings.every(item => item.status === "unknown")).toBe(true);
      expect(findings.some(item => item.reason.includes("PATH"))).toBe(true);
    } finally {
      cleanup();
    }
  },
);

it("keeps PATH scripts unknown even with matching lock evidence", () => {
  const { put, scan, cleanup } = scanFixture();
  try {
    put("package.json", JSON.stringify({ scripts: { check: "rm -f output" } }));
    put("pnpm-lock.yaml", "same");
    put("node_modules/.pnpm/lock.yaml", "same");
    expect(scan()).toEqual([{ packagePath: ".", status: "unknown", reason: expect.stringContaining("PATH") }]);
  } finally {
    cleanup();
  }
});

it("reports Plug'n'Play packages and their workspace children as unknown", () => {
  const { put, scan, cleanup } = scanFixture();
  try {
    put(".pnp.cjs", "throw new Error('must not load')");
    put("package.json", JSON.stringify({ devDependencies: { typescript: "*" }, scripts: { check: "tsc" } }));
    put("packages/ui/package.json", JSON.stringify({ dependencies: { react: "*" } }));
    expect(scan()).toEqual([".", "packages/ui"].map(packagePath => ({
      packagePath, status: "unknown", reason: expect.stringContaining("Plug'n'Play"),
    })));
  } finally {
    cleanup();
  }
});

it("distinguishes a PATH tool from a same-name package that declares a binary", () => {
  const { put, scan, cleanup } = scanFixture();
  try {
    put("package.json", JSON.stringify({ dependencies: { docker: "*" }, scripts: { check: "docker version" } }));
    put("pnpm-lock.yaml", "same");
    put("node_modules/.pnpm/lock.yaml", "same");
    put("node_modules/docker/package.json", "{}");
    expect(scan().map(item => item.status)).toEqual(["unknown"]);
    put("node_modules/docker/package.json", JSON.stringify({ bin: { docker: "cli.js" } }));
    expect(scan()).toContainEqual(expect.objectContaining({ status: "missing", reason: expect.stringContaining(".bin/docker") }));
  } finally {
    cleanup();
  }
});

it.each([["tsc", "typescript"], ["eslint", "eslint"]])("requires provider evidence for %s", (tool, provider) => {
  const { put, scan, cleanup } = scanFixture();
  try {
    put("web/package.json", JSON.stringify({ scripts: { check: tool === "tsc" ? "tsc -p x" : "eslint ." } }));
    const findings = scan();
    expect(findings.every(item => item.status === "unknown")).toBe(true);
    expect(findings.some(item => item.reason.includes("PATH"))).toBe(true);
    const missing = expect.objectContaining({ packagePath: "web", status: "missing", reason: expect.stringContaining(".bin/" + tool) });
    put("package.json", JSON.stringify({ devDependencies: { [provider]: "*" } }));
    expect(scan()).toContainEqual(missing);
    put("package.json", "{}");
    put(`node_modules/${provider}/package.json`, "{}");
    expect(scan()).toContainEqual(missing);
  } finally {
    cleanup();
  }
});

it.each([
  ["./scripts/setup.sh && npm test"], ["bash scripts/setup.sh && npm test"],
  ["make test-deps && npm test"], ["make test && npm test"], ["make deps && npm test"], ["node scripts/install.js && npm test"],
  ["cp -r ../shared/node_modules . && npm test"], ["mv ../node_modules . && npm test"],
  ["eval 'npm ci' && npm test"], ["custom-bootstrap", "npm test"],
  ["npm ic && npm test"], ["npm ins && npm test"], ["npm inst && npm test"], ["npm instal && npm test"],
  ["npm exec -- pnpm install && npm test"], ["pnpm dlx pnpm@9 install && pnpm test"],
  ["yarn workspaces focus && yarn test"], ["npm custom-action && npm test"],
  ["sudo npm ci && npm test"], ["timeout 60 npm ci && npm test"],
  ["/usr/local/bin/npm ci && npm test"], ["npx pnpm install && pnpm test"],
  ["npx -y pnpm@9 install && pnpm test"], ["bash -c 'npm ci' && npm test"],
  ["npm \\\nci && npm test"], ["custom-runner --flag npm ci && npm test"],
  ["ln -sfn -t . ../shared/node_modules && npm test"],
  ["ln -s --target-directory . ../shared/node_modules && npm test"],
  ["ln -s --target-directory=. ../shared/node_modules && npm test"],
  ["ln -s $(pwd)/../shared/node_modules . && npm test"],
  ["npm in && npm test"], ["npm update && npm test"], ["npm install-test && npm test"],
  ["npm cit && npm test"], ["pnpm up && pnpm test"], ["pnpm update && pnpm test"],
  ["yarn > install.log && yarn test"], ["yarn 2>&1 && yarn test"],
  ["test -d node_modules || npm ci; npm test"],
  ["if [ ! -d node_modules ]; then npm ci; fi; npm test"],
  ["ln -s ../shared/node_modules . && npm test"], ["ln -sfn ../shared/node_modules ./ && npm test"],
  ["ln -s ../shared/node_modules && npm test"], ["yarn --network-timeout 100000 && yarn test"],
  ["pnpm --store-dir /x install && pnpm test"], ["pnpm --reporter append-only install && pnpm test"],
  ["npm --fetch-timeout 1000 ci && npm test"], ["env -u FOO npm ci && npm test"],
  ["corepack pnpm@9 install && pnpm test"], ["time npm ci && npm test"],
  ["npm --silent ci && npm test"], ["pnpm -r install && pnpm test"], ["pnpm -w install && pnpm test"],
  ["npm clean-install && npm test"], ["env CI=1 npm ci && npm test"],
  ["corepack pnpm install && pnpm test"], ["test -d node_modules || ln -s ../shared node_modules; npm test"],
  ["rm -rf node_modules && npm ci && npm test"],
  ["corepack enable && pnpm install --frozen-lockfile && pnpm test"],
  ["set -e; npm ci; npm test"], ["node -v && npm ci && npm test"],
  ["CI=1 npm ci", "npm test"], ["yarn", "yarn test"], ["yarn --frozen-lockfile && yarn test"],
  ["custom-bootstrap", "npm ci", "npm test"],
  ["npm ci", "npm test"], ["npm ci && npm test"], ["ln -sfn /private/shared node_modules && pnpm run check"],
  ["pnpm install --frozen-lockfile", "npm run check"], ["cargo test"],
])("does not block on unrelated or pre-setup state for %s", (...commands) => {
  const { root, put, cleanup } = scanFixture();
  try {
    put("package.json", JSON.stringify({ dependencies: { typescript: "*" }, scripts: { check: "tsc", test: "tsc" } }));
    put("pnpm-lock.yaml", "new");
    put("node_modules/.pnpm/lock.yaml", "old");
    const findings = scanVerificationEnvironment(root, commands);
    expect(findings.map(item => item.status)).toEqual(["unknown"]);
    expect(JSON.stringify(findings)).not.toContain("/private");
  } finally {
    cleanup();
  }
});

it.each([
  ["git status && npm test"], ["test -d . && npm test"], ["npm --version && npm test"],
  ["npm ls && npm test"], ["npm test && make deps"], ["npm ic --prefix web && npm test"],
  ["cp -r ../shared/node_modules web && npm test"], ["mv ../node_modules web && npm test"],
  ["sudo echo npm ci && npm test"], ["printf %s npm ci && npm test"],
  ["logger 'npm ci' && npm test"], ["bash -c 'echo npm ci' && npm test"],
  ["npm test && sudo npm ci"], ["timeout 60 npm test && npm ci"],
  ["sudo npm ci --prefix web && npm test"], ["ln -s -t web ../shared/node_modules && npm test"],
  ["ln -s ../shared/other . && npm test"], ["time echo npm ci && npm test"],
  ["npm test && ln -s ../shared/node_modules ."], ["npm test && env -u FOO npm ci"],
  ["printf '%s' 'then npm ci; npm test' && npm test"], ["npm test -- npm ci"],
  ["echo 'npm ci' && npm test"], ["npm test || npm ci"], ["env CI=1 npm --silent test && npm ci"],
  ["npm test", "npm ci"], ["npm test && npm ci"], ["cargo test", "npm test"], ["echo npm ci && npm test"]])(
  "keeps missing dependencies before setup for %s", (...commands) => {
    const { root, put, cleanup } = scanFixture();
    try {
      put("package.json", JSON.stringify({ dependencies: { react: "*" } }));
      expect(scanVerificationEnvironment(root, commands).some(item => item.status === "missing")).toBe(true);
    } finally {
      cleanup();
    }
  },
);

it("does not infer workspace membership from an ancestor lock", () => {
  const { put, scan, cleanup } = scanFixture();
  try {
    put("package.json", "{}");
    put("pnpm-lock.yaml", "root");
    put("web/package.json", JSON.stringify({ dependencies: { react: "*" } }));
    expect(scan()).toContainEqual(expect.objectContaining({ packagePath: "web", status: "missing", installDir: "web" }));
  } finally {
    cleanup();
  }
});

it("limits setup to the selected directory and keeps earlier consumers", () => {
  const { root, put, cleanup } = scanFixture();
  try {
    const data = JSON.stringify({ dependencies: { react: "*" } });
    put("package.json", data);
    put("web/package.json", data);
    const missing = (commands: string[]) => scanVerificationEnvironment(root, commands)
      .filter(item => item.status === "missing").map(item => item.packagePath);
    for (const setup of ["ln -s ../shared/node_modules web", "npm --fetch-timeout 1000 ci --prefix web", "npm --prefix web ci", "npm ci --prefix web", "npm --prefix=web ci", "npm ci --prefix=web"]) {
      expect.soft(missing([setup + " && npm test"]), setup).toEqual(["."]);
    }
    expect(missing(["npm --prefix web test", "npm ci"])).toEqual(["web"]);
    expect(missing(["npm ci", "npm test"])).toEqual([]);
    put("package.json", JSON.stringify({ dependencies: { react: "*" }, scripts: { bootstrap: "npm ci" } }));
    expect(missing(["npm run bootstrap && npm test"])).toEqual([]);
    expect(missing(["(cd web && npm ci) && npm test"])).toEqual(["."]);
    put("web/package.json", JSON.stringify({ scripts: { bootstrap: "cd .. && npm ci" } }));
    expect(missing(["npm --prefix web run bootstrap && npm test"])).toEqual([]);
  } finally {
    cleanup();
  }
});

it.each(["test -d node_modules || env CI=1 npm --silent ci; npm test", "npm ci && npm test", "node -v && CI=1 npm ci && npm test"])(
  "warns for setup inside a verification script without executing it: %s", check => {
    const { put, scan, cleanup } = scanFixture();
    try {
      put("package.json", JSON.stringify({ dependencies: { react: "*" }, scripts: { check } }));
      expect(scan().map(item => item.status)).toEqual(["unknown"]);
    } finally {
      cleanup();
    }
  },
);

it("keeps complex verification commands unknown and ignores quoted setup text", () => {
  const { root, put, cleanup } = scanFixture();
  try {
    put("package.json", JSON.stringify({ dependencies: { typescript: "*" } }));
    put("node_modules/typescript/package.json", "{}");
    put("pnpm-lock.yaml", "same");
    put("node_modules/.pnpm/lock.yaml", "same");
    expect(scanVerificationEnvironment(root, ["tsc && echo ok"]).map(item => item.status)).toEqual(["unknown"]);
    put("package.json", JSON.stringify({ dependencies: { react: "*" } }));
    expect(scanVerificationEnvironment(root, ["echo 'x && npm ci && y'", "npm test"]).some(item => item.status === "missing")).toBe(true);
  } finally {
    cleanup();
  }
});

it("keeps earlier binary checks and accepts a quoted link source before use", () => {
  const { root, put, cleanup } = scanFixture();
  try {
    put("package.json", JSON.stringify({ devDependencies: { typescript: "*" }, scripts: { check: "tsc", test: "tsc" } }));
    put("node_modules/typescript/package.json", "{}");
    const inspect = (command: string) => scanVerificationEnvironment(root, [command]).map(item => item.status);
    expect.soft(inspect("node -v && CI=1 npm run check && yarn")).toContain("missing");
    expect.soft(inspect("tsc -p x && CI=1 npm ci")).toContain("missing");
    expect.soft(inspect("yarn test && yarn --frozen-lockfile")).toContain("missing");
    expect.soft(inspect("npm run check && npm ci")).toContain("missing");
    expect.soft(inspect('ln -sfn "$SHARED/modules" node_modules && npm run check')).toEqual(["unknown"]);
  } finally {
    cleanup();
  }
});

it("tracks preparation across script calls without hiding earlier local tools", () => {
  const { put, scan, cleanup } = scanFixture();
  try {
    for (const [bootstrap, expected] of [
      ["corepack pnpm -r install", "unknown"],
      ["tsc && npm ci", "missing"],
      ["npm ci --prefix=web", "missing"],
    ]) {
      put("package.json", JSON.stringify({
        dependencies: { typescript: "*" }, scripts: { check: "npm run bootstrap && tsc", bootstrap },
      }));
      const statuses = scan().map(item => item.status);
      if (expected === "unknown") expect.soft(statuses, bootstrap).toEqual(["unknown"]);
      else expect.soft(statuses, bootstrap).toContain("missing");
    }
  } finally {
    cleanup();
  }
});

it.each([
  ["test", "./setup.sh", "unknown"],
  ["test", "npm ci", "unknown"],
  ["check", "npm install", "unknown"],
  ["check", "npm run bootstrap", "unknown"],
  ["check", "tsc && npm ci", "missing"],
  ["test", "echo npm ci", "missing"],
  ["test", "npm ci --prefix web", "missing"],
])("checks npm pre%s before the script body (%s)", (script, hook, expected) => {
  const { root, put, cleanup } = scanFixture();
  try {
    put("package.json", JSON.stringify({
      dependencies: { typescript: "*" },
      scripts: { [script]: "tsc", [`pre${script}`]: hook, bootstrap: "npm ci" },
    }));
    const findings = scanVerificationEnvironment(root, [script === "test" ? "npm test" : "npm run check"]);
    expect(findings.map(item => item.status)).toContain(expected);
    if (expected === "unknown") expect(findings).toHaveLength(1);
  } finally {
    cleanup();
  }
});

it.each(["yarn test", "pnpm test", "yarn run check", "pnpm run check", "bun run check"])(
  "warns on possible pre-hook installation for %s", command => {
    const { root, put, cleanup } = scanFixture();
    try {
      const script = command.endsWith("test") ? "test" : "check";
      put("package.json", JSON.stringify({
        dependencies: { typescript: "*" },
        scripts: { [script]: "tsc", [`pre${script}`]: `${command.split(" ")[0]} install` },
      }));
      expect(scanVerificationEnvironment(root, [command]).map(item => item.status)).toEqual(["unknown"]);
    } finally {
      cleanup();
    }
  },
);

it("keeps a declared test runner as an earlier consumer before opaque setup", () => {
  const { root, put, cleanup } = scanFixture();
  try {
    put("package.json", JSON.stringify({ devDependencies: { vitest: "*" }, scripts: { test: "vitest run" } }));
    const findings = scanVerificationEnvironment(root, ["npm test && ./setup.sh"]);
    expect(findings).toContainEqual(expect.objectContaining({ status: "missing", reason: "node_modules missing" }));
  } finally {
    cleanup();
  }
});

it("keeps missing web dependencies when the root test runner is declared at the root", () => {
  const { root, put, cleanup } = scanFixture();
  try {
    put("package.json", JSON.stringify({ devDependencies: { vitest: "*" }, scripts: { test: "vitest run" } }));
    put("web/package.json", JSON.stringify({ dependencies: { react: "*" } }));
    const findings = scanVerificationEnvironment(root, ["npm test"]);
    expect(findings).toContainEqual(expect.objectContaining({ packagePath: "web", status: "missing" }));
  } finally {
    cleanup();
  }
});

it("does not infer a missing biome binary without provider evidence", () => {
  const { put, scan, cleanup } = scanFixture();
  try {
    put("package.json", JSON.stringify({ scripts: { check: "biome lint" }, dependencies: { react: "*" } }));
    put("node_modules/react/package.json", "{}");
    expect(scan().map(item => item.status)).toEqual(["unknown"]);
  } finally {
    cleanup();
  }
});

it("checks a declared Biome binary only with installed bin evidence", () => {
  const { put, scan, cleanup } = scanFixture();
  try {
    put("package.json", JSON.stringify({ scripts: { check: "biome lint" }, devDependencies: { "@biomejs/biome": "*" } }));
    put("node_modules/@biomejs/biome/package.json", "{}");
    expect(scan().every(item => item.status === "unknown")).toBe(true);
    put("node_modules/@biomejs/biome/package.json", JSON.stringify({ bin: { biome: "bin/biome" } }));
    expect(scan()).toContainEqual(expect.objectContaining({ status: "missing", reason: expect.stringContaining(".bin/biome") }));
  } finally {
    cleanup();
  }
});

it("checks local dependency use without guessing a binary from complex arguments", () => {
  const { put, scan, cleanup } = scanFixture();
  try {
    put("package.json", JSON.stringify({ scripts: { check: 'eslint "src/**/*.ts"' }, devDependencies: { eslint: "*" } }));
    const findings = scan();
    expect(findings.filter(item => item.status === "missing").map(item => item.reason)).toEqual(["node_modules missing"]);
    expect(findings).toContainEqual(expect.objectContaining({ status: "unknown", reason: "cannot confirm verification script" }));
  } finally {
    cleanup();
  }
});
