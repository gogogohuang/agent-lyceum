// Inject only into isolated package checks. No registry override in the product.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
const file = process.env.SKILL_FIXTURE;
const bytes = readFileSync(file);
const pkg = JSON.parse(execFileSync("tar",["-xOzf",file,"package/package.json"]));
const url = "https://registry.npmjs.org/agent-lyceum-skill";
const tarball = url + "/-/agent-lyceum-skill-" + pkg.version + ".tgz";
const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
globalThis.fetch = async location => {
  if (location === tarball) return new Response(bytes);
  if (location !== url) throw Error("unexpected registry");
  const metadata = { ...pkg, dist:{tarball,integrity} };
  if (process.env.FIXTURE_ERROR === "digest") metadata.dist.integrity = "invalid";
  if (process.env.FIXTURE_ERROR === "api") metadata.lyceumApi = 2;
  if (process.env.FIXTURE_ERROR === "source") metadata.dist.tarball = "https://example.invalid/skill.tgz";
  return Response.json({name:pkg.name,"dist-tags":{ latest:pkg.version },versions:{[pkg.version]:metadata}});
};
