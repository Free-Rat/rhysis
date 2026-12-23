"""Shared by the local agent nodes (local-nodes/harness, local-nodes/agent-*).

A node imports it from $RHYSIS_ROOT/scripts, so each role stays one directory
holding its prompt and its harness presets, and the mechanisms live here once:

- the harness: RHYSIS_HARNESS names a preset of the role, or is a custom
  command that reads the prompt on stdin (trusted, not restricted). It runs in
  its own process group under a deadline, RHYSIS_HARNESS_TIMEOUT seconds;
- Forgejo: FORGEJO_HOST (as in scripts/forgejo-api.sh) and a token read from
  the file named by RHYSIS_FORGEJO_TOKEN_FILE. The token stays in this process:
  git gets only the file's path, through a credential helper on its command
  line, and the harness gets neither. This keeps the token out of argv, logs
  and the harness' environment; it is no boundary: the harness runs as the
  same user and could read the file.
"""
import json
import os
import shlex
import signal
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_TIMEOUT = 3600
# Below the 5 s after which scripts/rhysis-local.py KILLs the node itself, so a
# stopped node still gets to KILL its harness.
GRACE_S = 3
STOP_SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
# Variables that would point git at another repository than its working directory.
GIT_REDIRECTS = ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
                 "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE")
TOKEN_FILE = "RHYSIS_FORGEJO_TOKEN_FILE"


def log(message):
    print(message, file=sys.stderr, flush=True)


def fail(message):
    sys.exit(message)


def read_inputs():
    return {m["port"]: m["data"] for m in map(json.loads, sys.stdin)}


def emit(port, data):
    print(json.dumps({"port": port, "data": data}), flush=True)


class Harness:
    def __init__(self, presets, default="claude"):
        choice = os.environ.get("RHYSIS_HARNESS", default)
        self.preset = choice in presets
        self.command = presets[choice] if self.preset else shlex.split(choice)
        if not self.command:
            fail("RHYSIS_HARNESS is empty: use a preset or a command")

    def run(self, prompt, cwd=None):
        """The harness' stdout. Fails on a non-zero exit or past the deadline."""
        try:
            timeout = int(os.environ.get("RHYSIS_HARNESS_TIMEOUT", DEFAULT_TIMEOUT))
        except ValueError:
            fail("RHYSIS_HARNESS_TIMEOUT must be a number of seconds")
        env = {k: v for k, v in os.environ.items() if k != TOKEN_FILE and k not in GIT_REDIRECTS}
        if self.preset:
            # A preset never inherits another Claude Code session's variables;
            # the caller's account and provider selection stay. A custom command
            # is the caller's own and keeps the caller's environment.
            keep = ("CLAUDE_CONFIG_DIR", "CLAUDE_CODE_USE_", "CLAUDE_CODE_OAUTH_TOKEN")
            env = {k: v for k, v in env.items() if not k.startswith("CLAUDE") or k.startswith(keep)}
            cwd = cwd or tempfile.gettempdir()
        # Only the program name: a custom command's arguments may hold secrets.
        log(f"harness: {os.path.basename(self.command[0])} "
            f"({len(prompt)} bytes of prompt, {timeout} s deadline)")
        # The harness has its own group, so a signal to the node's group does
        # not reach it: the node passes it on (see `stopped`).
        handlers = {number: signal.signal(number, stopped) for number in STOP_SIGNALS}
        process = None
        try:
            process = subprocess.Popen(
                self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, env=env, cwd=cwd, text=True, start_new_session=True,
            )
            stdout, stderr = process.communicate(prompt, timeout=timeout)
        except subprocess.TimeoutExpired:
            stop_group(process)
            fail(f"harness timed out after {timeout} s; its process group was killed")
        finally:
            # Also after a normal exit: nothing the harness started outlives it.
            if process is not None:
                stop_group(process)
            if signal.getsignal(signal.SIGTERM) is not signal.SIG_IGN:  # not stopping
                for number, handler in handlers.items():
                    signal.signal(number, handler)
        sys.stderr.write(stderr[-2000:])
        report_usage(stdout)
        if process.returncode:
            fail(f"harness exited with {process.returncode}")
        return stdout


def stopped(number, _frame):
    """A stop signal: unwinds the node (a running harness' group is
    stopped on the way out, temporary clones removed) and exits non-zero."""
    # A second signal must not cut that unwinding short.
    for other in STOP_SIGNALS:
        signal.signal(other, signal.SIG_IGN)
    sys.exit(f"stopped by {signal.Signals(number).name}")


