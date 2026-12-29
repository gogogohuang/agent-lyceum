import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { addBatch, readAskReply, writeAskReply } from "./ask-reply.js";
import type { ResolvedProject } from "./config.js";
import { checkInstanceChoice } from "./instances.js";
import { EFFORTS, inferRuntime, RUNTIME_EFFORTS } from "./schema.js";

const choice = z.strictObject({
  runtime: z.enum(["codex", "claude-code"]),
  model: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:+/-]*$/),
  effort: z.enum(EFFORTS),
}).refine(c => inferRuntime(c.model) === c.runtime && RUNTIME_EFFORTS[c.runtime].includes(c.effort), {
  message: "Choose a matching runtime, model ID and supported reasoning effort for subsequent instances",
});
export type InstanceChoice = z.infer<typeof choice>;

export function choicePath(project: ResolvedProject): string {
  return path.join(path.dirname(project.paths.config), "instance.json");
}

export function readChoice(project: ResolvedProject): InstanceChoice | undefined {
  const file = choicePath(project);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
  return choice.parse(JSON.parse(fs.readFileSync(file, "utf8")));
}

export function askChoice(runDir: string, round: number): string {
  const prefix = randomUUID();
  const added = addBatch(readAskReply(runDir), "dispatcher", round, [
    { id: prefix + "-runtime", text: "Which runtime should this project remember for instance 2 and above of each role?", options: ["codex", "claude-code"] },
    { id: prefix + "-model", text: "Which matching model ID should subsequent instances use (e.g. gpt-5 or sonnet)?" },
    { id: prefix + "-effort", text: "Which reasoning effort? low, medium, high, xhigh, minimal (Codex only) or max (Claude Code only)." },
  ]);
  if (!added.ok) throw new Error(added.error);
  writeAskReply(runDir, added.reply);
  return prefix;
}

export function saveChoice(project: ResolvedProject, runDir: string, prefix: string): InstanceChoice {
  const reply = readAskReply(runDir);
  const fields = ["runtime", "model", "effort"];
  const pending = reply?.questions.filter(q => !q.delivered) ?? [];
  const values = fields.map(field => {
    const q = pending.find(q => q.id === prefix + "-" + field && q.asker === "dispatcher");
    if (pending.length !== fields.length || q?.answer?.by !== "user") throw new Error("Missing explicit instance settings");
    return [field, q.answer.value.trim()];
  });
  const selected = choice.parse(Object.fromEntries(values));
  for (const [name, role] of Object.entries(project.agents)) {
    if (name !== project.lead) checkInstanceChoice(role, selected);
  }
  const file = choicePath(project);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Publish only a complete file, never overwrite a concurrent project's selection.
  const temp = file + "." + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(selected, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  try {
    fs.linkSync(temp, file);
  } catch (error) {
    if (JSON.stringify(readChoice(project)) !== JSON.stringify(selected)) throw error;
  } finally {
    fs.unlinkSync(temp);
  }
  return selected;
}
