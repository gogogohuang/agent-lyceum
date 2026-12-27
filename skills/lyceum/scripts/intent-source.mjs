import { scopeMatcher } from "./intent-scope.mjs";

// Installed Skills run without the CLI's dependencies. Mirror intent-contract.ts
// at the Host boundary; Core still admits the root and enforces file scope.
const requireValid = ok => { if (!ok) throw Error("Invalid Host intent"); };
const text = x => typeof x === "string" && !!x.trim();
const id = x => text(x) && !/\s/u.test(x);
const tick = n => Number.isSafeInteger(n) && n >= 0;
const list = (xs, valid) => Array.isArray(xs) && xs.every(valid);
const unique = xs => new Set(xs).size === xs.length;
const strings = (xs, valid) => list(xs, valid) && unique(xs);
const subset = (xs, ys) => xs.every(x => ys.includes(x));
const action = x => ["write-product", "write-test", "verify", "read"].includes(x);
const writes = u => u.action === "write-product" || u.action === "write-test";
function fields(value, keys) {
  const names = keys.split(" ");
  requireValid(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value, k)));
}
function relative(value) {
  requireValid(text(value));
  const path = value.replace(/^(?:\.\/)+/, "");
  requireValid(text(path) && !/^[a-z]:/i.test(path) && !/[\\\0]/.test(path) &&
    path.split("/").every(p => p && p !== "." && p !== ".."));
  return path;
}

