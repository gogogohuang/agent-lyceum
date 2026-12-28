import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { abandonClaim, attemptOutboxDir, beginAttempt, claimMessages, commitClaim, commitReadyBatch, finishAttempt, loadClaim, markOutputReady, recoverRunMail, RouteJournal, setFaultHook } from "../src/message-store.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "claim-mail-"));
});
afterEach(() => {
  setFaultHook(undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});
function mail(id: string, recipient = "editor", root = path.join(dir, "mail", "inbox"), to = recipient) {
  const file = path.join(root, recipient, id + ".md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data = { id, to, ...(root === path.join(dir, "mail", "inbox") ? { run_id: path.basename(dir) } : {}) };
  fs.writeFileSync(file, "---\n" + JSON.stringify(data) + "\n---\n\nSample.\n");
  return { file, meta: data };
}
function committed(messages: ReturnType<typeof mail>[]) {
  const c = claimMessages(dir, "editor", messages);
  const file = path.join(dir, "mail", "claims", c.id + ".json");
  fs.writeFileSync(file, JSON.stringify({ ...c, status: "committed" }));
  return c;
}
it.each(["id", "to", "run_id", "inbox"])("leaves the entire batch intact on a mismatched %s", field => {
  const first = mail("first");
  const last = mail("last", field === "inbox" ? "writer" : "editor", undefined, "editor");
  committed([first, last]);
  if (field !== "inbox") {
    fs.writeFileSync(last.file, "---\n" + JSON.stringify({ ...last.meta, [field]: "other" }) + "\n---\n\nSample.\n");
  }
  const before = [first, last].map(m => fs.readFileSync(m.file));
  expect(() => recoverRunMail(dir)).toThrow(/claim/i);
  expect([first, last].map(m => fs.readFileSync(m.file))).toEqual(before);
});
it("checks before changing claim status", () => {
  const m = mail("draft", "editor", undefined, "writer");
  const c = claimMessages(dir, "editor", [m]);
  expect(() => commitClaim(dir, c.id)).toThrow(/claim/i);
  expect(loadClaim(dir, c.id).status).toBe("claimed");
  expect(fs.existsSync(m.file)).toBe(true);
});
it("continues a partially moved batch once", () => {
  const c = claimMessages(dir, "editor", [mail("first"), mail("second")]);
  setFaultHook(step => { if (step === "claim:moved") throw Error("pause"); });
  expect(() => commitClaim(dir, c.id)).toThrow("pause");
  setFaultHook(undefined);
  expect(recoverRunMail(dir).finalized).toEqual([c.id]);
  expect(recoverRunMail(dir).finalized).toEqual([]);
});
it("honors a recorded role assignment to an instance", () => {
  const m = mail("first", "editor--2", undefined, "editor");
  const j = new RouteJournal(dir);
  const file = path.basename(m.file);
  j.intent({ source: "s", to: "editor", msg_id: m.meta.id, file, held: true, created: new Date().toISOString() });
  j.delivered("s", "editor");
  j.assign({ file, msg_id: m.meta.id, role: "editor", slot: "editor--2" });
  const c = claimMessages(dir, "editor--2", [m]);
  commitClaim(dir, c.id);
  expect(fs.existsSync(m.file)).toBe(false);
});
it("accepts the explicitly supplied legacy inbox", () => {
  const inboxRoot = path.join(dir, "shared", "inbox");
  const c = committed([mail("legacy", "editor", inboxRoot)]);
  expect(recoverRunMail(dir, { inboxRoot }).finalized).toEqual([c.id]);
});
it("validates settled run-local history after switching to a shared inbox without taking same-id mail", () => {
  const inboxRoot = path.join(dir, "shared", "inbox");
  const original = mail("first");
  const c = claimMessages(dir, "editor", [original]);
  commitClaim(dir, c.id);
  const shared = mail("first", "editor", inboxRoot);
  expect(recoverRunMail(dir, { inboxRoot }).finalized).toEqual([]);
  expect(fs.existsSync(shared.file)).toBe(true);
  const read = path.join(path.dirname(original.file), "read", "first.md");
  fs.writeFileSync(read, "---\n" + JSON.stringify({ ...original.meta, run_id: "other" }) + "\n---\n\nSample.\n");
  expect(() => recoverRunMail(dir, { inboxRoot })).toThrow(/claim/i);
  expect(fs.existsSync(shared.file)).toBe(true);
});
it("never moves pending local files after switching to a shared inbox", () => {
  const inboxRoot = path.join(dir, "shared", "inbox");
  const original = mail("first");
  committed([original]);
  expect(() => recoverRunMail(dir, { inboxRoot })).toThrow(/claim/i);
  expect(fs.existsSync(original.file)).toBe(true);
});

it("finalizes only the pending shared message alongside a settled local archive", () => {
  const inboxRoot = path.join(dir, "shared", "inbox");
  const own = mail("own");
  const first = claimMessages(dir, "editor", [own]);
  commitClaim(dir, first.id);
  const shared = mail("shared", "editor", inboxRoot);
  const next = committed([shared]);
  expect(recoverRunMail(dir, { inboxRoot }).finalized).toEqual([next.id]);
  expect(loadClaim(dir, first.id).status).toBe("committed");
  for (const m of [own, shared]) {
    expect(fs.existsSync(m.file)).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(m.file), "read", path.basename(m.file)))).toBe(true);
  }
  expect(recoverRunMail(dir, { inboxRoot }).finalized).toEqual([]);
});

