"""Offline five-case checks for #274. No model is launched and no private input is copied into this repository.

  python3 -B cases.py setup    KIT INPUTS WORK   repositories and locked dependencies, offline
  python3 -B cases.py checks   KIT INPUTS WORK   each task's own commands and the frozen tests
  python3 -B cases.py simulate KIT INPUTS WORK   the pinned CLI, run + eval with scripted runtimes
  python3 -B cases.py report   KIT INPUTS WORK   public summary on stdout

KIT is the private 274-replay-v1 package. INPUTS keeps the original tasks and roles, WORK is a new private directory.
WORK/pin.json comes from `provenance.mjs pin`. WORK/npm must be an npm cache and WORK/store a pnpm store. Set PNPM_PARALLEL to change how many cases run at once.
"""
import csv
import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import subprocess as sp
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

LOCK = "2dba81b22df453f2daa1b5e6da2ec0023d1f14e09e793378c613a8a29f27c962"
HERE = Path(__file__).resolve().parent
MODES = {"fix": "P20R01", "failure": "P20R01", "timeout": "P19R01", "rounds": "P20R01", "rounds-stop": "P20R01", "deadline": "P20R01"}
SCALED = {"timeout": 12, "deadline": 25}


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def require(ok, message):
    if not ok:
        raise ValueError(message)


def processes():
    """pid -> (parent, group, start time) of every live process. The start time tells a reused pid apart."""
    table = {}
    for line in sp.check_output(["/bin/ps", "-axo", "pid=,ppid=,pgid=,stat=,lstart="], text=True, env={"LC_ALL": "C"}).splitlines():
        pid, parent, group, stat, start = line.split(None, 4)
        if not stat.startswith("Z"):
            table[int(pid)] = (int(parent), int(group), start.strip())
    return table


class Tracker:
    """Remembers every descendant seen while the job runs, so one that moved to its own session is still known afterwards.

    A process that starts and is orphaned between two looks (0.1 s) can be missed."""

    def __init__(self, root):
        self.root, self.seen, self.outside, self.done = root, {}, set(), threading.Event()
        self.look()
        self.thread = threading.Thread(target=self.watch, daemon=True)
        self.thread.start()

    def look(self):
        table = processes()
        if self.root in table:
            self.seen.setdefault(self.root, table[self.root][2])
        grown = True
        while grown:
            grown = False
            for pid, (parent, group, start) in table.items():
                known = parent in self.seen and parent in table and self.seen[parent] == table[parent][2]
                if self.seen.get(pid) != start and (known or group == self.root):
                    self.seen[pid] = start
                    grown = True
        self.outside |= {(pid, self.seen[pid]) for pid in self.seen if pid in table and table[pid][2] == self.seen[pid] and table[pid][1] != self.root}

    def watch(self):
        while not self.done.wait(0.1):
            self.look()

    def alive(self):
        table = processes()
        return [pid for pid, start in self.seen.items() if pid in table and table[pid][2] == start]

    def wait_gone(self, seconds):
        end = time.monotonic() + seconds
        while (left := self.alive()) and time.monotonic() < end:
            time.sleep(0.1)
        return left

    def finish(self):
        """Stop whatever the job left behind and say what that was."""
        self.look()
        self.done.set()
        self.thread.join()
        left = self.wait_gone(1)
        for sig in (signal.SIGTERM, signal.SIGKILL):
            for pid in self.alive():
                try:
                    os.kill(pid, sig)
                except ProcessLookupError:
                    pass
            if not self.wait_gone(3):
                break
        alive = self.alive()
        return dict(tracked=len(self.seen), outsideGroup=len(self.outside), leftAfterExit=len(left), stoppedByHarness=len(set(left) - set(alive)), alive=len(alive))


def stop_group(job):
    def live_members():
        return any(group == job.pid for _, group, _ in processes().values())

    for sig, grace in ((signal.SIGTERM, 8), (signal.SIGKILL, 2)):
        try:
            os.killpg(job.pid, sig)
        except ProcessLookupError:
            pass
        except PermissionError:
            # macOS can report EPERM while a group is disappearing. Never
            # ignore a denial for a running leader or a surviving child.
            if job.poll() is None or live_members():
                raise
            return
        try:
            job.wait(timeout=grace)
        except sp.TimeoutExpired:
            if sig == signal.SIGKILL:
                raise
            continue
        # The leader may exit before children that ignored SIGTERM.
        if sig == signal.SIGTERM and not live_members():
            return


