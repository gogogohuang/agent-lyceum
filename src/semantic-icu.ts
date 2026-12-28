import fs from "node:fs";
import path from "node:path";

const ZONES = "/private/var/db/timezone";

// Only root may own or change any step, so a user cannot redirect the exception.
function system(file: string) {
  const stat = fs.lstatSync(file);
  if (stat.uid !== 0 || (!stat.isSymbolicLink() && (stat.mode & 0o022))) throw Error();
  return stat;
}

function link(file: string) {
  if (!system(file).isSymbolicLink()) throw Error();
  return fs.readlinkSync(file);
}

// macOS keeps the zone data of its system ICU outside /System and /usr. Without it,
// Claude Code's runtime traps on the first date it formats. Seatbelt matches real
// paths, so return the one real file and throw on any layout other than Apple's.
export function icuZoneFile() {
  if (link("/var") !== "private/var") throw Error();
  const version = /^\/var\/db\/timezone\/tz\/(\d{4}[a-z]\.\d+\.\d+)\/icutz$/.exec(link(ZONES + "/icutz"))?.[1];
  if (!version) throw Error();
  const dir = path.join(ZONES, "tz", version, "icutz");
  for (let step = dir; step !== "/"; step = path.dirname(step)) {
    if (!system(step).isDirectory()) throw Error();
  }
  const [name, ...others] = fs.readdirSync(dir);
  if (!name || others.length || !/^icutz\d+l\.dat$/.test(name)) throw Error();
  const file = path.join(dir, name);
  const stat = system(file);
  if (!stat.isFile() || stat.nlink !== 1) throw Error();
  return file;
}
