import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { guardOuter, resolveCli, registryInstaller } from "./cli-bootstrap.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const setting = "LYCEUM_SKILL_AUTO_UPDATE";

// The child changes cwd. Keep link/.. intact for the installer's checkedPath.
function anchored(value) {
  return !value || path.isAbsolute(value) ? value : process.cwd() + path.sep + value;
}

function protectedRoot(value) {
  return /^~(?=$|\/)/.test(value) ? value : anchored(value);
}

// Only launch.run calls this, after authorization and before claiming any work.
export async function beforeRun(ctx) {
  guardOuter(ctx.cwd, ctx.home);
  if (process.env[setting] === "0") return;
  const manifest = path.join(root, ".lyceum-skill.json");
  if (!fs.lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) return;
  let isolated;
  try {
    const { host, name, schema } = JSON.parse(fs.readFileSync(manifest, "utf8"));
    if (!["codex", "claude"].includes(host) || name !== "lyceum" || schema !== "lyceum-skill-install/1")
      return "Unmanaged Skill. Check the installation before updating.";
    let script = registryInstaller(ctx.handle);
    if (!script) {
      isolated = await resolveCli({ cwd: ctx.cwd, home: ctx.home, timeoutMs: 15000 });
      script = registryInstaller(isolated);
    }
    if (!script) return "No compatible Skill in the npm package. Check npm connectivity and retry the update.";
    const child = spawnSync(process.execPath, [script, "update", "--host", host, "--dest", path.dirname(root), "--automatic"], {
      cwd: path.dirname(script), encoding: "utf8", timeout: 30000,
      env: {
        HOME: anchored(process.env.HOME),
        AGENT_LYCEUM_HOME: protectedRoot(process.env.AGENT_LYCEUM_HOME),
        AGENT_LYCEUM_DATA_HOME: protectedRoot(ctx.home),
        AGENT_LYCEUM_CONFIG_HOME: protectedRoot(process.env.AGENT_LYCEUM_CONFIG_HOME),
        PATH: path.dirname(process.execPath),
      },
    });
    const response = JSON.parse(child.stdout);
    if (!response.ok || child.status !== 0)
      return "Skill update skipped: " + (response.error?.message ?? "check the managed installation and retry.");
    if (response.data.changed) return response.data;
  } catch {
    return "Cannot verify npm update. Check connectivity and run npx agent-lyceum@latest skill update.";
  } finally {
    isolated?.close();
  }
}
