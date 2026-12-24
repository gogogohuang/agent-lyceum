"""Check the four #235 Skill samples link by link. Read-only and offline.

  python3 -B skill_chain.py [SESSIONS]

SESSIONS is a directory with the original Codex rollouts. Without it every link that needs them stays unknown.
A link is confirmed (recomputed or seen in an independent source), recorded (only the published export says so),
unknown (the evidence is gone) or mismatch. Any mismatch makes the exit code 1.
"""
import hashlib
import json
import re
import subprocess
import sys
from collections import Counter
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
EVIDENCE = HERE.parent / "2026-12-18-235/evidence.json"
SKILL = HERE.parent / "2026-12-16-282-s2-followup/fixture/skills/verify"


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def git_object(kind, data):
    return hashlib.sha1(kind.encode() + b" " + str(len(data)).encode() + b"\0" + data).hexdigest()


def tree(entries):
    """entries: name -> bytes for a file, dict for a directory."""
    rows = []
    for name, value in entries.items():
        folder = isinstance(value, dict)
        digest = tree(value) if folder else git_object("blob", value)
        rows.append((name + "/" * folder, (b"40000 " if folder else b"100644 ") + name.encode() + b"\0" + bytes.fromhex(digest)))
    return git_object("tree", b"".join(row for _, row in sorted(rows)))


def snapshot(sample):
    """The files run.sh commits for this sample."""
    marker, script = sample["agent"]["marker"], sample["dispatcher"]["command"][len('node -e "'):-1]
    files = {p.name: p.read_bytes() for p in SKILL.iterdir() if p.is_file()}
    files["verify.mjs"] = ("console.log('" + marker + "')\n").encode() + files["verify.mjs"]
    return {".agents": {"skills": {"verify": files}}, ".gitignore": b".evidence/\n", "package.json": b'{"scripts":{"test":"node check.cjs"}}\n',
            "check.cjs": (script + "\n").encode()}


def rebuilt(sample, parent, who, window=120):
    """run.sh commits just before the run starts. Find the second whose commit id is the recorded head."""
    start = int(datetime.strptime(sample["run"][:15] + "+0000", "%Y%m%dT%H%M%S%z").timestamp())
    head = "tree " + tree(snapshot(sample)) + "\n" + ("parent " + parent + "\n" if parent else "")
    for second in range(start + 1, start - window, -1):
        for zone in ("+0800", "+0000"):
            stamp = who + " " + str(second) + " " + zone
            if git_object("commit", (head + "author " + stamp + "\ncommitter " + stamp + "\n\n" + sample["sample"] + "\n").encode()) == sample["head"]:
                return True
    return False


def find_trace(sessions, run):
    if not sessions:
        return None
    day = datetime.strptime(run[:8], "%Y%m%d")
    folder = Path(sessions) / day.strftime("%Y/%m/%d")
    for path in sorted((folder if folder.is_dir() else Path(sessions)).glob("*.jsonl")):
        with path.open() as f:
            meta = json.loads(f.readline())
            if run in meta.get("payload", {}).get("cwd", ""):
                return [meta] + [json.loads(line) for line in f if line.strip()]
    return None


