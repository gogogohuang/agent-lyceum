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
    fields(row, "id version " + key);
    requireValid(id(row.id) && !byId.has(row.id) && text(row.version) && text(row[key]));
    byId.set(row.id, row);
  }
  return byId;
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
  const exclusions = c.paths.filter(p => intent.exclude.includes(p.value))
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
        s.text.includes(t.quote) && t.quote.includes(p.value) && !ambiguous(t.quote));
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

function preserves(previous, intent, authority) {
  const old = previous.intent;
  const snapshots = sourcesById(authority.sources, "text");
  for (const prior of previous.authority.sources) {
    const current = snapshots.get(prior.id);
    requireValid(current && current.version === prior.version && current.text === prior.text);
  }
  const a = old.contract;
  const b = intent.contract;
  requireValid(b.revision === a.revision + 1 && authority.at >= previous.authority.at &&
    old.request === intent.request && subset(old.clarifications, intent.clarifications) &&
    subset(old.sources, intent.sources) && subset(intent.allow, old.allow) && subset(old.exclude, intent.exclude) &&
    (!a.readOnly || b.readOnly) && subset(a.deny, b.deny) &&
    old.criteria.every(x => intent.criteria.some(y => x.id === y.id && x.expected === y.expected)));
  for (const p of a.paths) {
    if (intent.exclude.includes(p.value) || intent.allow.includes(p.value))
      requireValid(b.paths.some(q => q.value === p.value && p.id === q.id && p.kind === q.kind));
  }
  for (const u of b.units.filter(writes)) {
    requireValid(a.units.some(v => u.id === v.id && u.role === v.role && u.phase === v.phase &&
      u.action === v.action && subset(u.pathIds, v.pathIds)));
  }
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
  if (previous) preserves(previous, intent, authority);
  else requireValid(intent.contract.revision === 1);
  return { intent, authority, text: task.slice(0, start) + "\n" + JSON.stringify(intent) + "\n" + task.slice(end) };
}
