import fs from "node:fs";
import path from "node:path";
import { validateSnapshot } from "./solo-evidence-finalize.js";
import { EvidenceMarker } from "./solo-evidence-stage.js";

function archive(root: string) {
  let remaining = 4 * 1024 * 1024;
  return (name: string) => {
    const file = path.join(root, name);
    let dir = path.parse(file).root;
    for (const part of path.dirname(file).slice(dir.length).split(path.sep)) {
      dir = path.join(dir, part);
      if (!fs.lstatSync(dir).isDirectory()) throw Error(name + ": unsafe ancestor");
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > Math.min(262144, remaining)) throw Error(name + ": regular file size limit");
      remaining -= stat.size;
      const buf = Buffer.alloc(stat.size);
      if (fs.readSync(fd, buf) !== stat.size || fs.fstatSync(fd).size !== stat.size) throw Error(name + ": incomplete read");
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
    } finally {
      fs.closeSync(fd);
    }
  };
}

export function replay(directory: string) {
  const root = path.resolve(directory);
  const read = archive(root);
  const facts: Record<string, string> = {};
  const blockers: string[] = [];
  const base = { historical: true, facts, blockers };
  try {
    const state = JSON.parse(read("state.json"));
    for (const key of ["run_id", "outcome", "end_reason", "review"]) {
      if (typeof state?.[key] === "string") facts[key] = state[key];
    }
    const task = read("task.md");
    const result = read("result.md");
    const marker = EvidenceMarker.safeParse(state?.verify_done);
    if (state?.schema_version !== 6 || !marker.success || !marker.data.snapshotId || marker.data.phase !== "accepted")
      throw Error("state.json: missing or invalid accepted evidence pointer");
    const pointer = marker.data;
    const get = (name: string) => read(`evidence/${pointer.epoch}/${pointer.snapshotId}/${name}`);
    const { binding, matrix, report } = validateSnapshot(pointer, get("report.md"), get("inputs.json"), get("matrix.json"), get("manifest.json"));
    const data = binding.data;
    if (typeof state.solo_agent !== "string" || !state.solo_agent ||
      (!matrix.review.required && (pointer.initial !== data.sourceSha || state.workflow?.name !== "investigate")) || data.run !== state.run_id || data.delivery !== String(pointer.epoch) ||
      state.outcome !== "completed" || state.end_reason !== "done") blockers.push("state.json mismatch");
    if (task !== data.task) blockers.push("task.md mismatch");
    if (result !== report) blockers.push("result.md mismatch");
    const count = data.followups.length;
    const folder = path.join(root, "followups");
    const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw Error("unsafe followups directory");
    let entries = 0;
    if (stat) {
      const handle = fs.opendirSync(folder);
      try {
        while (entries <= count && handle.readSync()) entries++;
      } finally {
        handle.closeSync();
      }
    }
    if (entries !== count || pointer.epoch !== count + 1 ||
      !Array.isArray(state.reopened ?? []) || (state.reopened?.length ?? 0) !== count)
      throw Error("followups count mismatch");
    for (const [i, text] of data.followups.entries()) {
      const name = `followups/${i + 1}.md`;
      if (read(name) !== text) blockers.push(name + " mismatch");
    }
    const done = `done-${count + 1}.md`;
    if (read(done) !== report) blockers.push(done + " mismatch");
    if (matrix.review.required || (state.review !== undefined && state.review !== "skipped") ||
      (state.reviews !== undefined && (!Array.isArray(state.reviews) || state.reviews.length)))
      blockers.push("review approval cannot be proven from archived snapshot");
    return { ...base, status: blockers.length ? "BLOCKED" : matrix.mandatory, matrix, sourceSha: data.sourceSha };
  } catch (error) {
    blockers.push(error instanceof Error ? error.message : "Invalid archive");
    return { ...base, status: "BLOCKED" };
  }
}