def timed(argv, cwd, env, log, seconds):
    """Run one job under one wall-clock limit. Returns (exit or None on timeout, seconds used, what cleanup found)."""
    start = time.monotonic()
    with log.open("wb") as output:
        job = sp.Popen([str(a) for a in argv], cwd=cwd, env=env, stdin=sp.DEVNULL, stdout=output, stderr=sp.STDOUT, start_new_session=True)
        tracker = Tracker(job.pid)
        try:
            try:
                code = job.wait(timeout=seconds)
            except sp.TimeoutExpired:
                code = None
                stop_group(job)
            used = round(time.monotonic() - start, 2)
        finally:
            cleanup = tracker.finish()
    require(not cleanup["alive"], "a process survived cleanup")
    return code, used, cleanup


class Suite:
    def __init__(self, kit, inputs, work):
        self.kit, self.inputs, self.work = (Path(p).resolve() for p in (kit, inputs, work))
        require(sha(self.kit / "SHA256SUMS") == LOCK, "kit lock")
        for line in (self.kit / "SHA256SUMS").read_text().splitlines():
            digest, name = line.split("  ", 1)
            require(sha(self.kit / name) == digest, "kit file changed")
        self.cases = json.loads((self.kit / "cases.json").read_text())["cases"]
        self.plan = json.loads((self.kit / "protocol.json").read_text())
        self.meta = json.loads((self.kit / "environment.json").read_text())
        self.limit = self.plan["model_protocol_only"]["wall_seconds_total"]
        self.rounds = self.plan["model_protocol_only"]["max_rounds"]
        for case in self.cases:
            require(sha(self.task(case)) == case["task_sha256"], "task changed")

    def task(self, case):
        return self.inputs / (case["id"] + "-candidate") / "task.md"

    def case(self, name):
        return next(c for c in self.cases if c["id"] == name)

    def env(self, home, path=None):
        home.mkdir(parents=True, exist_ok=True)
        return dict(self.plan["env"], PATH=path or os.environ["PATH"], HOME=str(home), COREPACK_ENABLE_NETWORK="0",
                    COREPACK_HOME=str(Path.home() / ".cache/node/corepack"), GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                    npm_config_cache=str(self.work / "npm"), GIT_AUTHOR_NAME="Fixture", GIT_AUTHOR_EMAIL="test@example.invalid",
                    GIT_COMMITTER_NAME="Fixture", GIT_COMMITTER_EMAIL="test@example.invalid")

    def git(self, repo, *args, **kw):
        return sp.check_output(["git", "-C", repo, *args], env=dict(os.environ, GIT_OPTIONAL_LOCKS="0"), **kw)

    def checkout(self, case, ref, repo):
        """One commit, no remote and no later history that could reveal the answer."""
        source = Path.home() / case["repo"]
        commit = case["base"] if ref == "base" else self.meta["inputs"][case["id"]]["reference"]
        tree = self.git(source, "rev-parse", commit + "^{tree}").decode().strip()
        require(tree == (case["tree"] if ref == "base" else self.meta["inputs"][case["id"]]["tree"]), "tree")
        objects = [commit, tree] + [row.split()[2] for row in self.git(source, "ls-tree", "-rt", commit).decode().splitlines()]
        pack = self.git(source, "pack-objects", "--stdout", "-q", input=("\n".join(objects) + "\n").encode())
        repo.mkdir(parents=True)
        self.git(repo, "init", "-q", "-b", "scratch")
        self.git(repo, "index-pack", "--stdin", input=pack)
        (repo / ".git/shallow").write_text(commit + "\n")
        self.git(repo, "checkout", "-q", "-b", "main", commit)
        require(self.git(repo, "rev-list", "--count", "HEAD").strip() == b"1" and not self.git(repo, "remote"), "isolation")
        for name, digest in self.meta["inputs"][case["id"]]["sha256"].items():
            require(sha(repo / name) == digest, "changed input")

    def setup_one(self, job):
        case, ref = job
        root = self.work / "trees" / (case["id"] + "-" + ref)
        repo = root / "repo"
        self.checkout(case, ref, repo)
        env = self.env(root / "home")
        version = sp.check_output(["corepack", "pnpm", "-v"], cwd=repo, env=env).decode().strip()
        require(version == case["packageManager"].split("@")[1].split("+")[0], "pnpm version")
        code, seconds, _ = timed(["corepack", "pnpm", "install", "--offline", "--ignore-scripts", "--frozen-lockfile", "--store-dir", self.work / "store"],
                              repo, env, root / "install.log", 300)
        require(code == 0, case["id"] + " install exit " + str(code))
        for name, wanted in self.plan["packages"][case["group"]].items():
            require(json.loads((repo / "node_modules" / name / "package.json").read_text())["version"] == wanted, "dependency")
        require(not self.git(repo, "status", "--porcelain"), "dirty after install")
        row = dict(case=case["id"], ref=ref, install=dict(exit=code, seconds=seconds, pnpm=version), commits=1, remotes=0)
        (root / "setup.json").write_text(json.dumps(row))
        return row

    def setup(self):
        with ThreadPoolExecutor(int(os.environ.get("PNPM_PARALLEL", 4))) as pool:
            for row in pool.map(self.setup_one, [(c, r) for c in self.cases for r in ("base", "reference")]):
                print(row["case"], row["ref"], row["install"], flush=True)

    def frozen(self, case, repo, home, log, expected):
        """Frozen tests must match every recorded name and result, not only the count."""
        env = self.env(home)
        code, seconds, _ = timed([sys.executable, "-B", self.kit / "check.py", case["id"], repo], repo, env, log, 150)
        with (self.kit / "checks.csv").open() as f:
            want = sorted((r["probe"], r["result"]) for r in csv.DictReader(f) if r["case"] == case["id"] and r["ref"] == expected)
        text = re.sub(r"\x1b\[[0-9;]*m", "", log.read_text())
        got = sorted((name, "PASS" if mark == "✓" else "FAIL") for mark, name in re.findall(r"^ ([✓×]) (.+?) [0-9]+ms$", text, re.M))
        return dict(exit=code, seconds=seconds, passed=sum(r == "PASS" for _, r in got), total=len(got),
                    logSha256=sha(log), asExpected=got == want and len(got) == self.plan["expected_counts"][case["id"]] and code == int(expected == "base"))

    def original(self, case, index, command):
        root = self.work / "trees" / (case["id"] + "-base")
        log = root / ("original-" + str(index) + ".log")
        code, seconds, _ = timed(shlex.split(command), root / "repo", self.env(root / "home" / str(index)), log, 600)
        text = re.sub(r"\x1b\[[0-9;]*m", "", log.read_text())
        found = {k: re.findall(p, text, re.M) for k, p in dict(tests=r"^ +Tests +(.+)$", problems=r"\d+ problems? \((\d+ errors?, \d+ warnings?)\)", none=r"(No test files found)").items()}
        row = dict(case=case["id"], command=command, exit=code, seconds=seconds, timedOut=code is None, summary=next((v[-1].strip() for v in found.values() if v), None))
        (root / ("original-" + str(index) + ".json")).write_text(json.dumps(row))
        print(row, flush=True)

    def checks(self):
        jobs = [(c, i, cmd) for c in self.cases for i, cmd in enumerate(c["commands"])]
        full = [j for j in jobs if j[2].endswith("vitest run")]
        with ThreadPoolExecutor(4) as pool:
            list(pool.map(lambda j: self.original(*j), [j for j in jobs if j not in full]))
            # The frozen tests start only after lint and tsc, so their timing is not disturbed by them.
            def probe(job):
                case, ref = job
                root = self.work / "trees" / (case["id"] + "-" + ref)
                row = dict(case=case["id"], ref=ref, **self.frozen(case, root / "repo", root / "home/frozen", root / "frozen.log", ref))
                (root / "frozen.json").write_text(json.dumps(row))
                print(row, flush=True)
            list(pool.map(probe, [(c, r) for c in self.cases for r in ("base", "reference")]))
        # The kit fixes this at one full project suite at a time.
        for job in full:
            self.original(*job)

    def configure(self, case, mode, root):
        bin_dir, config = root / "bin", root / "config"
        bin_dir.mkdir(parents=True)
        for name in ("node", "npm", "npx"):
            (bin_dir / name).symlink_to(shutil.which(name))
        shutil.copy(HERE / "mock_runtime.py", bin_dir / "mock_runtime.py")
        (bin_dir / "mode").write_text(mode)
        for name in ("claude", "codex"):
            (bin_dir / name).write_text('#!/bin/sh\nexec "' + sys.executable + '" -B "' + str(bin_dir / "mock_runtime.py") + '" "$@"\n')
            (bin_dir / name).chmod(0o700)
        env = self.env(root / "home", str(bin_dir) + ":/usr/bin:/bin")
        env["AGENT_LYCEUM_HOME"] = str(config)
        for name in ("claude", "codex"):
            require(shutil.which(name, path=env["PATH"]) == str(bin_dir / name), "a real runtime is reachable")
        self.checkout(case, "base", root / "repo")
        source, reference = Path.home() / case["repo"], self.meta["inputs"][case["id"]]["reference"]
        (bin_dir / "ref.patch").write_bytes(self.git(source, "diff", "--binary", case["base"], reference))
        protocol, roles = self.plan["model_protocol_only"], {}
        kept = self.inputs / (case["id"] + "-candidate") / "config"
        for key in ("writer", "reviewer"):
            role = protocol[key]
            rel = Path("agents") / role["agent"] / "AGENT.md"
            (config / rel.parent / "memory").mkdir(parents=True)
            shutil.copy(kept / rel, config / rel)
            require(sha(config / rel) == self.meta["role_sha256"][role["agent"]], "role changed")
            roles[role["agent"]] = {**{k: role[k] for k in ("runtime", "effort", "model")}, "resume": False, "fallback": [],
                                    "agent_md": str(rel), "memory": {"global": str(rel.parent / "memory")}}
        (config / "team.yaml").write_text(json.dumps(dict(agents=roles, runtime_access="i-trust-this-host-and-providers-without-read-isolation")))
        project = dict(dir=str(root / "repo"), team=dict(lead="frontend"), agents=dict(frontend=dict(can_message="all")),
                       dispatcher=dict(max_rounds=self.rounds, wake_timeout_sec=self.limit, retry=0, fallback=[]),
                       verify=dict(cross_runtime=True, commands=[dict(name="fixture", run="git diff --check", timeout_sec=30)]),
                       solo=dict(pipeline=dict(enabled=True, reviewer="frontend-reviewer", max_review_rounds=protocol["max_review_rounds"])))
        (config / "projects/probe").mkdir(parents=True)
        (config / "projects/probe/project.yaml").write_text(json.dumps(project))
        for name, digest in case["extra_files"].items():
            (config / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(kept / name, config / name)
            require(sha(config / name) == digest, "extra file changed")
        shutil.copy(self.task(case), root / "task.md")
        return env

    def simulate_one(self, job):
        case, mode = job
        root = self.work / "runs" / (case["id"] + "-" + mode)
        env = self.configure(case, mode, root)
        project = json.loads((root / "config/projects/probe/project.yaml").read_text())
        require(project["team"] == {"lead": "frontend"} and list(project["agents"]) == ["frontend"], "Solo config")
        # One fixed file for every step. npx is not asked again, because `@latest` could name another release by then.
        package = lambda: json.loads(sp.check_output(["node", HERE / "provenance.mjs", "check", self.work / "pin.json"], env=env))
        used_package = package()
        cli = ["node", used_package["cli"]]
        limit = SCALED.get(mode, self.limit)
        code, seconds, cleanup = timed(cli + ["run", "--agent", "frontend", "--task-file", root / "task.md", "-p", "probe"], root / "repo", env, root / "run.log", limit)
        state_file, = (root / "config/projects/probe/runs").glob("*/state.json")
        load = lambda: json.loads(state_file.read_text())
        state, exits = load(), [code]
        # Plain resumes after failures share the rounds and the one wall-clock limit of the first launch.
        while mode.startswith("rounds") and state["rounds"] < self.rounds and state["end_reason"] != "done" and code is not None and len(exits) < 2 * self.rounds:
            code, used, more = timed(cli + ["resume", state["run_id"], "-p", "probe"], root / "repo", env, root / ("resume-" + str(len(exits)) + ".log"), limit - seconds)
            seconds, state = round(seconds + used, 2), load()
            exits.append(code)
            cleanup = {k: v + more[k] for k, v in cleanup.items()}
        extra = None
        if mode.startswith("rounds"):
            before = (root / "bin/calls").read_text()
            extra = dict(exit=timed(cli + ["resume", state["run_id"], "-p", "probe"], root / "repo", env, root / "resume-extra.log", limit - seconds)[0])
            state = load()
            extra.update(newCalls=len((root / "bin/calls").read_text().split()) - len(before.split()), rounds=state["rounds"], endReason=state["end_reason"])
        reports = {}
        for kind in ("tasks", "solo"):
            with (root / (kind + ".err")).open("w") as err:
                reports[kind] = json.loads(sp.check_output(cli + ["eval", kind, "-p", "probe", "--run", state["run_id"], "--json"], cwd=root / "repo", env=env, stderr=err, timeout=60))
            (root / (kind + ".json")).write_text(json.dumps(reports[kind]))
        task, = reports["tasks"]["tasks"]
        delivery, protocol = task["delivery"], self.plan["model_protocol_only"]["writer"]
        calls = (root / "bin/calls").read_text().split()
        # The script wrote down its own pid and that of its detached child, so they are checked without relying on the tracker.
        pids = [int(p) for p in (root / "bin/pids").read_text().split()] if (root / "bin/pids").exists() else []
        cleanup.update(scripted=len(pids), scriptedAlive=len(set(pids) & set(processes())))
        row = dict(case=case["id"], group=case["group"], mode=mode, exit=code, timedOut=code is None, seconds=seconds, limitSeconds=limit, launches=len(exits), extraResume=extra,
                   outcome=task["outcome"], endReason=task["endReason"], rounds=state["rounds"], maxRounds=state["max_rounds"], attempts=task["attempts"], interrupted=task["interrupted"],
                   writerCalls=calls.count("writer"), reviewCalls=calls.count("review"), reworkRounds=delivery["rework"], first=delivery["first"], fixed=delivery["fixed"],
                   gate=task["gate"], gateReason=task.get("gateReason"), verification=task["verification"], review=task["review"],
                   modelCoverageComplete=task["modelCoverageComplete"], modelMatches=task["runtimes"] == [protocol["runtime"] + "/" + protocol["model"]],
                   baseMatches=delivery["base"] == case["base"], reviewsKept=len(delivery["attempts"]), cleanup=cleanup, package=dict(used_package["facts"], unchangedDuringRun=package() == used_package))
        if mode in ("baseline", "candidate", "fix") and delivery["head"]:
            tree = root / "delivery"
            tree.mkdir()
            sp.run(["tar", "xf", "-", "-C", tree], input=self.git(root / "repo", "archive", delivery["head"]), check=True)
            deps = self.work / "trees" / (case["id"] + "-base/repo/node_modules")
            require(sha(tree / "pnpm-lock.yaml") == sha(deps.parent / "pnpm-lock.yaml"), "lock")
            (tree / "node_modules").symlink_to(deps)
            row["frozen"] = self.frozen(case, tree, root / "home/frozen", root / "frozen.log", "base" if mode == "baseline" else "reference")
            row["frozen"]["headDigest"] = hashlib.sha256(delivery["head"].encode()).hexdigest()
        (root / "result.json").write_text(json.dumps(row, indent=2))
        return row

    def simulate(self, only=None):
        jobs = [(c, arm) for arm in ("baseline", "candidate") for c in self.cases] + [(self.case(c), m) for m, c in MODES.items()]
        jobs = [j for j in jobs if not only or j[1] in only]
        with ThreadPoolExecutor(4) as pool:
            for row in pool.map(self.simulate_one, jobs):
                print(json.dumps(row), flush=True)

    def report(self):
        rows = lambda pattern: [json.loads(p.read_text()) for p in sorted(self.work.glob(pattern))]
        package = json.loads((self.work / "pin.json").read_text())["facts"]
        simulated = rows("runs/*/result.json")
        for row in simulated:
            seen = row.pop("package")
            require(seen.pop("unchangedDuringRun") and seen == package, "a run used another package")
        pairing = json.loads((self.work / "pairs.json").read_text()) if (self.work / "pairs.json").exists() else None
        require(pairing is None or pairing.pop("package") == package, "the pairing used another package")
        # Task commands can name private files, so only their kind is reported.
        kind = lambda cmd: "lint" if "lint" in cmd else "types" if "tsc" in cmd else "full tests" if cmd.endswith("vitest run") else "named test"
        original = [dict(r, command=kind(r["command"])) for r in rows("trees/*/original-*.json")]
        print(json.dumps(dict(kit="274-replay-v1", kitSha256=LOCK, npm=dict(package, unchangedDuringRun=True),
                              limits=dict(rounds=self.rounds, seconds=self.limit), setup=rows("trees/*/setup.json"), original=original,
                              frozen=rows("trees/*/frozen.json"), simulated=simulated, modelPairs=0, pairing=pairing), indent=2, ensure_ascii=False))


if __name__ == "__main__":
    stage, *paths = sys.argv[1:5]
    require(stage in ("setup", "checks", "simulate", "report"), "unknown stage")
    suite = Suite(*paths)
    suite.simulate(sys.argv[5:]) if stage == "simulate" else getattr(suite, stage)()
