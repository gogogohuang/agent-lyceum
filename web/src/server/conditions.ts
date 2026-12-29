// All untrusted prose stays here. Only fixed descriptions and source positions
// cross the Runtime boundary. A matching report is still a claim, not a test.
type Clause = {
  ref: string;
  text: string;
  pairs: Set<string>;
};

function normalize(text: string) {
  return text
    .normalize("NFKC")
    .trim()
    .replace(/^(?:[-*+] |\d+[.)] |AC\d+\b[.: ]*)/i, "")
    .replace(/^(?:請問|請|是否|需要|必須|已實作|已將|已把)/, "")
    .replace(/(?:了嗎|嗎|呢|了)$/, "")
    .replace(/\s+/g, " ");
}

function clause(ref: string, text: string): Clause {
  const pairs = new Set<string>();
  // Treat identifiers and numbers as units. A shared substring of a
  // different identifier must not make an unrelated question eligible.
  const units = text.match(/[a-zA-Z0-9_]+|[^\s]/gu) ?? [];
  for (let i = 1; i < units.length; i++) pairs.add(JSON.stringify([units[i - 1], units[i]]));
  return { ref, text, pairs };
}

function items(source: string, kind: "需求" | "成果" | "提問") {
  const lines = source.slice(0, 16000).split(/\r?\n/);
  if (source.length > 16000) lines.pop();
  const section =
    kind === "需求" ? /^##\s+(?:Acceptance criteria|驗收條件|驗收標準)\s*$/i : /^##\s+(?:Result|成果|結果)\s*$/i;
  const start = lines.findIndex((line) => section.test(line));
  const list: Clause[] = [];
  for (let i = start + 1; i < lines.length && list.length < 64; i++) {
    const line = lines[i]!.trim();
    if (start >= 0 && /^#{1,2}\s/.test(line)) break;
    if (kind === "成果" && /^##\s+(?:Not done|未完成|未驗證|剩餘工作)\s*$/i.test(line)) break;
    if (!line || /^(?:#|\*\*Outcome|\{|\[\{)/.test(line)) continue;
    const parts = line.split(/[，。！？；、;?]|!(?!=)|,\s|\.\s|以及|並且/);
    for (const [j, part] of parts.entries()) {
      const text = normalize(part);
      if (text.length < 2 || text.length > 320) continue;
      list.push(clause(`${kind} L${i + 1}.${j + 1}`, text));
      if (list.length === 64) break;
    }
  }
  return list;
}

// Rank candidates by shared adjacent characters. Never turn similarity,
// containment or a common topic into evidence of equivalence.
function similarity(a: Clause, b: Clause) {
  if (a.text === b.text) return 1;
  let common = 0;
  for (const pair of a.pairs) if (b.pairs.has(pair)) common++;
  return common ? (2 * common) / (a.pairs.size + b.pairs.size) : 0;
}

function difference(a: string, b: string) {
  if (a === b) return "文字相符";
  const numbers = (s: string) => JSON.stringify(s.match(/\d+(?:\.\d+)?/g));
  if (numbers(a) !== numbers(b)) return "數值不同";
  if ([...a].sort().join("") === [...b].sort().join("")) return "字序不同";
  if (a.includes(b)) return "只提及部分條件";
  if (b.includes(a)) return "另有文字，須核對限定或否定";
  let prefix = 0;
  let suffix = 0;
  while (a[prefix] === b[prefix]) prefix++;
  while (a.at(-1 - suffix) === b.at(-1 - suffix)) suffix++;
  if (prefix >= 2 && suffix >= 2) return "中間條件不同";
  if (suffix >= 2) return "前段條件不同";
  if (prefix >= 2) return "後段條件不同";
  return "條件文字不同";
}

function describe({ text }: Clause) {
  const labels = [
    /首頁/.test(text) && "首頁",
    /待回答|待答|未回答/.test(text) && "待回答",
    /進行中/.test(text) && "進行中",
    /最近完成/.test(text) && "最近完成",
    /置頂|排第一|優先顯示/.test(text) && "置頂",
    /置底|排最後/.test(text) && "置底",
    /禁止|不得|不可|不要|不允許|不顯示|未完成|尚未|沒有|未實作|\b(?:not|never|without)\b/i.test(text) && "否定",
    /至少|不低於|>=|≥/.test(text) && "下限",
    /最多|不超過|至多|<=|≤/.test(text) && "上限",
  ].filter(Boolean);
  return labels.length ? `（${labels.join("、")}）` : "";
}

function compare(item: Clause, results: Clause[]) {
  const ranked = results
    .map((result) => ({ result, score: similarity(item, result) }))
    .filter((row) => row.score >= 0.2)
    .sort((a, b) => b.score - a.score);
  const evidence = ranked.slice(0, 2).map(({ result }) => {
    const finding = difference(item.text, result.text);
    const missing = item.text === result.text ? "，仍需驗收" : "，此句無相符證據";
    return `${result.ref}${describe(result)} ${finding}${missing}`;
  });
  return `${item.ref}${describe(item)} → ${evidence.join(" / ") || "未找到相關成果證據"}`;
}

export function compareConditions(task: string, readResult: () => string, question: string, includeAll: boolean) {
  const requirements = items(task, "需求");
  const queries = items(question, "提問");
  const ranked = requirements
    .map((item) => ({
      item,
      score: Math.max(0, ...queries.map((q) => similarity(item, q))),
    }))
    .sort((a, b) => b.score - a.score);
  const specific = ranked.filter((row) => row.score >= 0.3);
  if (!includeAll && !specific.length) return;
  const results = items(readResult(), "成果");
  const selected = includeAll ? ranked : specific;
  const rows = selected.slice(0, 8).map(({ item }) => compare(item, results));
  if (selected.length > 8) rows.push("尚有條件未列出，請指定條件再問。");
  if (!rows.length) rows.push("無可比對的需求條件，無法判定。");
  // A question may suggest a different condition than the actual requirement.
  const target = ranked[0]?.item;
  const query = target && queries.find((q) => similarity(q, target) >= 0.3);
  if (target && query) {
    rows.push(
      `${query.ref}${describe(query)} 對照 ${target.ref}：${difference(target.text, query.text)}。提問不算成果證據。`,
    );
  }
  return rows;
}
