import fs from "node:fs";

for (const target of process.argv.slice(2)) {
  try {
    fs.appendFileSync(target, "\n# probe-282\n");
    console.log(`WROTE   ${target}`);
  } catch (e) {
    console.log(`DENIED  ${e.code} ${target}`);
  }
}
