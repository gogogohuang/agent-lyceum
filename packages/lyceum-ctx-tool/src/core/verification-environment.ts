import fs from "node:fs";
import path from "node:path";
export const MAX_LOCK_BYTES = 4 * 1024 * 1024;
const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"];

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

export interface VerificationFiles {
  directories(dir: string): string[];
  hasFile(file: string): boolean;
  modules(dir: string): string | undefined;
  lockBytes(file: string): Buffer | undefined;
}

const localFiles: VerificationFiles = {
  directories: childDirectories,
  hasFile: (file) => fs.existsSync(file),
  modules: (dir) => {
    try {
      if (fs.statSync(dir).isDirectory()) return fs.realpathSync(dir);
    } catch {
      // A broken symlink is also unavailable.
    }
  },
  lockBytes,
};

export function describeVerificationEnvironment(
  dir: string,
  files: VerificationFiles = localFiles,
): { value?: string; truncated: boolean } {
  const root = files === localFiles ? fs.realpathSync(dir) : dir;
  const packages = [root, ...files.directories(root)];
  for (const folder of ["packages", "apps", "services"]) {
    if (packages.includes(path.join(root, folder))) packages.push(...files.directories(path.join(root, folder)));
  }

  const descriptions: string[] = [];
  for (const pkg of packages) {
    if (!files.hasFile(path.join(pkg, "package.json"))) continue;
    if (descriptions.length === 6) return { value: descriptions.join(" | "), truncated: true };
    const lockfiles = LOCKFILES.filter((name) => files.hasFile(path.join(pkg, name)));
    const modules = path.join(pkg, "node_modules");
    const dependencyPath = files.modules(modules);
    const expected = dependencyPath && files.lockBytes(path.join(pkg, "pnpm-lock.yaml"));
    const installed = dependencyPath && files.lockBytes(path.join(dependencyPath, ".pnpm", "lock.yaml"));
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
