import { get, resolve, search } from "lyceum-ctx-tool";
import { select, type ContextItem, type ContextProvider } from "lyceum-ctx-tool/core";

const query = "Harbor retry jitter seed";
const brief = resolve({ query });
const result = search({ query });
const handle = result.matches[0]?.handle;
if (!handle) throw new Error("No memory for the example query");
const retrieved = get({ handle });
if (!retrieved.found) throw new Error("The example memory could not be read");

// A caller can supply its own context and use the selector without filesystem access.
const task: ContextItem = {
  id: "current-task", source: "project", content: query, priority: 0, required: true,
};
const provider: ContextProvider = { id: "task", collect: () => ({ items: [task] }) };
const selected = resolve({ config: false, providers: [provider], selector: select, maxBytes: 0 });
if (selected.items[0]?.id !== task.id) throw new Error("Required context was lost");

console.log(JSON.stringify({ brief: brief.items, matches: result.matches, content: retrieved.content }));
