import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { packageRootFrom } from "./package-layout.js";

const hosts = ["codex", "claude"] as const;
type Host = typeof hosts[number];

function detected(host: Host): boolean {
  return (process.env.PATH ?? "").split(path.delimiter).some(dir => {
    if (!path.isAbsolute(dir)) return false;
    const file = path.join(dir, host);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch { return false; }
  });
}

export function manageSkill(operation: string, opts: { host?: string }): void {
  if (operation !== "install" && operation !== "update" && operation !== "remove") throw new Error("Use skill install, update or remove.");
  if (opts.host !== undefined && !hosts.some(h => h === opts.host)) throw new Error("Use --host codex or --host claude.");
  const root = packageRootFrom(import.meta.url);
  const script = path.join(root, operation === "remove" || import.meta.url.endsWith(".ts")
    ? "skills/lyceum/scripts/install.mjs" : "scripts/resolve-skill.mjs");
  const cli = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  const selected = hosts.filter(h => {
    if (opts.host) return opts.host === h;
    if (operation === "install") return detected(h);
    const dir = path.join(homedir(), h === "codex" ? ".agents" : ".claude", "skills");
    return ["lyceum", ".lyceum-skill-work"].some(name => fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }));
  });
  console.log(`agent-lyceum CLI ${cli} · Skill auto-update on new tasks by default. Set LYCEUM_SKILL_AUTO_UPDATE=0 to disable or 1 to enable in the outer Host.`);
  if (!selected.length) {
    console.error("No matching Host or installed Skill. Install Codex or Claude Code, then run npx agent-lyceum@latest skill install --host codex (or --host claude).");
    process.exitCode = 1;
  }
  for (const host of selected) {
    const out = spawnSync(process.execPath, [script, operation, "--host", host, "--managed"], { encoding: "utf8" });
    const response = out.stdout && JSON.parse(out.stdout);
    if (out.status !== 0 || !response?.ok) {
      console.error(`${host}: ${response?.error?.message ?? "Check the npm installation."} ${response?.error?.code === "not_installed" ? "Run npx agent-lyceum@latest skill install --host " + host : "Inspect the installed files before retrying."}`);
      process.exitCode = 1;
      continue;
    }
    const d = response.data;
    console.log(`${host}: ${d.target} · Skill ${d.from_version ?? "absent"} -> ${d.version ?? "absent"} · ${operation === "remove" ? "removed, restart the Host" : d.changed ? "updated, start a fresh Host session to reload" : "unchanged"}`);
    if (operation === "update") {
      console.log(`Installed source -> invoking CLI (${host}) · npm package ${d.from_npm_version ?? "unknown"} -> ${cli}`);
    }
    for (const warning of d.warnings) console.warn(warning);
  }
}
