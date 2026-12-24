// Offline validator and statistics for the human trials frozen in docs/evaluations/issue-378.md.
// Exit code: 0 target met, 1 not met or sample not as frozen, 2 invalid input.
import assert from "node:assert/strict";
import fs from "node:fs";
import { z } from "zod";

const DEVICES = ["390x844", "1440x900"];
const SAMPLE = 20;
const TARGET_MS = 3000;
const TIMEOUT_MS = 30_000;

// The frozen table is the only source of case IDs and answers.
const spec = fs.readFileSync(new URL("../docs/evaluations/issue-378.md", import.meta.url), "utf8");
const answers = new Map([...spec.matchAll(/^\| ([a-z-]+) \| (.+?) \| (.+?) \| (.+?) \|/gm)]
  .map(([, id, ...cells]) => [id, cells]));
assert.equal(answers.size, 16, "凍結答案表應有 16 個案例");

const ms = z.number().int().nonnegative();
const recordSchema = z.strictObject({
  participant: z.string().regex(/^[A-Za-z0-9_-]+$/, "須為匿名代號（英數、_、-）"),
  device: z.enum(DEVICES),
  case: z.enum([...answers.keys()]),
  t0: ms,
  t1: ms.nullable(),
  t2: ms.nullable(),
  first_answers: z.array(z.string()).length(3),
  first_wrong: z.number().int().min(0).max(3),
  first_screen_complete: z.boolean(),
  timed_out: z.boolean(),
}).superRefine((r, ctx) => {
  const check = (ok, message) => ok || ctx.addIssue({ code: "custom", message });
  check(r.first_screen_complete === (r.t1 !== null), "首屏完整時才有 t1，否則 t1 須為 null");
  check(r.timed_out === (r.t2 === null), "逾時的 t2 須為 null，未逾時須有 t2");
  check(!r.timed_out || r.first_wrong > 0, "首次三答全對不可記為逾時");
  check(r.t1 === null || r.t1 >= r.t0, "t1 早於 t0");
  check(r.t2 === null || r.t2 >= (r.t1 ?? r.t0), "t2 早於 t1 或 t0");
  check(r.t1 === null || r.t2 === null || r.t2 - r.t1 <= TIMEOUT_MS, "超過 30 秒須記為逾時");
  const given = r.first_answers.map((answer) => answer.trim());
  const exact = given.filter((answer, i) => answer === answers.get(r.case)[i]).length;
  check(r.first_wrong >= given.filter((answer) => !answer).length, "空白答案須計為錯答");
  check(r.first_wrong <= 3 - exact, "與凍結答案相同的回答不可計為錯答");
});

function load(file) {
  const records = [];
  const errors = [];
  const seen = new Set();
  const deviceOf = new Map();
  fs.readFileSync(file, "utf8").split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    const fail = (message) => errors.push(`第 ${i + 1} 行：${message}`);
    let value;
    try { value = JSON.parse(line); } catch { return fail("不是有效的 JSON"); }
    const { data, error } = recordSchema.safeParse(value);
    if (error) return fail(error.issues.map((issue) => [issue.path.join("."), issue.message].filter(Boolean).join(" ")).join("；"));
    const key = `${data.participant}/${data.case}`;
    if (seen.has(key)) fail("同一受試者的案例重複");
    if ((deviceOf.get(data.participant) ?? data.device) !== data.device) fail("同一受試者出現在兩種裝置");
    seen.add(key);
    deviceOf.set(data.participant, data.device);
    records.push(data);
  });
  return { records, errors };
}

/** Nearest-rank p90. A missing t1 is Infinity, so the failed trial stays in the sample. */
const p90 = (values) => values.sort((a, b) => a - b)[Math.ceil(0.9 * values.length) - 1];
const show = (value) => value === undefined ? "待測" : Number.isFinite(value) ? value : "無法計算";

function report(records) {
  let sampled = DEVICES.every((device) =>
    new Set(records.filter((r) => r.device === device).map((r) => r.participant)).size === SAMPLE);
  let met = true;
  const rows = [];
  for (const id of answers.keys()) for (const device of DEVICES) {
    const group = records.filter((r) => r.case === id && r.device === device);
    const n = group.length;
    const render = p90(group.map((r) => r.t1 === null ? Infinity : r.t1 - r.t0));
    const read = p90(group.map((r) => r.t1 === null ? Infinity : r.t2 === null ? TIMEOUT_MS : r.t2 - r.t1));
    const wrong = group.filter((r) => r.first_wrong > 0).length;
    const failed = group.filter((r) => r.t1 === null).length;
    sampled &&= n === SAMPLE;
    met &&= failed === 0 && read <= TARGET_MS;
    rows.push([id, device, n, show(render), show(read), n ? `${wrong}/${n}` : "待測", failed, group.filter((r) => r.timed_out).length]);
  }
  const header = ["ID", "裝置", "n", "t1−t0 p90 (ms)", "t2−t1 p90 (ms)", "首次錯答", "首屏失敗", "逾時"];
  console.log([header, header.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n"));
  console.log(`\n判定：${!sampled ? "樣本不符，無法判定（每裝置須恰為 20 人，各做全部 16 案例）" : met ? "達標" : "未達標"}`);
  return sampled && met;
}

try {
  assert.equal(process.argv.length, 3, "缺少紀錄檔");
  const { records, errors } = load(process.argv[2]);
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 2;
  } else process.exitCode = report(records) ? 0 : 1;
} catch (error) {
  console.error(`${error.message}\n用法：node scripts/issue-378-stats.mjs <records.jsonl>`);
  process.exitCode = 2;
}
