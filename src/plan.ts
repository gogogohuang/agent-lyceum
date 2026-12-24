import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { sha256Of } from "./context-manifest.js";
import { readRegularFileNoFollow } from "./fs-util.js";
import { PLAYBOOKS } from "./playbook.js";
import { TIERS } from "./schema.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const selection = { persona: z.string().nullable(), skills: z.array(z.string()) };
/** A listed candidate the plan judged irrelevant. `source` (its file) decides what is left out: an id can move to another file between wakes. */
const exclusion = z.object({ id: z.string().min(1), source: z.string().min(1), reason: z.string().trim().min(1).max(512) }).strict();
export type PlanExclusion = z.infer<typeof exclusion>;
export const MAX_EXCLUSIONS = 64;
export const ChoiceSchema = z
  .object({
    ...selection,
    /** Left out when empty, so a plan without exclusions keeps its digest and stays readable by older versions. */
    exclude: z.array(exclusion).min(1).max(MAX_EXCLUSIONS).optional(),
    tier: z.enum(TIERS).nullable(),
    memory: z
      .object({ hint: z.string().max(2048), scopes: z.array(z.enum(["global", "project", "shared-global", "shared-project", "task"])) })
      .strict(),
  })
  .strict();
const score = z.object({ name: z.string(), scope: z.number(), keywords: z.number(), memory: z.number(), total: z.number() }).strict();
export const PlanSchema = z
  .object({
    v: z.literal(1),
    plan_id: digest,
    run: z.string(),
    at: z.string(),
    declared_playbook: z.string().nullable(),
    playbook: z.enum([...PLAYBOOKS, "unclassified"]),
    source: z.enum(["common-agent", "deterministic"]),
    fallback_reason: z.string().nullable(),
    playbook_guideline: z.record(z.string(), digest.or(z.literal("missing"))),
    choice: ChoiceSchema,
    reasons: z.record(z.string(), z.string()),
    confidence: z.number().min(0).max(1).nullable(),
    baseline: z.object({ ...selection, persona_candidates: z.array(score) }).strict(),
    common_agent: z
      .object({
        runtime: z.string(),
        model: z.string().nullable(),
        usage: z.record(z.string(), z.number().nonnegative()),
        output_sha256: digest,
        duration_ms: z.number().nonnegative().optional(),
      })
      .optional(),
  })
  .strict();
export type Plan = z.infer<typeof PlanSchema>;
export function planId({ playbook, source, choice, baseline }: Pick<Plan, "playbook" | "source" | "choice" | "baseline">): string {
  return sha256Of(
    JSON.stringify({ playbook, source, choice, baseline }, (_, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((k) => [k, value[k]]),
          )
        : value,
    ),
  );
}
function validate(data: unknown) {
  const plan = PlanSchema.parse(data);
  if (plan.plan_id !== planId(plan)) throw new Error("Invalid plan digest");
  return plan;
}
export function readPlan(dir: string): Plan | undefined {
  const file = path.join(dir, "plan.json");
  const data = readRegularFileNoFollow(file);
  if (!data && !fs.existsSync(file)) return undefined;
  if (!data) throw new Error("Unreadable plan");
  return validate(JSON.parse(data.toString("utf8")));
}
export function writePlan(dir: string, plan: Plan) {
  const tmp = path.join(dir, `.plan-${randomUUID()}`);
  fs.writeFileSync(tmp, JSON.stringify(validate(plan), null, 2) + "\n", { flag: "wx", mode: 0o600 });
  try {
    fs.linkSync(tmp, path.join(dir, "plan.json"));
  } finally {
    fs.unlinkSync(tmp);
  }
}
