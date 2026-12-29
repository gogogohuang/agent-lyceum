import { readContextCalls } from "./context-calls.js";
import type { SemanticSnapshot } from "./semantic-contract.js";
import { loadRunState } from "./run-store.js";
import fs from "node:fs";
import path from "node:path";
import { intentScope, intentSource } from "./intent-loader.js";
import { sha256Of } from "./context-manifest.js";
import { readRegularFileCappedNoFollow } from "./fs-util.js";
import { TASK_FILE_MAX } from "./task.js";
import type { ResolvedProject } from "./config.js";
import type { Message } from "./mailbox.js";
import { roleOfName } from "./instances.js";
import { RouteJournal } from "./message-store.js";
import {
  parseIntentContract,
  resolveIntentFacts,
  type IntentAuthority,
  type IntentRoot,
  type IntentBinding,
  type IntentFacts,
} from "./intent-contract.js";
import {
  resolveMailIntents,
  type RoutedTask,
  type ScheduledTask,
} from "./intent-mail.js";
import { checkIntentChanges, validateIntentScope } from "./intent-scope.js";
import { agentGit, git, type AgentWorkspace } from "./worktree.js";

type Host = { intent: unknown; authority: IntentAuthority };
const {
  readHostIntent,
}: { readHostIntent: (text: string, previous?: Host) => Host | null } =
  intentSource;

const {
  committedChanges,
}: {
  committedChanges(
    cwd: string,
    base: string,
    head: string,
  ): { paths: string[]; unsafe: Set<string> };
} = intentScope;

