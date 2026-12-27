import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { claimMessages, commitClaim, loadClaim, recoverRunMail, RouteJournal, setFaultHook } from "../src/message-store.js";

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
