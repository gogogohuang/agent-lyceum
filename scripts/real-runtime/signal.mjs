import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { check, inside, json, main, openCase } from "./prepare.mjs";

// Darwin sys/proc_info.h: proc_bsdinfo ends in two uint64 timestamps.
// Each vnode_info_path ends in MAXPATHLEN bytes. Reject unexpected ABI sizes.
const darwinInfo = `
import ctypes as c, json, sys
lib = c.CDLL("/usr/lib/libproc.dylib")
pid = int(sys.argv[1])
def info(flavor, size):
    buf = c.create_string_buffer(size)
    if lib.proc_pidinfo(pid, flavor, c.c_uint64(0), buf, size) != size:
        sys.exit("process metadata unavailable")
    return buf.raw
def start():
    return info(3, 136)[-16:].hex()
stamp = start()
exe = c.create_string_buffer(4096)
if lib.proc_pidpath(pid, exe, len(exe)) <= 0:
    sys.exit("executable unavailable")
cwd = info(9, 2352)[152:1176].split(bytes(1))[0]
if stamp != start():
    sys.exit("identity changed")
print(json.dumps(dict(start=stamp, exe=exe.value.decode(), cwd=cwd.decode())))
`;
function inspect(pid) {
  if (process.platform === "darwin") {
    return JSON.parse(execFileSync("/usr/bin/python3", ["-I", "-S", "-c", darwinInfo, String(pid)],
      { encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, timeout: 3000 }));
  }
  const proc = "/proc/" + pid;
  const start = () => {
    const stat = fs.readFileSync(proc + "/stat", "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  };
  const stamp = start();
  const exe = fs.readlinkSync(proc + "/exe"), cwd = fs.readlinkSync(proc + "/cwd");
  check(stamp && stamp === start());
  return { start: stamp, exe, cwd };
}

export function matches(root, pid) {
  check(Number.isSafeInteger(pid) && pid > 1);
  const ticket = json(join(root, "evidence", pid + ".json"));
  const plan = json(join(root, "case.json"));
  check(ticket.pid === pid && ticket.root === root && plan.root === root && plan.exe === ticket.exe);
  const { exe, cwd, start } = inspect(pid);
  check(exe === ticket.exe && cwd && inside(root, cwd) && start && start === ticket.start);
  return true;
}

main(import.meta.url, (name, id, action) => {
  const root = openCase(name);
  const pid = Number(id);
  check(String(pid) === id && Number.isSafeInteger(pid) && pid > 1);
  if (action === "record") {
    check(process.ppid === pid && inside(root, process.cwd()));
    const { exe } = json(join(root, "case.json"));
    const stamp = inspect(pid).start;
    check(stamp);
    fs.writeFileSync(join(root, "evidence", id + ".json"),
      JSON.stringify({ root, pid, exe, start: stamp }), { flag: "wx", mode: 0o600 });
    return;
  }
  check(["SIGTERM", "SIGINT", "SIGKILL", "SIGHUP", "SIGSTOP", "SIGCONT"].includes(action));
  matches(root, pid);
  process.kill(pid, action);
  return { sent: true };
});