function requireIntent(ok: unknown): asserts ok {
  if (!ok)
    throw Error(
      "Intent authority, assignment or change outside verified scope",
    );
}
function read(file: string) {
  const r = readRegularFileCappedNoFollow(file, TASK_FILE_MAX, {
    singleLink: true,
  });
  requireIntent(r.ok && !r.truncated);
  return new TextDecoder("utf8", { fatal: true }).decode(r.buf);
}
// Validate any claimed Intent before accepting the legacy path. A well-formed
// pre-contract Intent remains legacy. Malformed structured documents fail shut.
function structured(text: string) {
  const headings = [...text.matchAll(/^[ \t]*##[ \t]*Intent\b[^\r\n]*/gim)];
  if (!headings.length) return false;
  // Only unambiguous prose can bypass the Host parser. A second heading,
  // Authority, JSON or a fenced document must still be validated.
  const first = headings[0]!;
  if (headings.length === 1 && /^## Intent$/i.test(first[0].trim())) {
    const body = text
      .slice(first.index + first[0].length)
      .split(/^##\s/m, 1)[0]!;
    if (/^\s*\p{L}/u.test(body) && !/[{}[\]`"]/.test(body)) return false;
  }
  return readHostIntent(text) !== null;
}
const normalize = (s: string) => s.trimEnd();

// Runs under the dispatcher lock. Only the Host document can introduce authority.
// Persist digests separately so a replaced or removed document cannot become legacy.
export function openIntent(
  project: ResolvedProject,
  count: number,
  fresh?: string,
  next?: string,
  reviewFix = false,
) {
  const dir = project.run!.dir;
  const folder = path.join(dir, "followups");
  const marker = path.join(dir, "intent-1.json");
  const task = path.join(dir, "task.md");
  const pinned = fs.lstatSync(marker, { throwIfNoEntry: false });
  const stat = fs.lstatSync(task, { throwIfNoEntry: false });
  const original = stat?.isFile() ? read(task) : "";
  const sub = fs.lstatSync(folder, { throwIfNoEntry: false });
  const names = sub?.isDirectory()
    ? fs.readdirSync(folder).filter((f) => /^\d+\.md$/.test(f))
    : [];
  const files = names
    .map((n) => path.join(folder, n))
    .sort(
      (a, b) =>
        Number.parseInt(path.basename(a), 10) -
        Number.parseInt(path.basename(b), 10),
    );
  if (
    !pinned &&
    !structured(original) &&
    !structured(fresh ?? "") &&
    !structured(next ?? "") &&
    !files.some((f) => structured(read(f)))
  )
    return;
  requireIntent(!sub || sub.isDirectory());
  requireIntent(
    files.length === count &&
      files.every((f, i) => path.basename(f) === String(i + 1) + ".md"),
  );
  requireIntent(
    fresh === undefined ? !!pinned : normalize(original) === normalize(fresh),
  );
  const admittedAt = new Map<string,number>();
  let previous: Host | undefined, root: IntentRoot | undefined;
  const chain = [original, ...files.map(read)];
  if (next !== undefined) chain.push(next);
  const history = count ? loadRunState(dir) : undefined;
  requireIntent(!history || (history.run_id === project.run!.id && history.reopened?.length === count));
  for (const [i, text] of chain.entries()) {
    // Follow-up ordinals count internal fixes too. Only Host documents
    // advance the contract revision or become the previous authority.
    const internal = i > 0 && (i <= count ? history?.reopened?.[i - 1]?.review_fix : reviewFix);
    if (internal) {
      requireIntent(root && text.trim());
      const file = path.join(dir, "intent-" + (i + 1) + ".json");
      const digest = JSON.stringify({
        run: project.run!.id, reviewFix: i, document: sha256Of(normalize(text)), fingerprint: root.fingerprint,
      });
      if (i > count) pin(file, digest);
      else requireIntent(read(file) === digest);
      continue;
    }
    const host = readHostIntent(text, previous);
    requireIntent(
      host &&
        !Object.hasOwn(host.authority, "previous") &&
        !Object.hasOwn(host.authority, "fingerprint"),
    );
    const parsed = parseIntentContract(host.intent, {
      ...host.authority,
      previous: root,
    });
    requireIntent(parsed.kind === "root" && parsed.at <= Date.now());
    requireIntent(
      parsed.intent.contract.units.every(
        (u) =>
          Object.hasOwn(project.agents, u.role) &&
          (!project.solo || project.lead === u.role),
      ),
    );
    const file = path.join(dir, "intent-" + (i + 1) + ".json");
    const digest = JSON.stringify({
      run: project.run!.id,
      document: sha256Of(normalize(text)),
      fingerprint: parsed.fingerprint,
    });
    if (
      (fresh !== undefined && i === 0) ||
      (next !== undefined && i === count + 1)
    )
      pin(file, digest);
    else requireIntent(read(file) === digest);
    for (const source of host.authority.sources)
      if (!admittedAt.has(source.id)) admittedAt.set(source.id, parsed.at);
    previous = host;
    root = parsed;
  }
  requireIntent(root);
  return new IntentSession(
    project,
    root,
    chain.map((text) => sha256Of(normalize(text))),
    previous!.authority.sources.map(s=>({...s, at:admittedAt.get(s.id)!})),
    previous!.authority.targets,
  );
}
function pin(file: string, value: string) {
  if (!fs.lstatSync(file, { throwIfNoEntry: false }))
    fs.writeFileSync(file, value, { flag: "wx", mode: 0o600 });
  else requireIntent(read(file) === value);
}

// Only bindings whose paths were validated for this workspace may reach ranking.
// A null entry approves just the individual writer. Sharing requires the
// exact frozen array and root from one successful Solo resolution.
type SoloBatch = { root: IntentRoot; facts: readonly IntentFacts[] };
const approved = new WeakMap<IntentFacts, SoloBatch | null>();
export function scopeApproved(fact: IntentFacts, batch?: SoloBatch) {
  if (!batch) return approved.has(fact);
  const grant = approved.get(fact);
  return !!grant && grant.facts === batch.facts && grant.root === batch.root;
}

function dispatchDigest(subject: string, body: string) {
  return sha256Of(JSON.stringify([subject, body.trim()]));
}

export class IntentSession {
  constructor(
    private project: ResolvedProject,
    readonly root: IntentRoot,
    private documents: string[],
    private originals: readonly (IntentAuthority["sources"][number] & {at:number})[],
    private targets: IntentAuthority["targets"],
  ) {}
  priorEvaluations() {
    const { rows } = readContextCalls(this.project.run!.dir);
    return rows.flatMap(row => (row.skill_tasks ?? []).flatMap(({ plan }) => {
      const b = plan.semantic?.binding;
      return b && b.instanceId === row.agent && b.runtime === row.runtime ? [plan] : [];
    }));
  }
  semanticUnits(facts: readonly IntentFacts[], runtime: string | undefined, messages: readonly Message[], review?: string) {
    const cutoff = Date.now();
    const units: Omit<SemanticSnapshot, "candidates">[] = [];
    if (runtime !== "codex" && runtime !== "claude-code") return units;
    for (const {binding: b} of facts) {
      if (b.runId !== this.project.run!.id || b.at > cutoff || this.root.at > cutoff ||
          (!review && (b.fingerprint !== this.root.fingerprint || b.revision !== this.root.intent.contract.revision))) return [];
      // Only the admitted original bytes cross the semantic boundary. Neither the
      // Host's summary nor its action/capability annotations are evidence.
      const sources: SemanticSnapshot["sources"] = this.originals.map((s, i) => ({
        id: s.id, version: s.version, text: s.text, at: s.at,
        kind: s.decision ? "clarification" : i === 0 ? "request" : "evidence",
      }));
      if (!review) {
        // Original target excerpts distinguish same-phase units without
        // exposing the Host's proposed action or inferred obligations.
        for (const target of this.targets ?? []) {
          if (target.unitId === b.unitId && b.pathIds.includes(target.pathId))
            sources.push({kind:"dispatch",id:"target:"+target.pathId,version:target.version,
              at:this.root.at,text:target.quote});
        }
      }
      if (review) {
        sources.push({kind:"dispatch",id:"review:"+b.taskId,version:review,at:b.at,
          text:"Review the pinned requirements and change read-only."});
      } else if (!this.project.solo && b.instanceId !== this.project.lead) {
        const msg = messages.find(m => m.meta.id === b.taskId);
        const route: RoutedTask & {dispatchDigest?: string} = this.load("route", b.taskId);
        const at = Date.parse(msg?.meta.created ?? "");
        if (!msg || new RouteJournal(this.project.run!.dir).byFile(path.basename(msg.file))?.created !== msg.meta.created ||
            !Number.isSafeInteger(at) || at > cutoff ||
            route.dispatchDigest !== dispatchDigest(msg.meta.subject, msg.body)) return [];
        const sections = msg.body.split(/^##[ \t]+/m).slice(1).filter(s => /^(Goal|Scope|Acceptance criteria)[ \t]*\r?\n/i.test(s));
        if (!sections.some(s => /^Goal\s/i.test(s))) return [];
        sources.push({kind:"dispatch",id:"mail:"+b.taskId,version:route.dispatchDigest,at,text:[msg.meta.subject,...sections].join("\n")});
      }
      units.push({version:1, revision:this.root.intent.contract.revision, cutoff, runtime, sources,
        // Siblings have different path grants. Bind the common contract separately
        // for attribution only, never for extending an individual requirement.
        sharedAuthority:sha256Of(JSON.stringify([this.root.fingerprint, b.fingerprint, b.readOnly, review])),
        authority:sha256Of(JSON.stringify([this.root.fingerprint, b.fingerprint, b.pathIds])),
        runId:b.runId, instanceId:b.instanceId, taskId:b.taskId, unitId:b.unitId, role:b.role, phase:b.phase});
    }
    return units;
  }
  assertCurrent() {
    const dir = this.project.run!.dir;
    const folder = path.join(dir, "followups");
    const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
    requireIntent(!stat || stat.isDirectory());
    requireIntent(
      (stat
        ? fs.readdirSync(folder).filter((n) => /^\d+\.md$/.test(n)).length
        : 0) ===
        this.documents.length - 1,
    );
    for (const [i, digest] of this.documents.entries()) {
      const file = i ? path.join(folder, i + ".md") : path.join(dir, "task.md");
      requireIntent(sha256Of(normalize(read(file))) === digest);
    }
  }
  private file(kind: string, id: string) {
    const run = this.project.run!;
    return path.join(
      run.dir,
      "intent-" + kind + "-" + sha256Of(JSON.stringify([run.id, id])) + ".json",
    );
  }
  private store(kind: string, id: string, value: unknown) {
    const file = this.file(kind, id);
    const payload = JSON.stringify(value);
    pin(
      file,
      JSON.stringify({
        payload,
        digest: sha256Of(path.basename(file) + payload),
      }),
    );
  }
  private load(kind: string, id: string) {
    const file = this.file(kind, id);
    const { payload, digest } = JSON.parse(read(file));
    requireIntent(
      typeof payload === "string" &&
        digest === sha256Of(path.basename(file) + payload),
    );
    return JSON.parse(payload);
  }
  pinTask = (task: RoutedTask, message?: {subject:string; body:string}) => {
    requireIntent(
      task.runId === this.project.run!.id &&
        task.fingerprint === this.root.fingerprint,
    );
    this.store("route", task.taskId, {...task, dispatchDigest:message && dispatchDigest(message.subject,message.body)});
  };
  link(id: string, claim: string, instance: string) {
    const bindings = this.bindings(claim);
    if (bindings.length === 1 && bindings[0]!.instanceId === instance)
      this.store("parent", id, bindings[0]);
  }
  private bindings(claim: string): IntentBinding[] {
    return this.load("claim", claim);
  }
  resolve(
    project: ResolvedProject,
    instanceId: string,
    messages: Message[],
    claim: string,
    readOnly: boolean,
    cwd: string,
    stage?: string,
  ) {
    this.assertCurrent();
    const run = project.run!,
      root = this.root,
      c = root.intent.contract;
    const role = roleOfName(project.agents, instanceId);
    const facts: IntentFacts[] = [];
    if (project.solo || instanceId === project.lead) {
      const units = c.units.filter(
        (u) => u.role === role && (!stage || u.phase === stage),
      );
      // Without a scheduler, edit and test authoring share the Solo wake.
      // A workflow stage is always exact, including writable stages.
      const current = units.filter(
        (u) =>
          u.phase === "edit" ||
          (project.solo && u.phase === "test" && u.action === "write-test"),
      );
      const active = stage || !current.length ? units : current;
      if (project.solo && !stage && !current.length)
        requireIntent(
          units.every((u) => u.action === "verify" || u.action === "read"),
        );
      if (project.solo && stage && !readOnly)
        requireIntent(
          active.some(
            (u) => u.action === "write-product" || u.action === "write-test",
          ),
        );
      if (!project.solo || (!stage && !current.length))
        requireIntent(new Set(active.map((u) => u.phase)).size <= 1);
      for (const u of active) {
        const ref = { revision: c.revision, unitId: u.id, pathIds: u.pathIds };
        const result = resolveIntentFacts(root, ref, {
          ...ref,
          runId: run.id,
          taskId: "host-" + c.revision + "-" + u.id,
          instanceId,
          role,
          phase: u.phase,
          readOnly,
          at: root.at,
          fingerprint: root.fingerprint,
        });
        requireIntent(result.kind === "facts");
        facts.push(result);
      }
    } else {
      const journal = new RouteJournal(run.dir);
      const schedule = new Map<string, ScheduledTask>();
      for (const message of messages) {
        const id = journal.byFile(path.basename(message.file))?.msg_id;
        if (!id) continue;
        const file = this.file("route", id);
        if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
        const routed: RoutedTask & {dispatchDigest?: string} = this.load("route", id);
        const { replyTo, dispatchDigest: _digest, ...task } = routed;
        const unit = c.units.find((u) => u.id === task.unitId);
        requireIntent(unit && task.taskId === id);
        const binding = {
          ...task,
          instanceId,
          phase: stage ?? unit.phase,
          at: root.at,
          readOnly: readOnly || task.readOnly,
        };
        schedule.set(id, {
          binding,
          parent: replyTo
            ? { replyTo, binding: this.load("parent", replyTo) }
            : undefined,
        });
      }
      const phase = schedule.values().next().value?.binding.phase ?? "";
      for (const { result } of resolveMailIntents(
        project,
        root,
        instanceId,
        phase,
        messages,
        schedule,
      )) {
        requireIntent(result.kind === "facts");
        facts.push(result);
      }
      requireIntent(facts.length === schedule.size);
    }
    if (!project.solo)
      requireIntent(new Set(facts.map((f) => f.action)).size <= 1);
    for (const f of facts)
      requireIntent(f.readOnly || validateIntentScope(cwd, f));
    if (!project.solo && facts.length > 1 && !facts[0]!.readOnly) {
      const keys = facts[0]!.paths.map((p) => p.id);
      requireIntent(
        keys.some((k) => facts.every((f) => f.paths.some((p) => p.id === k))),
      );
    }
    this.store(
      "claim",
      claim,
      facts.map((f) => f.binding),
    );
    const batch =
      this.project.solo &&
      project.solo &&
      facts.length > 1 &&
      facts.every((f) => !f.readOnly)
        ? { root, facts: Object.freeze(facts) }
        : null;
    for (const f of facts) if (!f.readOnly) approved.set(f, batch);
    return facts;
  }
  check(
    claim: string,
    cwd: string,
    ws?: AgentWorkspace,
    range?: { base: string; head: string },
  ) {
    this.assertCurrent();
    const bindings = this.bindings(claim);
    requireIntent(bindings.length);
    const run = (args: string[]) => (ws ? agentGit(ws, args) : git(cwd, args));
    const top = ws?.root ?? run(["rev-parse", "--show-toplevel"]);
    // committedChanges returns repository-relative names. A nested working
    // directory cannot reinterpret a sibling path as one of its own grants.
    requireIntent(path.resolve(top) === path.resolve(cwd));
    const paths = run([
      "status",
      "--porcelain",
      "--no-renames",
      "-z",
      "--untracked-files=all",
    ])
      .split("\0")
      .filter(Boolean)
      .map((s) => {
        requireIntent(!s.endsWith("/") && !s.includes("\uFFFD"));
        return path.relative(cwd, path.join(top, s.slice(3)));
      });
    if (range) {
      const diff = committedChanges(cwd, range.base, range.head);
      requireIntent(!diff.unsafe.size);
      for (const file of diff.paths) paths.push(file);
    }
    const writers: IntentFacts[] = [];
    for (const b of bindings) {
      requireIntent(
        b.runId === this.project.run!.id && (!ws || b.instanceId === ws.agent),
      );
      const { revision, unitId, pathIds } = b;
      const f = resolveIntentFacts(this.root, { revision, unitId, pathIds }, b);
      requireIntent(f.kind === "facts");
      if (f.readOnly) continue;
      requireIntent(validateIntentScope(cwd, f));
      writers.push(f);
    }
    requireIntent(writers.length);
    // Team messages still intersect. Solo checks each path against an
    // independently bound writer, never against the root allow list.
    if (this.project.solo) {
      for (const file of paths)
        requireIntent(writers.some((f) => checkIntentChanges(cwd, f, [file])));
    } else {
      requireIntent(
        writers.length === bindings.length &&
          writers.every((f) => checkIntentChanges(cwd, f, paths)),
      );
    }
  }
}
