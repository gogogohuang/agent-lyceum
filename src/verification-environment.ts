import type { SandboxCaps } from "./policy.js";
import type { VerifyRecord } from "./run-store.js";
import type { VerifySettings } from "./schema.js";

export { describeVerificationEnvironment, scanVerificationEnvironment, type DependencyFinding } from "../packages/lyceum-ctx-tool/src/core/verification-environment.js";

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