def stop_group(process):
    """TERM the whole group, so tools the harness started die with it; KILL
    what is left after GRACE_S seconds; give up after twice that (a zombie
    nobody reaps)."""
    started, number = time.monotonic(), signal.SIGTERM
    while time.monotonic() < started + 2 * GRACE_S:
        process.poll()  # reap the leader, or its zombie keeps the group alive
        try:
            os.killpg(process.pid, number)
        except ProcessLookupError:
            return
        if number == signal.SIGTERM:
            number = 0
        if time.monotonic() >= started + GRACE_S:
            number = signal.SIGKILL
        time.sleep(0.05)


def report_usage(stdout):
    """Logs what the harness reports about its usage (claude --output-format
    json, codex exec --json); it is node metadata, not an output."""
    try:
        documents = [json.loads(stdout)]
    except ValueError:
        documents = []
        for line in stdout.splitlines():
            try:
                documents.append(json.loads(line))
            except ValueError:
                pass
    keys = ("type", "usage", "total_cost_usd", "num_turns", "duration_ms")
    found = [{k: d[k] for k in keys if k in d}
             for d in documents if isinstance(d, dict) and isinstance(d.get("usage"), dict)]
    log(f"harness usage: {json.dumps(found) if found else 'not reported'}")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """urllib would send the token on to wherever a redirect points."""

    def redirect_request(self, *_):
        return None


class Forgejo:
    def __init__(self):
        self.host = os.environ.get("FORGEJO_HOST", "https://git.free-rat.dev").rstrip("/")
        path = os.environ.get(TOKEN_FILE)
        if not path:
            fail(f"{TOKEN_FILE} must name the file holding the Forgejo token")
        # Absolute, as git's helper reads it from another working directory.
        self._path = os.path.abspath(path)
        try:
            self._token = Path(self._path).read_text().strip()
        except OSError as error:
            fail(f"cannot read {TOKEN_FILE}: {error.strerror}")
        if not self._token:
            fail(f"the file named by {TOKEN_FILE} is empty")
        # A token with a line break or a control character would make the
        # header invalid, and urllib's error message would quote it.
        if not self._token.isprintable() or any(c.isspace() for c in self._token):
            fail(f"the file named by {TOKEN_FILE} must hold one token, no spaces")
        self._opener = urllib.request.build_opener(NoRedirect)

    def request(self, method, path, body=None):
        request = urllib.request.Request(
            f"{self.host}/api/v1/{path}", method=method,
            data=None if body is None else json.dumps(body).encode(),
            headers={"authorization": f"token {self._token}", "accept": "application/json",
                     "content-type": "application/json"},
        )
        try:
            with self._opener.open(request, timeout=60) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            fail(f"Forgejo {method} {path}: HTTP {error.code}")
        except (urllib.error.URLError, OSError, ValueError) as error:
            fail(f"Forgejo {method} {path}: {error}")

    def pages(self, path):
        """Every item of a paginated list."""
        items, page = [], 1
        separator = "&" if "?" in path else "?"
        while True:
            batch = self.request("GET", f"{path}{separator}limit=50&page={page}")
            if not batch:
                return items
            items.extend(batch)
            page += 1

    def git(self, *args, cwd=None):
        """git with this host's credentials and no other helper. The helper reads
        the token file itself, so the token is in no argv or environment."""
        helper = ("!f() { test \"$1\" = get || return 0; echo username=rhysis; "
                  f"printf 'password=%s\\n' \"$(tr -d '\\r\\n' < \"${TOKEN_FILE}\")\"; }}; f")
        return git("-c", "credential.helper=", "-c", f"credential.{self.host}.helper={helper}",
                   *args, cwd=cwd, env={TOKEN_FILE: self._path})


def git(*args, cwd=None, env=None):
    """git without hooks, prompts, askpass, repository redirects or tracing (a
    curl trace can log the credentials), and without the token file's path
    unless `env` passes it."""
    clean = {k: v for k, v in os.environ.items() if k != TOKEN_FILE and k not in GIT_REDIRECTS
             and k not in ("GIT_ASKPASS", "SSH_ASKPASS", "GIT_CONFIG_PARAMETERS",
                           "GIT_CURL_VERBOSE") and not k.startswith("GIT_TRACE")}
    result = subprocess.run(
        ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.askPass=", *args],
        cwd=cwd, env={**clean, "GIT_TERMINAL_PROMPT": "0", **(env or {})},
        text=True, stdout=subprocess.PIPE, timeout=600,
    )
    if result.returncode:
        command = next(a for a in args if not a.startswith("-") and "=" not in a)
        fail(f"git {command} failed with {result.returncode}")
    return result.stdout.strip()
