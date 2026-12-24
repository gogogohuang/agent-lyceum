import { z } from "zod";

// Minimum shape shared by Solo coverage and learning exposure.
export const manifest = z.object({
  round: z.number().int().positive(),
  persona_selected: z.string().nullable(),
  persona_override: z.string().nullable().optional(),
  missing_skills: z.array(z.string()),
  items: z.array(
    z.object({
      kind: z.enum(["persona", "memory", "skill", "instructions"]),
      id: z.string(),
      bytes: z.number().nonnegative(),
      shown: z.boolean().nullable(),
      origin: z.enum(["directive", "plan"]).optional(),
      plan_id: z.string().optional(),
      exclusion: z.object({ stage: z.string(), reason: z.string() }).optional(),
    }),
  ),
});
