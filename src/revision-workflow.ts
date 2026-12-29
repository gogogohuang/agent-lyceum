import type { AskQuestion } from "./ask-reply.js";
import type { Message } from "./mailbox.js";

export const changeProtocol = [
  "For team review and QA, keep one standalone line 'Change: <id>' in every related task and reply. Use the original implementation report mail id across reviewers and revisions. Reply to the assignment with reply_to.",
  "Report returns with verdict: changes_requested (request_change or major) or fail (QA failure), and successful checks with pass. For a completed fix only, include 'Revision complete: 1' or 'Revision complete: 2'. Never count initial work, assignments or reviews. Use the confirmed Decisions for implementation and review.",
];

export const leadRevisionProtocol = [
  "Do not ask for spec confirmation at kickoff or on a pass. On first return, before editing or assigning a fix, use type: ask with the indicated fresh spec question id. Explain the return reason, goal, scope, key design, acceptance criteria and open questions in <text>. Offer 'Confirm this specification' and invite free-text corrections. Never suggest a default. Update the summary for corrections and ask again with a new id until explicitly confirmed. This overrides the one-batch rule. If asking is unavailable, report blocked.",
  "Record the confirmed text and user question id in ## Decisions before editing. Carry both verbatim in ## Decisions in each revision task, re-review and final report. Assign fixes only by task with reply_to and Change, one round at a time. Have the author report completion before re-review. Keep independent work separate.",
  "After two completed fixes with request_change, major or failed QA, before any ruling compare the user-confirmed Decisions with the original request, specification, design and acceptance criteria. In ## Decisions start a block with Change: <id> and record each disputed item using Evidence:, Gap: and Judgment: (implementation defect, spec/design conflict or out of scope). List missing evidence and questions. For remaining uncertainty you may ask again with a fresh dispute id, issues, options and recommendation. Suspend those rulings until answered. Record verbatim user answers with ids, Ruling: and Residual risks: on separate lines. Preserve required human review and all existing gates. Never start a third round.",
];

interface Change {
  id: string;
  nextSpec: string;
  nextDispute: string;
  current: boolean;
  reports: Set<string>;
  rounds: number;
  status: "returned" | "checking" | "resolved";
  spec?: AskQuestion;
  disputes: AskQuestion[];
}

export const revisionQuestion = (id: string) => /^(?:spec|dispute)-[a-f0-9]{6,8}-[\w.-]+$/.test(id);
const changeId = (body: string) => /^Change: +([a-f0-9]{6,8}) *$/im.exec(body)?.[1]?.toLowerCase();
type Answered = AskQuestion & { answer: NonNullable<AskQuestion["answer"]> };
const answered = (q: AskQuestion): q is Answered => !!q.delivered && q.answer?.by === "user" && !!q.answer.value.trim();
const explicit = (q: Answered) => /^(?:confirm this specification|confirm|confirmed|確認|同意|確認此規格)[。.!！]?$/i.test(q.answer.value.trim());

const confirmed = (q?: AskQuestion): q is Answered => !!q && answered(q) && explicit(q);