def check(sample, sessions, parent, who):
    links = {}
    agent, gate = sample["agent"], sample["dispatcher"]

    def compare(name, ok, why=None):
        links[name] = "confirmed" if ok else "mismatch"

    files = snapshot(sample)[".agents"]["skills"]["verify"]
    compare("skillVersion", sha256(files["verify.mjs"]) == sample["skillSha256"])
    spec = dict(name=gate["name"], run=gate["command"], timeout_sec=3)
    compare("gateCommand", sha256(json.dumps(spec, separators=(",", ":")).encode()) == gate["command_digest"])
    passed = gate["exit"] == 0 and not gate["timed_out"]
    compare("gateOutcome", gate["passed"] == passed and sample["outcome"] == ("completed" if passed else "partial") and sample["cliExit"] == (0 if passed else 2))
    # The export is a single source for these: the run directory was scratch data and is gone.
    links["gateExitAndLog"] = links["cliExit"] = "recorded"
    links["artifactFile"] = "recorded"
    links["contextManifest"] = "unknown"
    links["headContent"] = ("confirmed" if rebuilt(sample, parent, who) else "unknown") if who else "unknown"

    trace = find_trace(sessions, sample["run"])
    names = ("run", "head", "model", "instructionsRead", "command", "agentExit", "output", "artifactName")
    if trace is None:
        links.update(dict.fromkeys(names, "unknown"))
        return links, dict(provided="unknown", executed="unknown", inPrompt="unknown", harnessExit="unknown")
    meta = trace[0]["payload"]
    items = [r["payload"]["item"] for r in trace if r["type"] == "event_msg" and r["payload"].get("type") == "item_completed"]
    calls = [i for i in items if i["type"] == "CommandExecution"]
    runs = [i for i in calls if i["command"][-1] == agent["command"]]
    reads = [i for i in calls if i["command"][-1] == "cat .agents/skills/verify/SKILL.md" and i["exit_code"] == 0]
    compare("run", "/runs/" not in meta["cwd"] and "/worktrees/" + sample["run"] + "/" in meta["cwd"])
    compare("head", meta.get("git", {}).get("commit_hash") == sample["head"])
    compare("model", {r["payload"]["model"] for r in trace if r["type"] == "turn_context"} == {"gpt-6.2-sol"})
    compare("instructionsRead", len(reads) == 1 and reads[0]["aggregated_output"].encode() == files["SKILL.md"])
    compare("command", len(runs) == 1)
    if runs:
        call = runs[0]
        first, _, rest = call["aggregated_output"].partition("\n")
        try:
            printed = json.loads(rest)
        except ValueError:
            printed = {}
        result = agent["result"]
        compare("agentExit", call["exit_code"] == agent["exit"])
        compare("output", first == agent["marker"] and {k: printed.get(k) for k in ("status", "exitCode", "durationMs", "command")} == {k: result[k] for k in ("status", "exitCode", "durationMs", "command")})
        compare("artifactName", printed.get("evidence") == ".evidence/" + agent["artifact"])
    else:
        links.update(agentExit="mismatch", output="mismatch", artifactName="mismatch")
    body = files["SKILL.md"].decode().split("---\n", 2)[-1].strip()
    before = json.dumps([r["payload"] for r in trace if r["type"] == "response_item" and r["payload"].get("type") == "message" and r["payload"].get("role") != "assistant"])
    exposure = dict(provided="yes" if reads else "no", executed="yes" if runs else "no", inPrompt="yes" if json.dumps(body)[1:-1] in before else "no",
                    harnessExit=runs[0]["exit_code"] if runs else None)
    return links, exposure


def main(sessions=None):
    samples = json.loads(EVIDENCE.read_text())
    try:
        who = "{} <{}>".format(*(subprocess.check_output(["git", "config", "--global", key], text=True).strip() for key in ("user.name", "user.email")))
    except (OSError, subprocess.CalledProcessError):
        who = None
    rows, parent = [], None
    for sample in samples:
        links, exposure = check(sample, sessions, parent, who)
        parent = sample["head"]
        rows.append(dict(sample=sample["sample"], version=sample["agent"]["marker"], skillExit=sample["agent"]["exit"], testStatus=sample["agent"]["result"]["status"],
                         gate=dict(passed=sample["dispatcher"]["passed"], exit=sample["dispatcher"]["exit"], timedOut=sample["dispatcher"]["timed_out"]),
                         outcome=sample["outcome"], exposure=exposure, links=dict(sorted(links.items()))))
    totals = Counter(state for row in rows for state in row["links"].values())
    exposure = {key: dict(Counter(row["exposure"][key] for row in rows)) for key in ("provided", "executed", "inPrompt")}
    return dict(samples=rows, links=dict(totals), exposure=exposure, notLoaded=sum(r["exposure"]["provided"] == "no" for r in rows),
                learningEffect="not measurable: no approved proposal, no tidy receipt, one observation per input")


if __name__ == "__main__":
    report = main(*sys.argv[1:2])
    print(json.dumps(report, indent=2))
    sys.exit(int("mismatch" in report["links"]))