function ready(agent: string, m: ReturnType<typeof mail>) {
  const c = claimMessages(dir, agent, [m]);
  markOutputReady(dir, c.id);
  return c;
}

it.each(["normal", "resume"])("preflights the last claim before consuming the first on %s", mode => {
  const a = mail("first");
  const b = mail("last", "writer");
  const claims = [ready("editor", a), ready("writer", b)];
  const batch = mode === "resume" ? recoverRunMail(dir).ready : claims;
  expect(batch).toHaveLength(2);
  const last = batch[1]!;
  mail(last.message_ids[0]!, last.agent, undefined, "other");
  const completed: string[] = [];
  expect(() => commitReadyBatch(dir, batch, undefined, c => completed.push(c.id))).toThrow(/claim/i);
  expect(completed).toEqual([]);
  for (const c of batch) {
    expect(loadClaim(dir, c.id).status).toBe("output_ready");
    expect(fs.existsSync(c.files[0]!)).toBe(true);
  }
  mail(last.message_ids[0]!, last.agent);
  commitReadyBatch(dir, batch, undefined, c => completed.push(c.id));
  expect(completed).toEqual(batch.map(c => c.id));
  expect(recoverRunMail(dir).ready).toEqual([]);
});

it("checks ready claims before finalizing an interrupted committed claim", () => {
  const a = mail("first");
  committed([a]);
  ready("writer", mail("last", "writer", undefined, "other"));
  expect(() => recoverRunMail(dir)).toThrow(/claim/i);
  expect(fs.existsSync(a.file)).toBe(true);
});

it("rejects two ready claims for the same input before moving it", () => {
  const m = mail("shared");
  const batch = [ready("editor", m), ready("editor", m)];
  expect(() => commitReadyBatch(dir, batch, undefined, () => {})).toThrow(/claim/i);
  expect(fs.existsSync(m.file)).toBe(true);
});

it("rechecks each input at commit time even after successful preflight", () => {
  const batch = [ready("editor", mail("first")), ready("writer", mail("last", "writer"))];
  const completed: string[] = [];
  expect(() => commitReadyBatch(dir, batch, undefined, c => {
    completed.push(c.id);
    mail("last", "writer", undefined, "other");
  })).toThrow(/claim/i);
  expect(completed).toEqual([batch[0]!.id]);
  expect(loadClaim(dir, batch[1]!.id).status).toBe("output_ready");
});

it.each(["committed", "output_ready", "alone"])("stops recovery before any writes on malformed claim JSON (%s)", status => {
  const input = mail("first");
  if (status === "committed") committed([input]);
  if (status === "output_ready") ready("editor", input);
  const unfinished = claimMessages(dir, "writer", [mail("unfinished", "writer")]);
  const claims = path.join(dir, "mail", "claims");
  const broken = path.join(claims, "zz-broken.json");
  fs.writeFileSync(broken, "{ incomplete");
  const logged: string[] = [];
  expect(() => recoverRunMail(dir, { onUnreadableClaim: name => logged.push(name) })).toThrow(/Invalid recovery claim/);
  expect(logged).toEqual(["zz-broken.json"]);
  expect(fs.readFileSync(broken, "utf8")).toBe("{ incomplete");
  expect(loadClaim(dir, unfinished.id).status).toBe("claimed");
  expect(fs.existsSync(input.file)).toBe(true);
  expect(fs.existsSync(path.join(path.dirname(input.file), "read", "first.md"))).toBe(false);
});

it("distinguishes a missing claims directory from one that cannot be enumerated", () => {
  expect(recoverRunMail(dir).ready).toEqual([]);
  const claims = path.join(dir, "mail", "claims");
  fs.mkdirSync(path.dirname(claims), { recursive: true });
  fs.symlinkSync("claims", claims);
  expect(() => recoverRunMail(dir)).toThrow();
});

