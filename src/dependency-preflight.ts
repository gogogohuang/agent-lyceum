import { scanVerificationEnvironment } from "./verification-environment.js";

export function dependencyPreflight(dir: string, commands: readonly string[]) {
  const findings = scanVerificationEnvironment(dir, commands);
  const warnings: string[] = [];
  const missing: string[] = [];
  for (const item of findings) {
    const detail = `${JSON.stringify(item.packagePath)}: ${item.reason}`;
    if (item.status === "unknown") warnings.push(detail);
    if (item.status === "missing") missing.push(`${detail} (install in ${JSON.stringify(item.installDir)})`);
  }
  return {
    warning: warnings.length ? `Dependency preflight warning: ${warnings.join("; ")}` : undefined,
    block: missing.length ? `Dependency preflight blocked: ${missing.join("; ")}. Repair the retained verification workspace and resume this run.` : undefined,
  };
}