// Replay the lead's delivered mail in order. Repeated checks and duplicate completion
// reports cannot advance a round. Use the first return id to scope answers to this run's change.
export function revisionHistory(mail: Message[], questions: AskQuestion[], lead: string) {
  const changes = new Map<string, Change>();
  const related = questions.filter(q => q.asker === lead && revisionQuestion(q.id));
  const nextId = (prefix: string) => {
    let n = 1;
    while (related.some(q => q.id === prefix + n)) n++;
    return prefix + n;
  };
  for (const { meta, body } of mail) {
    // A follow-up can be independent. Keep the limits for any change it revisits.
    if (meta.from === "user" && meta.type === "task") {
      for (const c of changes.values()) c.current = false;
    }
    if (meta.type !== "reply" || meta.to !== lead || meta.from === "user" || meta.from === "dispatcher") continue;
    const id = changeId(body) ?? (/^[a-f0-9]{6,8}$/.test(meta.thread) ? meta.thread : meta.id);
    const change = changes.get(id);
    if (change) {
      change.current = true;
      change.reports.add(meta.id);
    }
    if (meta.verdict === "changes_requested" || meta.verdict === "fail" ||
        /^(?:severity: major|request_change|QA: failed) *$/im.test(body)) {
      if (change) change.status = "returned";
      else {
        const versions = related.filter(q => q.id.startsWith(`spec-${meta.id}-`));
        const latest = versions.at(-1);
        const previous = versions.at(-2);
        const unchangedCorrection = previous && answered(previous) && !explicit(previous) && previous.text === latest?.text;
        changes.set(id, {
          id, current: true,
          nextSpec: nextId(`spec-${meta.id}-`),
          nextDispute: nextId(`dispute-${meta.id}-`),
          reports: new Set([meta.id]), rounds: 0, status: "returned",
          spec: unchangedCorrection ? undefined : latest,
          disputes: related.filter(q => q.id.startsWith(`dispute-${meta.id}-`)),
        });
      }
    } else if (change) {
      const round = Number(/^Revision complete: ([12]) *$/im.exec(body)?.[1]);
      if (change.status === "returned" && round === change.rounds + 1) {
        change.rounds = round;
        change.status = "checking";
      } else if (meta.verdict === "pass" && change.status === "checking") {
        change.status = "resolved";
      }
    }
  }
  return [...changes.values()];
}

function instruction(c: Change) {
  const prefix = `Change: ${c.id} (${c.rounds} revisions completed).`;
  if (!confirmed(c.spec)) return `${prefix} Hold fixes. Ask for explicit confirmation with id ${c.nextSpec}.`;
  const source = `${prefix} Use user confirmation ${c.spec.id} from mail/ask-reply.md in Decisions.`;
  if (c.status !== "returned") return `${source} ${c.status === "checking" ? "Await review or QA." : "Resolved."}`;
  if (c.rounds < 2) return `${source} Revision ${c.rounds + 1} may proceed.`;
  return `${source} Recheck and adjudicate. No third round. Use ${c.nextDispute} if needed. ${c.disputes.filter(q => !answered(q)).map(q => "Hold ruling for " + q.id).join(" ")}`;
}

export function revisionContext(changes: Change[]) {
  return changes.filter(c => c.current).map(instruction).join("\n");
}

export function revisionProblem(changes: Change[], body: string, action: "done" | "fix" | "review", replyTo?: string) {
  const done = action === "done";
  const id = changeId(body);
  const decisions = body.split(/^## Decisions *$/im)[1]?.split(/^## /m)[0] ?? "";
  const normalized = decisions.replace(/\s+/g, " ");
  if (action === "fix" && replyTo && !id && changes.some(c => c.current && c.status !== "resolved")) {
    return "Identify the revision with Change: <original implementation report mail id>.";
  }
  for (const c of changes) {
    if (done && !c.current) continue;
    if (!done && id !== c.id && replyTo !== c.id && !(replyTo && c.reports.has(replyTo))) continue;
    if (action === "review" && c.rounds === 0) continue;
    if (!done && id !== c.id) return `Use Change: ${c.id} for this assignment.`;
    if (!confirmed(c.spec)) return instruction(c);
    if (action === "fix" && (c.status !== "returned" || c.rounds >= 2)) return instruction(c);
    if (!normalized.includes(c.spec.id) || !normalized.includes(c.spec.text.replace(/\s+/g, " "))) {
      return `${instruction(c)} Include the confirmed text and question id in ## Decisions.`;
    }
    if (done && c.status === "checking") return instruction(c);
    if (done && c.status === "returned") {
      if (c.rounds < 2) return instruction(c);
      for (const q of c.disputes) {
        if (!answered(q) || !decisions.includes(q.id) || !normalized.includes(q.answer.value.trim().replace(/\s+/g, " "))) {
          return `${instruction(c)} Wait for and record the user answer and id for ${q.id}.`;
        }
      }
      const block = decisions.split(/(?=^Change: )/im).find(part => changeId(part) === c.id);
      const fields = ["Evidence", "Gap", "Judgment", "Ruling", "Residual risks"];
      if (!block || !fields.every(field => new RegExp("^" + field + ": +\\S", "im").test(block))) {
        return `${instruction(c)} Record Evidence:, Gap:, Judgment:, Ruling: and Residual risks: in Decisions.`;
      }
    }
  }
}
