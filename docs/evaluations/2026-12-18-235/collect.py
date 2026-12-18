"""Check independent Solo traces and export only synthetic probe data."""
import hashlib
import json
import os
import re
import sys
from pathlib import Path

if not __debug__:
    sys.exit("Assertions required")
root = Path(sys.argv[1]).resolve()
project = root / "home/projects/demo"
sessions = Path(os.getenv("CODEX_HOME", Path.home() / ".codex")) / "sessions"
command = "VERIFY_TIMEOUT_MS=3000 node .agents/skills/verify/verify.mjs"
digests = {
    "verify-v1": "2f95b99c2451839639413c3be45e3f5c7290bc87a53d91fefd9caca1a7adec19",
    "verify-v2": "b167ca5b167bd8041343030d585969569a5aa85dee18fa36135fe8de629a94c3",
}


def events(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def collect(sample, run):
    state = json.loads((run / "state.json").read_text())
    assert re.fullmatch(r"[0-9]{8}T[0-9]{9}Z-[0-9a-f]{32}", run.name)
    assert state["run_id"] == run.name and state["solo_agent"] == "engineer"
    assert state["task_summary"].startswith(f"Acceptance sample {sample}.")
    wake, = [e for e in events(run / "log.jsonl") if e["event"] == "wake"]
    assert wake["runtime"] == "codex" and wake["ok"]
    tree = project / "worktrees" / run.name / "engineer"
    version = "verify-v1" if sample == "baseline" else "verify-v2"
    sha = hashlib.sha256((tree / ".agents/skills/verify/verify.mjs").read_bytes()).hexdigest()
    assert sha == digests[version]

    session = state["sessions"]["engineer"]
    trace, = sessions.rglob(f"*-{session}.jsonl")
    records = events(trace)
    assert {e["payload"]["model"] for e in records if e["type"] == "turn_context"} == {"gpt-6.2-sol"}
    items = [e["payload"].get("item", {}) for e in records
             if e["type"] == "event_msg" and e["payload"]["type"] == "item_completed"]
    call, = [i for i in items if i["type"] == "CommandExecution" and i["command"][-1] == command]
    assert call["cwd"] == tree.as_uri()
    marker, line = call["aggregated_output"].splitlines()
    assert marker == version
    stdout = json.loads(line)
    artifact, = (tree / ".evidence").glob("verify-*.json")
    assert re.fullmatch(r"verify-[0-9]+\.json", artifact.name)
    assert stdout.pop("evidence") == ".evidence/" + artifact.name
    result = json.loads(artifact.read_text())
    public_result = {k: result[k] for k in ("status", "exitCode", "durationMs", "command")}
    assert stdout == public_result
    assert result["command"] == "npm test"
    assert type(result["durationMs"]) is int and result["durationMs"] >= 0
    if result["logTail"] != "\n> test\n> node check.cjs\n\nprobe\n":
        sys.exit("Unexpected Skill log; refusing evidence export")
    timeout = sample == "timeout"
    code = None if timeout else 7 if sample == "fail" else 0
    assert result["exitCode"] == code and call["exit_code"] == (2 if timeout else code)
    assert result["status"] == ("unverified" if timeout else "failed" if code else "passed")
    assert result.get("error") == ("timed out after 3000 ms" if timeout else None)

    if timeout:
        public_result["error"] = result["error"]
    public_result["logTail"] = result["logTail"]

    gate, = state["verify"]
    check, = gate["commands"]
    head = state["result_branch"]["head"]
    assert re.fullmatch(r"[0-9a-f]{40}", head)
    assert state["end_reason"] == "done"
    assert state["result_branch"]["base"] == head == (root / f"{sample}.head").read_text().strip()
    assert gate["passed"] is (code == 0)
    assert state["outcome"] == ("completed" if code == 0 else "partial")
    assert int((root / f"{sample}.rc").read_text()) == (0 if code == 0 else 2)
    assert check["name"] == "independent" and check["timed_out"] is timeout
    assert check["exit"] == code
    action = "setTimeout(()=>{},15000)" if timeout else f"process.exit({code})"
    script = f"console.log('probe'); {action}"
    assert (tree / "check.cjs").read_text().strip() == script
    spec = dict(name="independent", run=f'node -e "{script}"', timeout_sec=3)
    encoded = json.dumps(spec, separators=(",", ":")).encode()
    assert hashlib.sha256(encoded).hexdigest() == check["command_digest"]
    assert check["log"] == "verify/1-independent.log"
    assert type(check["ms"]) is int and check["ms"] >= 0
    public_check = {k: check[k] for k in ("name", "exit", "ms", "timed_out", "log")}
    if "fingerprint" in check:
        assert re.fullmatch(r"[0-9a-f]{16}", check["fingerprint"])
        public_check["fingerprint"] = check["fingerprint"]
    public_check["command_digest"] = check["command_digest"]
    log = (run / check["log"]).read_text().strip()
    assert log == "probe"
    return dict(sample=sample, run=run.name, head=head, skillSha256=sha,
                agent=dict(command=command, marker=marker, exit=call["exit_code"],
                           artifact=artifact.name, result=public_result),
                dispatcher=dict(passed=gate["passed"], output=log, command=spec["run"], **public_check),
                outcome=state["outcome"], reason=state["end_reason"],
                cliExit=int((root / f"{sample}.rc").read_text()))


samples = ["baseline", "pass", "fail", "timeout"]
runs = sorted((project / "runs").glob("*/state.json"))
assert len(runs) == len(samples)
print(json.dumps([collect(s, p.parent) for s, p in zip(samples, runs)], indent=2))
