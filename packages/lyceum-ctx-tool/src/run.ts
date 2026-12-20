import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { authorizedOperation } from "./config.js";

const version = "codex-cli 0.179.0";
const model = "gpt-6.3-astra";
const limit = 32 * 1024;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const stat = (name: string) => lstatSync(name, { throwIfNoEntry: false });

class Refusal extends Error {}

// Deliberately narrow grammar. Never discard an unresolved second path.
function targetOf(task: string) {
  const paths = task.split(/\s+/).map(word => word.replace(/[.,!?;:。！？、，]+$/u, "")
    .replace(/^[`'"]|[`'"]$/g, ""))
    .filter(word => /[/\\]|\S\.\S/.test(word));
  const target = paths[0];
  if (!target || paths.length !== 1 || !/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.\w+$/.test(target)
    || task.includes("\0") || Buffer.byteLength(task) > limit) {
    throw new Refusal("Expected one unambiguous repo-relative file path with extension and a bounded task");
  }
  return target;
}

export function prepareRun(task: string) {
  const target = targetOf(task);
  if (!stat(".git")?.isDirectory()) throw new Refusal("Run from an ordinary Git repository root");
  const parts = target.split("/");
  const sources = ["AGENTS.md"];
  for (let i = 1; i < parts.length; i++) {
    const dir = parts.slice(0, i).join("/");
    if (!stat(dir)?.isDirectory() || stat(dir + "/.git")) throw new Refusal("Unsafe or missing target directory");
    sources.push(dir + "/AGENTS.md");
  }
  if (!stat(target)?.isFile()) throw new Refusal("Unsafe or missing target file");
  const selected = sources.map(source => {
    if (stat(source.replace(/AGENTS\.md$/, "AGENTS.override.md"))) {
      throw new Refusal("Unsupported rule override for " + source);
    }
    const read = authorizedOperation({ kind: "read", root: process.cwd(), components: source.split("/"), limit });
    if (!read.ok || read.kind !== "read" || read.truncated) {
      throw new Refusal("Missing, unsafe, unreadable or oversized required rule: " + source);
    }
    const bytes = Buffer.from(read.base64, "base64");
    const body = bytes.toString("utf8");
    if (!body.trim() || body.includes("\0") || !bytes.equals(Buffer.from(body))) {
      throw new Refusal("Invalid required rule: " + source);
    }
    return { source, body, sha256: digest(body) };
  });
  // Include even the root: native discovery cannot be confirmed before submission.
  const prompt = [...selected.map(({ source, body }) => "# " + source + "\n" + body), "# Task\n" + task].join("\n\n");
  if (Buffer.byteLength(prompt) > limit) throw new Refusal("Complete prompt exceeds 32768 bytes");
  return { target, prompt, selected: selected.map(({ source, sha256 }) => ({ source, sha256 })) };
}

export function run(task: string): number {
  const base = { id: randomUUID(), at: new Date().toISOString(), cwd: process.cwd(), version, model };
  const report = (data: object) => console.error(JSON.stringify({ ...base, ...data }));
  let plan: ReturnType<typeof prepareRun>;
  try {
    plan = prepareRun(task);
    const check = spawnSync("codex", ["--version"], { encoding: "utf8", timeout: 10000 });
    if (check.status !== 0 || check.stdout.trim() !== version) throw new Refusal("Requires " + version);
  } catch (error) {
    report({ refused: error instanceof Refusal ? error.message : "Cannot verify scope or read required rules",
      sent: [], excluded: [], unknown: ["delivery"] });
    return 3;
  }

  const { target, selected, prompt } = plan;
  const result = spawnSync("codex", ["exec", "--json", "--model", model, "-"], {
    input: prompt, stdio: ["pipe", "inherit", "inherit"],
  });
  const ok = !result.error && result.status === 0;
  report({
    target, selected, reason: "required root and target ancestors", promptSha256: digest(prompt),
    sent: ok ? selected : [], excluded: ["**/AGENTS.md outside target ancestry (out of scope)"],
    unknown: ok ? ["native loading", "first request contents"] : ["delivery", "native loading"],
    interface: "codex exec stdin", exit: result.status,
  });
  return ok ? 0 : 1;
}
