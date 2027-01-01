import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (name) => JSON.parse(fs.readFileSync(path.join(here, name), "utf8"));
export const data = read("cases.json");
export const expected = read("expected.json").cases;

/** Same originals for every unit. Only the target excerpts differ, as in IntentSession.semanticUnits. */
export function buildUnits(item, runtime, now = 1000) {
  const layout = data.layouts[item.layout];
  const documented = Object.values(layout).flat().includes("docs");
  const source = (id, s) => ({ kind: s.kind, id, version: "v1", at: now - 1, text: s.text });
  const originals = data.originals.filter((s) => documented || s.group !== "docs").map((s) => source(s.id, s));
  return Object.entries(layout).map(([unitId, targets]) => ({
    version: 1, revision: 1, cutoff: now, runId: "case-598", instanceId: "developer", taskId: "host-1-" + unitId,
    unitId, role: "developer", phase: unitId === "tests" ? "test" : "edit", runtime,
    sources: [
      ...originals,
      ...targets.map((id) => source("target:" + id, data.targets[id])),
      // An extra condition belongs to the product work, never to the separate test unit.
      ...(item.extra && unitId !== "tests" ? [source(item.extra, data.extras[item.extra])] : []),
      ...(item.supplement ? [{ kind: "evidence", id: "supplement:order", version: "v1", at: now - 1, text: item.supplement }] : []),
      // Many short records. Each is small, but its stored provenance is not.
      ...Array.from({ length: item.records ?? 0 }, (_, i) => source("record:" + i, { kind: "evidence", text: "r" + i })),
    ],
  }));
}

export function writeSkills(dir, names = []) {
  for (const name of names) {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, "SKILL.md"),
      "---\nname: " + name + "\ndescription: " + data.skills[name] + "\n---\nFollow the project conventions.\n");
  }
}
