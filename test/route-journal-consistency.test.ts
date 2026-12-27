import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deliverOnce } from "../src/mailbox.js";
import { RouteJournal } from "../src/message-store.js";

let dir: string, log: string;
const plan = { source: "row", to: "reader", msg_id: "one", file: "one.md", created: "2026-12-27T00:00:00Z" };
const receipt = JSON.stringify({ t: "delivered", source: plan.source, to: plan.to }) + "\n";
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "journal-consistency-"));
  fs.mkdirSync(path.join(dir, "mail"));
  log = path.join(dir, "mail", "journal.jsonl");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it("does not redeliver or rewrite a delivery without a preceding plan, even after reopening", () => {
  fs.writeFileSync(log, receipt);
  const inboxRoot = path.join(dir, "inbox");
  const project = { paths: { inboxRoot } } as Parameters<typeof deliverOnce>[0];
  for (let i = 0; i < 2; i++) {
    const journal = new RouteJournal(dir);
    expect(() => deliverOnce(project, journal, plan.source, {
      from: "writer", to: plan.to, type: "task", subject: "List", body: "Sort names",
    })).toThrow(/delivered without intent/i);
    expect(() => journal.intent(plan)).toThrow(/delivered without intent/i);
    expect(fs.existsSync(inboxRoot)).toBe(false);
    expect(fs.readFileSync(log, "utf8")).toBe(receipt);
  }
});

it("blocks only the inconsistent pair, even if a plan appears too late", () => {
  fs.writeFileSync(log, receipt + JSON.stringify({ t: "intent", ...plan }) + "\n");
  const journal = new RouteJournal(dir);
  expect(journal.get("row", "other")).toBeUndefined();
  expect(journal.get("other", "reader")).toBeUndefined();
  expect(() => journal.get("row", "reader")).toThrow(/delivered without intent/i);
});

it("requires a plan before appending a receipt and replays valid pairs", () => {
  const journal = new RouteJournal(dir);
  expect(() => journal.delivered("row", "reader")).toThrow(/delivered without intent/i);
  expect(fs.existsSync(log)).toBe(false);
  journal.intent(plan);
  expect(new RouteJournal(dir).get("row", "reader")?.delivered).toBe(false);
  journal.delivered("row", "reader");
  expect(new RouteJournal(dir).get("row", "reader")?.delivered).toBe(true);
});

it("兩筆中文書單交錯紀錄經多次重新開啟後狀態獨立，補送後各只完成一次", () => {
  const pending = { ...plan, source: "書單・甲", to: "讀者・小林", msg_id: "書單-甲", file: "書單-甲.md" };
  const done = { ...plan, source: "書單・乙", to: "讀者・小陳", msg_id: "書單-乙", file: "書單-乙.md" };
  const routes = [pending, done];
  const sent: string[] = [];

  // 寄出信件並寫入送達紀錄；"wx" 讓重複寄送同一檔案時直接失敗。
  const send = (r: typeof plan) => {
    fs.writeFileSync(`${dir}/mail/${r.file}`, `書單內容：${r.msg_id}`, { flag: "wx" });
    fs.appendFileSync(log, JSON.stringify({ t: "delivered", source: r.source, to: r.to }) + "\n");
    sent.push(r.msg_id);
  };

  // 交錯順序：甲 intent → 乙 intent → 乙 delivered，甲仍待寄。
  const first = new RouteJournal(dir);
  first.intent(pending);
  first.intent(done);
  send(done);

  // 多次重新開啟只讀取，不得改變紀錄或互相影響狀態。
  const before = fs.readFileSync(log, "utf8");
  for (let i = 0; i < 3; i++) {
    const reopened = new RouteJournal(dir);
    expect(reopened.get(pending.source, pending.to)).toMatchObject({ ...pending, delivered: false });
    expect(reopened.get(done.source, done.to)).toMatchObject({ ...done, delivered: true });
    expect(reopened.get(pending.source, done.to)).toBeUndefined();
    expect(fs.readFileSync(log, "utf8")).toBe(before);
  }

  // 每輪都重新開啟並只補送待寄者；第二輪起不應再寄任何信。
  for (let i = 0; i < 3; i++) {
    const reopened = new RouteJournal(dir);
    for (const r of routes) {
      const entry = reopened.get(r.source, r.to);
      expect(entry).toBeDefined();
      if (!entry!.delivered) send(r);
    }
    expect(sent).toEqual([done.msg_id, pending.msg_id]);
  }

  const final = new RouteJournal(dir);
  const records = fs
    .readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { t: string; source: string; to: string });
  expect(records).toHaveLength(4);
  for (const r of routes) {
    expect(final.get(r.source, r.to)).toMatchObject({ ...r, delivered: true });
    const own = records.filter((x) => x.source === r.source && x.to === r.to);
    expect(own.map((x) => x.t)).toEqual(["intent", "delivered"]);
    expect(fs.readFileSync(`${dir}/mail/${r.file}`, "utf8")).toBe(`書單內容：${r.msg_id}`);
  }
});

it("surfaces EIO on open without altering the log, then reopens", () => {
  const writer = new RouteJournal(dir);
  writer.intent(plan);
  writer.delivered(plan.source, plan.to);
  const original = fs.readFileSync(log);
  const realRead = fs.readFileSync;
  const eio = Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });

  const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((
    ...args: Parameters<typeof fs.readFileSync>
  ) => {
    if (args[0] === log) throw eio;
    return realRead(...args);
  }) as typeof fs.readFileSync);

  try {
    expect(() => new RouteJournal(dir)).toThrow(eio);
    expect(spy).toHaveBeenCalledWith(log, "utf8");
  } finally {
    spy.mockRestore();
  }

  expect(fs.readFileSync(log).equals(original)).toBe(true);
  expect(new RouteJournal(dir).get(plan.source, plan.to)?.delivered).toBe(true);
});

it("treats only a confirmed missing journal as new", () => {
  expect(new RouteJournal(dir).get(plan.source, plan.to)).toBeUndefined();
  fs.writeFileSync(log, receipt);
  const missing = Object.assign(new Error("transient missing file"), { code: "ENOENT" });
  const spy = vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => { throw missing; });
  try {
    expect(() => new RouteJournal(dir)).toThrow(missing);
  } finally {
    spy.mockRestore();
  }
  expect(() => new RouteJournal(dir).get(plan.source, plan.to)).toThrow(/delivered without intent/i);
});
