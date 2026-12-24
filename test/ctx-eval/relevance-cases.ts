// Extra cases for the #352 comparison: things the fixed #359 set does not cover, including cases a rule makes worse.
// They are reported apart from the #359 set, which stays untouched. Labels come from the task and the note, not the ranking.
import type { CaseAnswers } from "./answers.js";
import type { EvalCase } from "./fixtures.js";

type Semantic = { relevant: CaseAnswers["relevant"]; irrelevant?: string[] };
export interface RelevanceCase extends EvalCase {
  semantic: Semantic;
  /** Text the reader needs, per item; checked against the delivered excerpt. */
  evidence?: Record<string, string>;
  /** Simulated second query by the calling agent. Written by hand, so never counted as a first-query result. */
  followUp?: string;
}

const note = (name: string, body: string, extra = ""): string => `---\nname: ${name}\n${extra}---\n${body}\n`;
const files = (memory: Record<string, string>): Record<string, string> => ({
  "project/AGENTS.md": "# Project rules\n\nRun the unit tests before every commit.\n",
  ...Object.fromEntries(Object.entries(memory).map(([f, text]) => [`project/memory/${f}`, text])),
});
const filler = (bytes: number) => "Background detail kept for the record. ".repeat(Math.ceil(bytes / 39)).slice(0, bytes);
const unrelated = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) =>
  [`other-${i}.md`, note(`other ${i}`, `The quartz worker ${i} drains its backlog before the nightly archive.`)]));

export const RELEVANCE_CASES: RelevanceCase[] = [
  {
    id: "alias-zh-login",
    group: "zero-config",
    description: "Chinese task, English note: 登入 vs authentication.",
    query: "登入後頁面一直跳轉",
    files: files({
      "session.md": note("authentication session", "The session cookie is renewed on every request."),
      "deploy.md": note("deploy", "Deploys run from the release branch."),
    }),
    semantic: { relevant: ["project:memory/session.md"] },
  },
  {
    id: "alias-signing-key",
    group: "zero-config",
    description: "Signing keys are not sign-in: the alias must not pull in the authentication note.",
    query: "Rotate the release signing key",
    files: files({ "auth-flow.md": note("authentication flow", "After authentication the user returns to the original page.") }),
    semantic: { relevant: [], irrelevant: ["project:memory/auth-flow.md"] },
  },
  {
    id: "body-only-two-words",
    group: "zero-config",
    description: "A relevant note with an unrelated title shares two specific words with the task, in the body only.",
    query: "Investigate why Falcon payout reports arrive late every Monday",
    files: files({ "misc.md": note("assorted facts", "Falcon batches payout files at midnight.") }),
    semantic: { relevant: ["project:memory/misc.md"] },
  },
  {
    id: "body-only-one-word",
    group: "zero-config",
    description: "A relevant note shares only one body word with a longer task: a proper name both sides spell the same way.",
    query: "Investigate why Falcon payout reports arrive late every Monday",
    files: files({ "misc.md": note("assorted facts", "Falcon pauses its queue over the weekend.") }),
    semantic: { relevant: ["project:memory/misc.md"] },
  },
  {
    id: "body-only-one-word-lowercase",
    group: "zero-config",
    description: "Known cost of the minimum: the same note, but the task writes the name in lowercase, so nothing marks it as a name.",
    query: "Investigate why falcon payout reports arrive late every monday",
    files: files({ "misc.md": note("assorted facts", "Falcon pauses its queue over the weekend.") }),
    semantic: { relevant: ["project:memory/misc.md"] },
    followUp: "falcon",
  },
  {
    id: "rare-name-large-corpus",
    group: "zero-config",
    description: "The same task among 40 other notes, one of which shares only the weekday.",
    query: "Investigate why Falcon payout reports arrive late every Monday",
    files: files({
      "misc.md": note("assorted facts", "Falcon pauses its queue over the weekend."),
      "deploys.md": note("deploys", "Monday deploys need a second reviewer present."),
      ...unrelated(39),
    }),
    semantic: { relevant: ["project:memory/misc.md"], irrelevant: ["project:memory/deploys.md"] },
  },
  {
    id: "common-name-large-corpus",
    group: "zero-config",
    description: "Every note mentions the product, so its name does not tell which note the task needs.",
    query: "Improve the onboarding colours that Falcon shows to new members",
    files: files(Object.fromEntries(Array.from({ length: 12 }, (_, i) =>
      [`topic-${i}.md`, note(`topic ${i}`, `Falcon worker ${i} drains its backlog before the nightly archive.`)]))),
    semantic: { relevant: [], irrelevant: Array.from({ length: 12 }, (_, i) => `project:memory/topic-${i}.md`) },
  },
  {
    id: "sentence-start-word",
    group: "zero-config",
    description: "An ordinary word is capitalized on both sides only because it starts the sentence.",
    query: "Calibrate the telescope alignment before the open evening",
    files: files({ "lab.md": note("lab notes", "Calibrate every kitchen scale after the monthly cleaning.") }),
    semantic: { relevant: [], irrelevant: ["project:memory/lab.md"] },
  },
  {
    id: "generic-zh-en-deposit",
    group: "zero-config",
    description: "#352 AC9: the deposit note shares Chinese and English generic words (backend, status) with a read-only estimate.",
    query: "只讀評估會員頁改版：確認後端 backend api 契約與狀態 status，不改實作",
    files: files({ "deposit-refund.md": note("保證金退款流程", "實作前確認後端 backend api 契約，狀態 status 以後端為準，再評估是否可退。", "tags: [保證金, 退款]\n") }),
    semantic: { relevant: [], irrelevant: ["project:memory/deposit-refund.md"] },
  },
  {
    id: "semantic-gap",
    group: "zero-config",
    description: "Known limit: 'speed up checkout' vs 'payment latency' share no word and are not a built-in alias.",
    query: "Speed up the checkout page",
    files: files({ "latency.md": note("payment latency", "The payment provider call takes two seconds; cache the quote.") }),
    semantic: { relevant: ["project:memory/latency.md"] },
    followUp: "payment latency",
  },
  {
    id: "excerpt-conflict-budget",
    group: "zero-config",
    description: "Two long notes disagree. With a 2500-byte budget, two 2 KiB excerpts do not fit together.",
    query: "Merlin upload timeout",
    maxBytes: 2500,
    files: files({
      "merlin-a.md": note("merlin upload timeout", `The limit is 30 seconds. ${filler(2200)}`),
      "merlin-b.md": note("merlin upload timeout", `The limit is 120 seconds. ${filler(2200)}`),
    }),
    semantic: { relevant: ["project:memory/merlin-a.md", "project:memory/merlin-b.md"] },
    evidence: { "project:memory/merlin-a.md": "30 seconds", "project:memory/merlin-b.md": "120 seconds" },
  },
  {
    id: "excerpt-late-evidence",
    group: "zero-config",
    description: "The answer sits about 1500 bytes into the note.",
    query: "Merlin retention period",
    files: files({ "merlin-retention.md": note("merlin retention period", `${filler(1500)} Records are kept for 400 days. ${filler(400)}`) }),
    semantic: { relevant: ["project:memory/merlin-retention.md"] },
    evidence: { "project:memory/merlin-retention.md": "kept for 400 days" },
  },
];
