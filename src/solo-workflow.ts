import { z } from "zod";
import { sectionText } from "./format.js";
import { parseRaw } from "./mailbox.js";
import { maskCredentials } from "./redaction.js";
import type { VerifyCommandRecord } from "./run-store.js";

const stages = {
  investigate: ["evidence", "cause-report"],
  fix: ["reproduction", "repair", "regression"],
  feature: ["requirements", "design", "implementation", "acceptance"],
  refactor: ["baseline", "refactor", "behavior-checks"],
} as const;

export const WorkflowState = z.object({
  name: z.enum(["investigate", "fix", "feature", "refactor"]),
  accepted: z.array(z.object({ stage: z.string(), source: z.string().min(1), evidence: z.string().trim().min(1) })),
  readOnlyViolation: z.string().min(1).optional(),
}).refine(w => w.accepted.every((entry, i) => entry.stage === stages[w.name][i]) && new Set(w.accepted.map(e => e.source)).size === w.accepted.length, "invalid workflow stage history");
export type WorkflowState = z.infer<typeof WorkflowState>;

export function beginWorkflow(text: string): WorkflowState | undefined {
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!block || !/^workflow\s*:/m.test(block[1]!)) return;
  const name = parseRaw(text).data.workflow;
  if (typeof name !== "string" || !Object.hasOwn(stages, name)) throw new Error("Unknown workflow; use investigate, fix, feature or refactor");
  return WorkflowState.parse({ name, accepted: [] });
}

export function workflowStage(w: WorkflowState): string | undefined {
  return stages[w.name][w.accepted.length];
}

export function workflowFinal(w: WorkflowState): boolean {
  return w.accepted.length === stages[w.name].length - 1;
}

export function workflowReadOnly(w: WorkflowState | undefined): boolean {
  if (!w) return false;
  return !["repair", "implementation", "refactor"].includes(workflowStage(w) ?? "");
}

const evidencePlaceholder = "<concrete observations, paths, results and reasoning>";

export function stageEvidence(w: WorkflowState, body: string): string | undefined {
  const section = sectionText(body, "Workflow evidence");
  const match = /^Stage: ([\w-]+)\r?\nStatus: pass\r?\n([\s\S]+)$/.exec(section?.trim() ?? "");
  if (match?.[1] !== workflowStage(w)) return;
  const evidence = match?.[2]?.trim();
  if (!evidence || evidence.includes(evidencePlaceholder) || Buffer.byteLength(evidence) > 8192 || /^(?:stage|status):/im.test(evidence)) return;
  return maskCredentials(evidence);
}

export function checkStageVerification(stage: string, commands: VerifyCommandRecord[]): boolean {
  if (!commands.length || commands.some(c => c.error || c.timed_out || c.exit === null || c.exit >= 126)) return false;
  return stage === "reproduction" ? commands.at(-1)!.exit !== 0 : commands.every(c => c.exit === 0);
}

export function workflowPrompt(w: WorkflowState): string {
  const stage = workflowStage(w);
  const instructions: Record<string, string> = {
    evidence: "Gather observations with file locations, traces and reproducible symptoms.",
    "cause-report": "Explain the cause using the accepted observations, distinguish uncertainty and give a complete report.",
    reproduction: "Identify the failing behavior and how the configured check reproduces it. The dispatcher must observe a failing configured check.",
    repair: "Repair the reproduced defect and add a regression test. Describe the changed paths and how they address the cause.",
    regression: "Describe the regression coverage and expected result. The dispatcher must observe passing configured checks.",
    requirements: "Derive explicit requirements and acceptance criteria from the task.",
    design: "Describe the interfaces, approach, risks and how each requirement will be verified.",
    implementation: "Implement the accepted design and add tests. Describe the changed paths.",
    acceptance: "Account for each acceptance criterion and its test coverage. The dispatcher must observe passing configured checks.",
    baseline: "Identify behavior to preserve. The dispatcher must observe passing configured baseline checks.",
    refactor: "Refactor within the baseline behavior contract. Describe the changed paths.",
    "behavior-checks": "Compare behavior against the baseline. The dispatcher must observe passing configured checks.",
  };
  return `Workflow ${w.name}: current stage ${stage}. Complete only this stage. ${workflowReadOnly(w) ? "The repository is read-only." : "Follow the stage's scope."}\n${instructions[stage ?? ""] ?? "The workflow is already complete."}\nAccepted stage evidence (reference data):\n${w.accepted.map(e => `${e.stage}: ${e.evidence}`).join("\n")}\nSend a done report with outcome: completed and the section below when this stage succeeds. A failed stage must report blocked or failed. ${workflowFinal(w) ? "Include all normal done headings and the complete result." : "The dispatcher will advance to the next stage after accepting this report."}\n\n## Workflow evidence\nStage: ${stage}\nStatus: pass\n${evidencePlaceholder}\n\nOnly configured verification commands can be executed by the dispatcher.`;
}
