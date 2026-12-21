// Child process entry for the ctx-tool offline eval: observes the named cases and prints JSON.
// The darwin SDK path spawns a helper per filesystem operation, so the test fans cases out over processes.
import { CTX_EVAL_CASES } from "./fixtures.js";
import { observeCase } from "./harness.js";

const ids = new Set(JSON.parse(process.argv[2] ?? "[]") as string[]);
process.stdout.write(JSON.stringify(CTX_EVAL_CASES.filter((c) => ids.has(c.id)).map(observeCase)));
