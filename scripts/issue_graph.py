"""Write graphs/issues.json: open ready-for-agent issues and the issues blocking them.

An issue blocked by an open issue outside that set cannot run yet, so it is
left out along with everything that depends on it. Closed blockers are assumed
merged into the base branch and are dropped.
"""
import json
from pathlib import Path
import subprocess
import sys

root = Path(__file__).resolve().parent.parent


def api(path):
    output = subprocess.run([root / "scripts/forgejo-api.sh", "GET", path],
                            check=True, capture_output=True, text=True).stdout
    return json.loads(output)


issues = api("issues?state=open&type=issues&labels=ready-for-agent&limit=50")
blockers = {
    issue["number"]: [b for b in api(f"issues/{issue['number']}/dependencies") if b["state"] == "open"]
    for issue in issues
}
selected = set(blockers)
while excluded := {n for n in selected if any(b["number"] not in selected for b in blockers[n])}:
    for number in sorted(excluded):
        print(f"skipping #{number}: blocked by an open issue that is not ready", file=sys.stderr)
    selected -= excluded

graph = {str(n): sorted(b["number"] for b in blockers[n]) for n in sorted(selected)}
(root / "graphs/issues.json").write_text(json.dumps(graph, indent=2) + "\n")
print(f"wrote {len(graph)} issues to graphs/issues.json", file=sys.stderr)
