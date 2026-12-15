import fs from "node:fs";
import path from "node:path";
import type { SandboxCaps } from "./policy.js";
import type { VerifyRecord } from "./run-store.js";
import type { VerifySettings } from "./schema.js";

const MAX_LOCK_BYTES = 4 * 1024 * 1024;
const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"];

export interface VerificationContext {
  primaryRuntime: string;
  allowances: SandboxCaps;
  dispatchDir: string;
  commands?: VerifySettings["commands"];
  lastCheck?: VerifyRecord;
}

/** Show common package scripts literally. Arbitrary shell commands can contain inline credentials. */
function describeVerificationCommand(command: VerifySettings["commands"][number]): string {
  const name = command.name.slice(0, 64);
  const run = command.run.trim();
  const script = /^(?:npm|pnpm|yarn|bun) (?:run [\w:-]{1,80}|test|build|lint|typecheck|type-check)$/;
  return script.test(run) ? `${name} (${run})` : name;
}

export function describeVerificationExecution(context: VerificationContext): string {
  const { primaryRuntime, allowances, dispatchDir, commands, lastCheck } = context;
  const execution = [
    `primary agent runtime=${primaryRuntime}; applied sandbox allowances: network=${allowances.network}, local binding=${allowances.localBinding ? "enabled" : "none"}, Unix sockets=${allowances.unixSockets ? "enabled" : "none"}; effective test capabilities (including loopback and IPC) unprobed`,
  ];
  if (commands?.length) {
    const names = commands.slice(0, 8).map(describeVerificationCommand);
    execution.push(`dispatcher runs outside the agent sandbox in ${JSON.stringify(dispatchDir)} before accepting completion; configured checks: ${names.join(", ")}${commands.length > names.length ? ", …" : ""}`);
  }
  if (typeof lastCheck?.passed === "boolean") {
    const at = typeof lastCheck.at === "string" && Number.isFinite(Date.parse(lastCheck.at))
      ? ` at ${new Date(lastCheck.at).toISOString()}` : "";
    execution.push(`last dispatcher verification${at}: ${lastCheck.passed ? "passed" : "failed"} (historical result)`);
  }
  return execution.join(" | ");
}

function lockBytes(file: string): Buffer | undefined {
  try {
    const info = fs.lstatSync(file);
    if (info.isFile() && info.size <= MAX_LOCK_BYTES) return fs.readFileSync(file);
  } catch {
    // Missing or unreadable lockfiles cannot establish a match.
  }
}

function childDirectories(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "node_modules" && !entry.name.startsWith("."))
    .map((entry) => path.join(dir, entry.name)).sort().slice(0, 128);
}

export function describeVerificationEnvironment(dir: string): { value?: string; truncated: boolean } {
  const root = fs.realpathSync(dir);
  const packages = [root, ...childDirectories(root)];
  for (const folder of ["packages", "apps", "services"]) {
    if (packages.includes(path.join(root, folder))) packages.push(...childDirectories(path.join(root, folder)));
  }

  const descriptions: string[] = [];
  for (const pkg of packages) {
    if (!fs.existsSync(path.join(pkg, "package.json"))) continue;
    if (descriptions.length === 6) return { value: descriptions.join(" | "), truncated: true };
    const lockfiles = LOCKFILES.filter((name) => fs.existsSync(path.join(pkg, name)));
    const modules = path.join(pkg, "node_modules");
    let dependencyPath: string | undefined;
    try {
      if (fs.statSync(modules).isDirectory()) dependencyPath = fs.realpathSync(modules);
    } catch {
      // A broken symlink is also unavailable.
    }
    const expected = dependencyPath && lockBytes(path.join(pkg, "pnpm-lock.yaml"));
    const installed = dependencyPath && lockBytes(path.join(dependencyPath, ".pnpm", "lock.yaml"));
    const match = expected && installed
      ? expected.equals(installed) ? "lockfile match" : "lockfile mismatch"
      : "lockfile match unknown";
    const dependencies = dependencyPath
      ? `node_modules present (${match}${dependencyPath === modules ? "" : `; resolves to ${JSON.stringify(dependencyPath)}`})`
      : "local node_modules missing (check workspace root for shared dependencies)";
    descriptions.push(`${JSON.stringify(path.relative(root, pkg) || ".")}: ${lockfiles.join(", ") || "no local lockfile"}; ${dependencies}`);
  }
  return { value: descriptions.length ? descriptions.join(" | ") : undefined, truncated: false };
}