it.each(["redo", "missing draft", "different agent", "committed", "output_ready"])("limits damaged metadata recovery to a verified draft-only redo (%s)", mode => {
  const input = mail("original");
  const good = claimMessages(dir, "editor", [input]);
  const goodAttempt = beginAttempt(dir, good.id);
  if (mode !== "missing draft") {
    const parked = attemptOutboxDir(dir, goodAttempt.id);
    fs.mkdirSync(parked, { recursive: true });
    fs.writeFileSync(path.join(parked, "draft.md"), "Draft");
  }
  const broken = claimMessages(dir, mode === "different agent" ? "writer" : "editor", [input]);
  beginAttempt(dir, broken.id);
  const damaged = path.join(dir, "mail", "claims", broken.id + ".json");
  fs.writeFileSync(damaged, "{ broken");
  const other = mail("other");
  if (mode === "committed") committed([other]);
  if (mode === "output_ready") ready("editor", other);
  if (mode === "redo") {
    const rec = recoverRunMail(dir);
    expect(rec.interrupted.map(i => i.attempt.id)).toEqual([goodAttempt.id]);
    expect(rec.abandoned.map(c => c.id)).toEqual([good.id]);
  } else {
    expect(() => recoverRunMail(dir)).toThrow(/Invalid recovery claim/);
    expect(loadClaim(dir, good.id).status).toBe("claimed");
  }
  expect(fs.readFileSync(damaged, "utf8")).toBe("{ broken");
  expect(fs.existsSync(input.file)).toBe(true);
  expect(fs.existsSync(other.file)).toBe(true);
});

it.each(["reopen", "committed", "output_ready", "wrong recipient", "missing sibling record"])("checks failed draft evidence again before reopening (%s)", mode => {
  const input = mail("original");
  const good = claimMessages(dir, "editor", [input]);
  const bad = claimMessages(dir, "editor", [input]);
  for (const claim of [good, bad]) {
    const attempt = beginAttempt(dir, claim.id);
    if (claim === good) {
      const parked = attemptOutboxDir(dir, attempt.id);
      fs.mkdirSync(parked, { recursive: true });
      fs.writeFileSync(path.join(parked, "draft.md"), "Draft");
    }
    finishAttempt(dir, attempt.id, "failed", { parked: claim === good ? ["draft.md"] : [] });
    abandonClaim(dir, claim.id);
  }
  const damaged = path.join(dir, "mail", "claims", bad.id + ".json");
  fs.writeFileSync(damaged, "{ broken");
  if (mode === "missing sibling record") {
    const orphan = attemptOutboxDir(dir, bad.id + "-a2");
    fs.mkdirSync(orphan, { recursive: true });
    const draft = path.join(orphan, "draft.md");
    fs.writeFileSync(draft, "Keep this draft");
    expect(() => recoverRunMail(dir)).toThrow(/claim|missing attempt/i);
    expect(fs.readFileSync(draft, "utf8")).toBe("Keep this draft");
    expect(fs.existsSync(input.file)).toBe(true);
    return;
  }
  expect(recoverRunMail(dir).interrupted).toEqual([]);
  const other = mail("other");
  if (mode === "committed") committed([other]);
  if (mode === "output_ready") ready("editor", other);
  if (mode === "wrong recipient") mail("original", "editor", undefined, "writer");
  if (mode === "reopen") {
    expect(recoverRunMail(dir).interrupted).toEqual([]);
    const redo = ready("editor", input);
    commitClaim(dir, redo.id);
    expect(recoverRunMail(dir).finalized).toEqual([]);
    const archived = path.join(path.dirname(input.file), "read", "original.md");
    fs.writeFileSync(archived, "---\n" + JSON.stringify({ ...input.meta, to: "writer" }) + "\n---\n\nSample.\n");
    expect(() => recoverRunMail(dir)).toThrow(/claim/i);
  } else {
    expect(() => recoverRunMail(dir)).toThrow(/claim/i);
    expect(fs.existsSync(input.file)).toBe(true);
  }
  expect(fs.existsSync(other.file)).toBe(true);
  expect(fs.readFileSync(damaged, "utf8")).toBe("{ broken");
});

it.each(["claimed", "abandoned"])("blocks replay of an orphaned attempt draft before changing a %s claim", status => {
  const input = mail("pending");
  const claim = claimMessages(dir, "editor", [input]);
  const attempt = beginAttempt(dir, claim.id);
  const drafts = attemptOutboxDir(dir, attempt.id);
  fs.mkdirSync(drafts, { recursive: true });
  const file = path.join(drafts, "draft.md");
  fs.writeFileSync(file, "Preserve this draft");
  if (status === "abandoned") abandonClaim(dir, claim.id);
  fs.unlinkSync(path.join(dir, "mail", "attempts", attempt.id + ".json"));
  const before = loadClaim(dir, claim.id);
  expect(() => recoverRunMail(dir)).toThrow(/missing attempt/i);
  expect(loadClaim(dir, claim.id)).toEqual(before);
  expect(fs.readFileSync(file, "utf8")).toBe("Preserve this draft");
  expect(fs.existsSync(input.file)).toBe(true);
});
