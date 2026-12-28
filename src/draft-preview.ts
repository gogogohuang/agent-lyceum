import fs from "node:fs";
import path from "node:path";
import type { ResolvedProject } from "./config.js";
import { assertRealChain, readRegularFileCappedNoFollow } from "./fs-util.js";
import { readMessageNoFollow } from "./mailbox.js";
import { checkedReadDestination, validMailAttempt, validMailClaim } from "./message-store.js";
import { NAME_RE } from "./paths.js";
import { collectDrafts, type PriorAttempt } from "./redo.js";
import { bindRunProject, parseRunState, STATE_FILE } from "./run-store.js";

function read(file: string, cap = 65536) {
  const r = readRegularFileCappedNoFollow(file, cap, { singleLink: true });
  if (!r.ok || r.truncated) throw Error("Cannot confirm draft metadata");
  return new TextDecoder("utf8", { fatal: true }).decode(r.buf);
}

// A preview is a local status query. It never recovers claims or calls an invoker.
function snapshot(project: ResolvedProject, id: string, agent: string) {
  const invalid = Error("Draft ownership or unread input cannot be confirmed");
  if (!NAME_RE.test(id) || !NAME_RE.test(agent)) throw invalid;
  const dir = path.join(project.paths.runs, id);
  const attempts = path.join(dir, "mail", "attempts");
  const claims = path.join(dir, "mail", "claims");
  const inbox = path.join(dir, "mail", "inbox", agent);
  for (const folder of [attempts, claims, inbox]) assertRealChain(project.home, folder);
  const state = parseRunState(dir, read(path.join(dir, STATE_FILE), 4 * 1024 * 1024));
  if (state.run_id !== id || state.project !== project.name || state.mail_layout !== "run" ||
      !Object.hasOwn(bindRunProject(project, dir, "run", state.instances).agents, agent)) throw invalid;
  const prior: PriorAttempt[] = [];
  const skipped: string[] = [];
  for (const name of fs.readdirSync(attempts).sort()) {
    if (!name.endsWith(".json")) continue;
    const a = JSON.parse(read(path.join(attempts, name)));
    if (!validMailAttempt(a, name)) throw invalid;
    if (a.agent !== agent || a.status !== "failed" || a.timeout_pending) continue;
    if (!NAME_RE.test(a.claim_id)) throw invalid;
    const file = a.claim_id + ".json";
    const raw = read(path.join(claims, file));
    let claim: unknown;
    try { claim = JSON.parse(raw); } catch { skipped.push(file); continue; }
    if (!validMailClaim(claim, file) || claim.agent !== agent) throw invalid;
    if (claim.status !== "claimed" && claim.status !== "abandoned") continue;
    if (!claim.files.length || new Set(claim.message_ids).size !== claim.files.length) throw invalid;
    // Older archived inputs and held role mail are not evidence of direct unread mail.
    if (claim.files.some(f => path.dirname(f) !== inbox || !f.endsWith(".md") || path.basename(f).startsWith("."))) throw invalid;
    if (claim.files.every(f => !checkedReadDestination(f))) continue;
    for (const [i, f] of claim.files.entries()) {
      if (!checkedReadDestination(f) || fs.lstatSync(f).nlink !== 1) throw invalid;
      const { meta } = readMessageNoFollow(f);
      if (meta.id !== claim.message_ids[i] || meta.to !== agent || meta.run_id !== id) throw invalid;
    }
    prior.push({ id: a.id, claimId: a.claim_id, n: a.n, error: "unverified", at: Date.parse(a.finished_at!) });
  }
  const drafts = collectDrafts(dir, prior.sort((a, b) => b.at - a.at));
  if (!drafts.injected.length) throw invalid;
  return { run_id: id, agent, status: "external_unconfirmed", replay_allowed: false, delivered: false,
    verified: false, skipped_claims: skipped, sources: drafts.injected, preview: drafts.text };
}

export function previewDrafts(project: ResolvedProject, id: string, agent: string) {
  const result = snapshot(project, id, agent);
  if (JSON.stringify(result) !== JSON.stringify(snapshot(project, id, agent))) throw Error("Draft changed during preview");
  return result;
}