function section(task, heading) {
  const start = heading.index + heading[0].length;
  const body = task.slice(start).split(/^[ \t]*#{1,2}[ \t]+/m, 1)[0];
  // JSON.parse would silently discard earlier duplicate keys. Count all
  // member separators outside strings before and after decoding instead.
  const count = s => s.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length;
  const value = JSON.parse(body);
  requireValid(count(body) === count(JSON.stringify(value)));
  return { value, start, end: start + body.length };
}

function sourcesById(rows, key) {
  requireValid(Array.isArray(rows) && rows.length > 0);
  const byId = new Map();
  for (const row of rows) {
    const decision = key === "text" && Object.hasOwn(row, "decision");
    fields(row, "id version " + key + (decision ? " decision" : ""));
    requireValid(!decision || row.decision === "user-scope");
    requireValid(id(row.id) && !byId.has(row.id) && text(row.version) && text(row[key]));
    byId.set(row.id, row);
  }
  return byId;
}

// Check the declared rule, not substrings inside its name. Keep the
// conservative mixed-clause check for text outside the cited target.
export function validTarget(rule, excluded, quote) {
  if (!scopeMatcher([rule], excluded)) return false;
  const start = quote.indexOf(rule.value);
  if (start < 0) return false;
  const before = quote.slice(0, start);
  const after = quote.slice(start + rule.value.length);
  const rest = [before.endsWith("./") ? before.slice(0, -2) : before, after];
  if (rest[0].endsWith("/") || after.startsWith("/")) return false;
  return excluded.every(p => {
    const prefix = p.kind === "glob" ? p.value.split(/[*?]/u)[0] : p.value;
    return !prefix || rest.every(part => !part.includes(prefix));
  });
}

function validate(intent, authority) {
  fields(authority, "revision at readOnly deny sources" + (Object.hasOwn(authority, "targets") ? " targets" : ""));
  const c = intent.contract;
  fields(c, "version revision readOnly deny sources paths units");
  requireValid(c.version === 1 && tick(c.revision) && c.revision > 0 && c.revision === authority.revision &&
    tick(authority.at) && typeof c.readOnly === "boolean" && typeof authority.readOnly === "boolean" &&
    (!authority.readOnly || c.readOnly) && strings(c.deny, action) &&
    strings(authority.deny, action) && subset(authority.deny, c.deny));
  const snapshots = sourcesById(authority.sources, "text");
  const citations = sourcesById(c.sources, "quote");
  requireValid(snapshots.size === citations.size && citations.size === intent.sources.length);
  for (const key of intent.sources) {
    const s = snapshots.get(key);
    const citation = citations.get(key);
    requireValid(s && citation && s.version === citation.version && s.text.includes(citation.quote));
  }

  const rules = new Set([...intent.allow, ...intent.exclude]);
  const allowed = new Set(intent.allow);
  const paths = new Map();
  requireValid(Array.isArray(c.paths) && rules.size === intent.allow.length + intent.exclude.length);
  for (const p of c.paths) {
    fields(p, "id sourceId value kind");
    p.value = relative(p.value);
    requireValid(id(p.id) && !paths.has(p.id) && rules.delete(p.value) && citations.has(p.sourceId) &&
      ["literal", "directory", "glob"].includes(p.kind));
    paths.set(p.id, p.value);
  }
  requireValid(!rules.size && Array.isArray(c.units) && c.units.length && unique(c.units.map(u => u.id)));
  const excluded = c.paths.filter(p => intent.exclude.includes(p.value));
  const exclusions = excluded
    .map(p => p.kind === "glob" ? p.value.split(/[*?]/u)[0] : p.value);
  const ambiguous = s => exclusions.some(prefix => prefix && s.includes(prefix));
  const targets = authority.targets;
  if (targets !== undefined) {
    requireValid(Array.isArray(targets) && targets.length === c.units.reduce((n, u) => n + u.pathIds.length, 0));
    for (const t of targets) {
      fields(t, "unitId pathId action sourceId version quote");
      const p = c.paths.find(p => p.id === t.pathId);
      const s = snapshots.get(t.sourceId);
      requireValid(p && s && p.sourceId === t.sourceId && s.version === t.version && text(t.quote) &&
        s.text.includes(t.quote) && validTarget(p, excluded, t.quote));
    }
  }
  for (const u of c.units) {
    fields(u, "id sourceId role phase action pathIds capabilities");
    requireValid(id(u.id) && id(u.role) && id(u.phase) && citations.has(u.sourceId) &&
      action(u.action) && !c.deny.includes(u.action) && strings(u.pathIds, id) &&
      (writes(u) ? !c.readOnly && u.pathIds.length && u.pathIds.every(k => allowed.has(paths.get(k))) : !u.pathIds.length));
    for (const key of u.pathIds) {
      if (targets) requireValid(targets.filter(t => t.unitId === u.id && t.pathId === key &&
        t.action === u.action && t.sourceId === u.sourceId).length === 1);
      else requireValid(!exclusions.includes("") && [snapshots.get(u.sourceId).text, intent.request].every(value =>
        !ambiguous(value.split(paths.get(key)).join(""))));
    }
    requireValid(Array.isArray(u.capabilities) && unique(u.capabilities.map(f => f.name)));
    for (const f of u.capabilities) {
      fields(f, "name state sourceId at");
      requireValid(text(f.name) && ["confirmed", "unconfirmed"].includes(f.state) &&
        citations.has(f.sourceId) && tick(f.at) && f.at <= authority.at);
    }
  }
}

// Called after structural and target validation at both boundaries. Only a
// new Host-attested user answer can introduce a new write unit and rule.
export function preserves(previous, intent, authority) {
  const old = previous.intent;
  const a = old.contract;
  const b = intent.contract;
  const prior = previous.authority;
  if (b.revision !== a.revision + 1 || authority.at < prior.at ||
      old.request !== intent.request || !old.clarifications.every((x, i) => intent.clarifications[i] === x) ||
      !subset(old.exclude, intent.exclude) || (a.readOnly && !b.readOnly) || !subset(a.deny, b.deny) ||
      !old.criteria.every(x => intent.criteria.some(y => x.id === y.id && x.expected === y.expected)) ||
      !prior.sources.every(x => authority.sources.some(y => x.id === y.id && x.version === y.version &&
        x.text === y.text && x.decision === y.decision)) ||
      !a.sources.every(x => b.sources.some(y => x.id === y.id && x.quote === y.quote))) return false;

  const added = new Set(intent.allow.filter(value => !old.allow.includes(value)));
  const decisions = new Set(authority.sources.filter(s =>
    s.decision === "user-scope" && authority.at > prior.at && !old.sources.includes(s.id) &&
    !old.clarifications.includes(s.text) && intent.clarifications.slice(old.clarifications.length).includes(s.text) &&
    !prior.sources.some(p => p.version === s.version || p.text.includes(s.text)) &&
    b.sources.some(c => c.id === s.id && c.quote === s.text)
  ).map(s => s.id));
  for (const p of b.paths) {
    const before = a.paths.find(q => q.value === p.value || q.id === p.id);
    if (before && (before.id !== p.id || before.kind !== p.kind || before.value !== p.value ||
        before.sourceId !== p.sourceId)) return false;
    if (added.has(p.value) && (!decisions.has(p.sourceId) ||
        !authority.targets?.some(t => t.pathId === p.id))) return false;
  }
  for (const u of b.units) {
    const v = a.units.find(x => x.id === u.id);
    if (v && (u.role !== v.role || u.phase !== v.phase || u.action !== v.action ||
        u.sourceId !== v.sourceId || !subset(u.pathIds, v.pathIds))) return false;
    if (!writes(u)) continue;
    if (!v && (!decisions.has(u.sourceId) || !u.pathIds.every(id =>
      b.paths.some(p => p.id === id && added.has(p.value) && p.sourceId === u.sourceId)))) return false;
    if (v && prior.targets && !u.pathIds.every(id => authority.targets?.some(t =>
      t.unitId === u.id && t.pathId === id && prior.targets.some(x =>
        x.unitId === u.id && x.pathId === id && x.quote === t.quote)))) return false;
  }
  return true;
}

// Only for a Host-authored task document, never issue bodies, mail or query text.
// null denotes a legacy document, which supplies no structured grant.
export function readHostIntent(task, previous = null) {
  const headings = [...task.matchAll(/^[ \t]*##[ \t]*Intent\b[^\r\n]*/gim)];
  if (!headings.length && !previous) return null;
  const roots = headings.filter(h => /^[ \t]*##[ \t]+Intent[ \t]*$/i.test(h[0]));
  const authorities = headings.filter(h => /^[ \t]*##[ \t]+Intent[ \t]+Authority[ \t]*$/i.test(h[0]));
  requireValid(roots.length === 1 && authorities.length <= 1 && headings.length === 1 + authorities.length);
  const { value: intent, start, end } = section(task, roots[0]);
  const structured = Object.hasOwn(intent, "contract");
  fields(intent, "request clarifications assumptions sources allow exclude criteria" + (structured ? " contract" : ""));
  requireValid(text(intent.request) && list(intent.clarifications, text) && list(intent.assumptions, text) &&
    strings(intent.sources, text) && intent.sources.length && list(intent.allow, text) && list(intent.exclude, text) &&
    Array.isArray(intent.criteria) && intent.criteria.length && unique(intent.criteria.map(x => x.id)));
  for (const x of intent.criteria) {
    fields(x, "id expected");
    requireValid(id(x.id) && text(x.expected));
  }
  intent.allow = intent.allow.map(relative);
  intent.exclude = intent.exclude.map(relative);
  requireValid(unique(intent.allow) && unique(intent.exclude));
  if (!structured && !authorities.length && !previous) return null;
  requireValid(structured && authorities.length === 1);
  const authority = section(task, authorities[0]).value;
  validate(intent, authority);
  if (previous) requireValid(preserves(previous, intent, authority));
  else requireValid(intent.contract.revision === 1);
  return { intent, authority, text: task.slice(0, start) + "\n" + JSON.stringify(intent) + "\n" + task.slice(end) };
}
