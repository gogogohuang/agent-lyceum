import { scopeMatcher } from "./intent-scope.mjs";

// Installed Skills run without the CLI's dependencies. Mirror intent-contract.ts
// at the Host boundary; Core still admits the root and enforces file scope.
// Only these diagnostics may cross the launch boundary. Never forward parser
// errors, unknown field names, quotes or path values.
export class IntentError extends Error {}
function requireValid(ok, detail) {
  if (ok) return;
  if (!detail) throw Error("Invalid Host intent");
  throw new IntentError("Invalid Host intent: " + (typeof detail === "function" ? detail() : detail));
}

// IDs are untrusted too. Keep a structural locator even for missing or private IDs.
export function location(collection, index, key) {
  const label = collection === "units" ? "unit" : "path";
  const short = typeof key === "string" && /^[a-zA-Z0-9]{1,12}$/.test(key);
  return (short ? label + " " + key + " at " : "") + "contract." + collection + "[" + index + "]";
}

function sourceLocation(c, key) {
  for (const collection of ["paths", "units"]) {
    const rows = c[collection];
    if (!Array.isArray(rows)) continue;
    const index = rows.findIndex(row => row?.sourceId === key);
    if (index >= 0) return location(collection, index, rows[index]?.id) + " ";
  }
  return "";
}
const text = x => typeof x === "string" && !!x.trim();
const id = x => text(x) && !/\s/u.test(x);
const tick = n => Number.isSafeInteger(n) && n >= 0;
const list = (xs, valid) => Array.isArray(xs) && xs.every(valid);
const unique = xs => new Set(xs).size === xs.length;
const strings = (xs, valid) => list(xs, valid) && unique(xs);
const subset = (xs, ys) => xs.every(x => ys.includes(x));
const action = x => ["write-product", "write-test", "verify", "read"].includes(x);
const writes = u => u.action === "write-product" || u.action === "write-test";
function fields(value, keys, where) {
  const names = keys.split(" ");
  requireValid(value && typeof value === "object" && !Array.isArray(value), where + " must be an object.");
  const missing = names.find(k => !Object.hasOwn(value, k));
  requireValid(!missing, where + " missing required field " + missing + ".");
  requireValid(Object.keys(value).length === names.length, where + " contains unexpected fields.");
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
  for (const [i, row] of rows.entries()) {
    const decision = key === "text" && Object.hasOwn(row, "decision");
    fields(row, "id version " + key + (decision ? " decision" : ""),
      (key === "text" ? "authority" : "contract") + `.sources[${i}]`);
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
  fields(authority, "revision at readOnly deny sources" + (Object.hasOwn(authority, "targets") ? " targets" : ""), "authority");
  const c = intent.contract;
  fields(c, "version revision readOnly deny sources paths units", "contract");
  requireValid(c.version === 1 && tick(c.revision) && c.revision > 0 && c.revision === authority.revision &&
    tick(authority.at) && typeof c.readOnly === "boolean" && typeof authority.readOnly === "boolean" &&
    (!authority.readOnly || c.readOnly) && strings(c.deny, action) &&
    strings(authority.deny, action) && subset(authority.deny, c.deny));
  const snapshots = sourcesById(authority.sources, "text");
  const citations = sourcesById(c.sources, "quote");
  requireValid(snapshots.size === citations.size && citations.size === intent.sources.length);
  for (const [i, key] of intent.sources.entries()) {
    const s = snapshots.get(key);
    const citation = citations.get(key);
    requireValid(s && citation, `sources[${i}] must reference both a snapshot and a citation.`);
    requireValid(s.version === citation.version,
      () => `${sourceLocation(c, key)}sources[${i}] version must match the authority.`);
    requireValid(s.text.includes(citation.quote), `sources[${i}] quote must appear in the authority.`);
  }

  const rules = new Set([...intent.allow, ...intent.exclude]);
  const allowed = new Set(intent.allow);
  const paths = new Map();
  requireValid(Array.isArray(c.paths) && rules.size === intent.allow.length + intent.exclude.length);
  for (const [i, p] of c.paths.entries()) {
    const where = location("paths", i, p?.id);
    fields(p, "id sourceId value kind", where);
    p.value = relative(p.value);
    requireValid(id(p.id) && !paths.has(p.id) && rules.delete(p.value) && citations.has(p.sourceId) &&
      ["literal", "directory", "glob"].includes(p.kind), where + " needs a unique id, declared rule, cited source and valid kind.");
    paths.set(p.id, p.value);
  }
  requireValid(!rules.size && Array.isArray(c.units) && c.units.length && unique(c.units.map(u => u.id)));
  const excluded = c.paths.filter(p => intent.exclude.includes(p.value));
  const exclusions = excluded
    .map(p => p.kind === "glob" ? p.value.split(/[*?]/u)[0] : p.value);
  const ambiguous = s => exclusions.some(prefix => prefix && s.includes(prefix));
  // Check required fields before counting targets, which reads pathIds.length.
  for (const [i, u] of c.units.entries()) {
    fields(u, "id sourceId role phase action pathIds capabilities", location("units", i, u?.id));
  }
  const targets = authority.targets;
  if (targets !== undefined) {
    requireValid(Array.isArray(targets) && targets.length === c.units.reduce((n, u) => n + u.pathIds.length, 0));
    for (const [i, t] of targets.entries()) {
      const index = c.paths.findIndex(p => p.id === t?.pathId);
      const unit = index < 0 ? c.units.findIndex(u => u.id === t?.unitId) : -1;
      const where = `authority.targets[${i}]` +
        (index >= 0 ? " " + location("paths", index, t.pathId) : unit >= 0 ? " " + location("units", unit, t.unitId) : "");
      fields(t, "unitId pathId action sourceId version quote", where);
      const p = c.paths[index];
      const s = snapshots.get(t.sourceId);
      requireValid(p && s && p.sourceId === t.sourceId, where + " must reference a path and its source.");
      requireValid(s.version === t.version, where + " version must match the authority source.");
      requireValid(text(t.quote) && s.text.includes(t.quote), where + " quote must appear in the authority source.");
      requireValid(validTarget(p, excluded, t.quote), where + " quote must contain the complete path without conflicting exclusions.");
    }
  }
  for (const [i, u] of c.units.entries()) {
    const where = location("units", i, u?.id);
    requireValid(id(u.id) && id(u.role) && id(u.phase) && citations.has(u.sourceId),
      where + " requires valid id, role, phase and sourceId.");
    requireValid(action(u.action), where + " action must be write-product, write-test, verify or read.");
    requireValid(!c.deny.includes(u.action), where + " action is denied.");
    requireValid(strings(u.pathIds, id) &&
      (writes(u) ? !c.readOnly && u.pathIds.length && u.pathIds.every(k => allowed.has(paths.get(k))) : !u.pathIds.length),
      where + " action requires unique allowed paths for writes and no paths otherwise.");
    for (const key of u.pathIds) {
      if (targets) requireValid(targets.filter(t => t.unitId === u.id && t.pathId === key &&
        t.action === u.action && t.sourceId === u.sourceId).length === 1,
        () => where + " " + location("paths", c.paths.findIndex(p => p.id === key), key) +
        " must match exactly one target by unitId, pathId, action and sourceId.");
      else requireValid(!exclusions.includes("") && [snapshots.get(u.sourceId).text, intent.request].every(value =>
        !ambiguous(value.split(paths.get(key)).join(""))));
    }
    requireValid(Array.isArray(u.capabilities) && unique(u.capabilities.map(f => f.name)));
    for (const [j, f] of u.capabilities.entries()) {
      fields(f, "name state sourceId at", where + `.capabilities[${j}]`);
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
  fields(intent, "request clarifications assumptions sources allow exclude criteria" + (structured ? " contract" : ""), "Intent");
  requireValid(text(intent.request) && list(intent.clarifications, text) && list(intent.assumptions, text) &&
    strings(intent.sources, text) && intent.sources.length && list(intent.allow, text) && list(intent.exclude, text) &&
    Array.isArray(intent.criteria) && intent.criteria.length && unique(intent.criteria.map(x => x.id)));
  for (const x of intent.criteria) {
    fields(x, "id expected", "criteria");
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
