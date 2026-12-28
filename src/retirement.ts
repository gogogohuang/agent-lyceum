import { dirname, join } from "node:path";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import { type ClaimRecord, deterministicId, mailDir, parseMailEvidence } from "./message-store.js";

export function checkRetirement(runDir: string, claim: ClaimRecord): void {
  const expected = claim.retirement;
  if (expected === undefined) return;
  const invalid = new Error("Missing or changed verification request. Do not replay.");
  if (!expected || claim.files.length !== 1 || expected.to !== claim.agent ||
      typeof expected.source !== "string" || !expected.source.startsWith("local-timeout:") ||
      expected.id !== deterministicId(expected.source, claim.agent) ||
      typeof expected.file !== "string" || !/^\d{8}T\d{9}Z-user-[a-f0-9]{8}\.md$/.test(expected.file) ||
      !expected.file.endsWith("-" + expected.id + ".md") || typeof expected.body !== "string") throw invalid;
  const read = (file: string) => {
    const data = readRegularFileCappedNoFollow(file, 64 * 1024, { singleLink: true });
    if (!data.ok || data.truncated || data.size !== data.buf.length) throw invalid;
    return data.buf;
  };
  const raw = read(join(mailDir(runDir), "journal.jsonl"));
  const text = raw.toString("utf8");
  if (!text.endsWith("\n") || !Buffer.from(text).equals(raw)) throw invalid;
  confirmRetirement(expected, text.slice(0, -1).split("\n"), read(join(dirname(claim.files[0]!), expected.file)));
}

export function confirmRetirement(
  expected: {
    source: string;
    to: string;
    id: string;
    file: string;
    created: string;
    body: string;
  },
  journal: readonly string[],
  actual: Buffer,
): void {
  const error = "retirement evidence missing or inconsistent";
  const { source, to, id, file, created, body } = expected;

  const intent = JSON.stringify({ t: "intent", source, to, msg_id: id, file, created });
  const delivered = JSON.stringify({ t: "delivered", source, to });

  // 收集所有涉及本次投遞的原始記錄：相同 source 與 to，或引用相同 msg_id 或 file。
  const related: string[] = [];
  for (const line of journal) {
    const parsed: unknown = parseMailEvidence(Buffer.from(line), new Error(error));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(error);
    }

    const record = parsed as Record<string, unknown>;
    if (
      (record.source === source && record.to === to) ||
      record.msg_id === id ||
      record.file === file
    ) {
      related.push(line);
    }
  }

  // 相關記錄必須恰為 intent、delivered 兩筆，且順序與序列化完全一致。
  if (related.length !== 2 || related[0] !== intent || related[1] !== delivered) {
    throw new Error(error);
  }

  // 既存驗收請求必須逐位元組一致。
  if (!Buffer.from(body, "utf8").equals(actual)) {
    throw new Error(error);
  }
}
