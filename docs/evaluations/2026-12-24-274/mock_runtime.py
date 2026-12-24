"""Scripted stand-in for both runtimes. It never contacts a model."""
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

args = sys.argv[1:]
if "--version" in args:
    sys.exit(print("2.1.9 (fixture) codex-cli 0.178.0"))
if "--help" in args:
    sys.exit(print("--json --output-format --effort --resume --sandbox --settings --config"))
base = Path(__file__).resolve().parent
mode = (base / "mode").read_text()
calls = base / "calls"
prompt = sys.stdin.read()


def count(kind):
    return calls.read_text().split().count(kind) if calls.exists() else 0


def record(kind):
    with calls.open("a") as f:
        f.write(kind + "\n")


def review():
    target = json.loads(re.search(r"^Review target JSON: (.+)$", prompt, re.M)[1])
    returned = mode in ("fix", "rounds", "rounds-stop", "deadline") and count("review") == 0
    record("review")
    target["checks"] = [dict(id=i, result="fail" if returned else "pass", ref="verify:1") for i in target["required"]]
    target["findings"] = ["verify:1"] if returned else []
    text = "FINDING: blocking in-scope | Complete missing regression coverage\n" if returned else ""
    text += "REVIEW_EVIDENCE: " + json.dumps(target, separators=(",", ":"))
    text += "\nREVIEW_VERDICT: " + ("changes_requested" if returned else "pass")
    Path(args[args.index("-o") + 1]).write_text(text)
    print(json.dumps(dict(type="thread.started", thread_id="simulated")))
    print(json.dumps(dict(type="turn.completed", usage={"output_tokens": 1})))


def write():
    record("writer")
    n = count("writer")
    if mode == "timeout" or (mode == "deadline" and n == 2):
        # One child leaves the process group, as a background tool of a real runtime could.
        child = subprocess.Popen(["/bin/sleep", "60"], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        (base / "pids").write_text(str(os.getpid()) + " " + str(child.pid))
        time.sleep(60)
    if mode == "failure" or (mode.startswith("rounds") and n < 19) or (mode == "rounds-stop" and n == 20):
        print(json.dumps(dict(is_error=True, result="API Error: Connection refused", session_id="simulated")))
        sys.exit(1)
    if mode == "candidate" or (mode == "fix" and n == 2):
        subprocess.run(["git", "apply", base / "ref.patch"], check=True)
    else:
        Path("fixture-only.txt").write_text("deliberately incomplete scripted result " + str(n) + "\n")
    agent = os.environ["AGENT_LYCEUM_AGENT"]
    out = next(Path(a) for a in args if a.endswith("/outbox/" + agent))
    (out / "mock.md").write_text("---\nto: " + agent + "\ntype: done\nsubject: scripted\noutcome: completed\n---\n\n## Result\nok\n\n"
                                 "## Files\n- fixture\n\n## Verification\nscripted\n\n## Decisions\nNone\n\n## Not done\nNone\n")
    print(json.dumps(dict(result="scripted fixture", session_id="simulated", usage={"output_tokens": 1})))


review() if "-o" in args else write()
