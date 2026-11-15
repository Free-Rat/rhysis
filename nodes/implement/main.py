import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import threading

ISSUE = int("@issue@")
GIT = "@git@"
BRANCH = f"issue/{ISSUE}"


def log(message):
    print(f"[issue {ISSUE}] {message}", file=sys.stderr, flush=True)


def fail(message):
    log(message)
    sys.exit(1)


def git(*args, cwd=None, check=True):
    result = subprocess.run([GIT, *args], cwd=cwd, text=True, stdout=subprocess.PIPE)
    if check and result.returncode:
        fail(f"git {' '.join(args)} failed")
    return result.stdout.strip()


def emit(result):
    print(json.dumps({"port": "done", "data": result}), flush=True)


# One record per blocking issue; port names carry no information beyond the record.
blockers = sorted((m["data"] for m in map(json.loads, sys.stdin)), key=lambda r: r["issue"])

# The engine's working directory selects the repository.
repo = Path(git("rev-parse", "--show-toplevel"))
state = Path(git("rev-parse", "--path-format=absolute", "--git-common-dir")) / "rhysis"
state.mkdir(exist_ok=True)
worktrees = Path(os.environ.get("RHYSIS_WORKTREES", repo.parent / f"{repo.name}-worktrees"))
worktree = worktrees / f"issue-{ISSUE}"
marker = state / f"issue-{ISSUE}.json"
existing = git("rev-parse", "--verify", "-q", f"refs/heads/{BRANCH}", check=False)

# Resume: the engine has no retries, so a rerun reuses issues already implemented,
# provided the branch has not moved and still contains every blocker's commit.
def contains(commit, ancestor):
    return subprocess.run([GIT, "merge-base", "--is-ancestor", ancestor, commit]).returncode == 0


if existing and marker.exists():
    result = json.loads(marker.read_text())
    if result["commit"] == existing and all(contains(existing, b["commit"]) for b in blockers):
        log(f"already implemented at {existing[:12]}; reusing {BRANCH}")
        emit(result)
        sys.exit(0)
if existing:
    fail(
        f"branch {BRANCH} exists from an earlier attempt; inspect it, then run "
        f"`git worktree remove {worktree}` and `git branch -D {BRANCH}` to retry"
    )

if blockers:
    start = blockers[0]["commit"]
else:
    base_ref = os.environ.get("RHYSIS_BASE", "main")
    start = git("rev-parse", "--verify", f"{base_ref}^{{commit}}")
worktrees.mkdir(parents=True, exist_ok=True)
subprocess.run([GIT, "worktree", "add", "-b", BRANCH, str(worktree), start],
               stdout=sys.stderr, check=True)
# A join stacks this issue on all of its blockers' work.
for blocker in blockers[1:]:
    merged = subprocess.run(
        [GIT, "merge", "--no-edit", "-m", f"Merge {blocker['branch']} into {BRANCH}", blocker["commit"]],
        cwd=worktree, stdout=sys.stderr,
    )
    if merged.returncode:
        git("merge", "--abort", cwd=worktree, check=False)
        fail(f"blocker branches conflict when merging {blocker['branch']}; resolve by hand")
base = git("rev-parse", "HEAD", cwd=worktree)

prompt = (
    f"/implement Forgejo issue #{ISSUE}. Read it with `scripts/tea.sh issues {ISSUE} --comments` "
    "(see docs/agents/issue-tracker.md). The work of every issue blocking it is already on this "
    f"branch. Commit to the current branch ({BRANCH}). Do not push, open a pull request, "
    "or change the issue."
)
command = [
    os.environ.get("RHYSIS_CLAUDE", "claude"), "-p", prompt,
    *shlex.split(os.environ.get("RHYSIS_CLAUDE_ARGS", "--permission-mode auto")),
]
log(f"running Claude in {worktree}")
# Claude's transcript goes to stderr and a log file; stdout carries only the result record.
with open(state / f"issue-{ISSUE}.log", "w") as transcript:
    claude = subprocess.Popen(command, cwd=worktree, stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    timeout = float(os.environ.get("RHYSIS_TIMEOUT_HOURS", "3")) * 3600
    timer = threading.Timer(timeout, claude.kill)
    timer.start()
    for line in claude.stdout:
        transcript.write(line)
        transcript.flush()
        sys.stderr.write(f"[issue {ISSUE}] {line}")
    status = claude.wait()
    timer.cancel()
if status:
    fail(f"Claude exited with status {status}; transcript in {transcript.name}")

commit = git("rev-parse", "HEAD", cwd=worktree)
if commit == base:
    fail("Claude made no commits")
if git("status", "--porcelain", cwd=worktree):
    fail(f"uncommitted changes left in {worktree}")
result = {"issue": ISSUE, "branch": BRANCH, "base": base, "commit": commit}
marker.write_text(json.dumps(result))
emit(result)
