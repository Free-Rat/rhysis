#!/usr/bin/env python3
"""rhysis-local: the engine or server with local-nodes/ merged into a private
catalog snapshot (the flake app `local`, which supplies the store paths).

usage: rhysis-local.py ENGINE_BIN BASE_CATALOG SCHEMAS UI run|check|serve [ARGS...]

Process model:
- The INT, TERM and HUP handlers are installed before any child starts.
- Every child (the catalog merge, then the engine or server) starts through
  `Supervisor.run`, in its own process group, which becomes the current group.
- On a signal: remember the first one, send TERM to the current group and KILL
  it GRACE_S later. No child starts once the launcher has been signalled.
- A child is over only when its whole group is gone: what an exited child
  leaves in its group gets TERM, then KILL after GRACE_S. The snapshot and the
  serve lock go only after that.
- Exit status: 128 + the first signal if the launcher was signalled, else the
  child's status (128 + N if the child died from signal N).
"""
import fcntl
import ipaddress
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

USAGE = "usage: rhysis-local run|check|serve [args]"
GRACE_S = 5
STOP_SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
# Engine options and how many values each takes (engine/crates/engine/src/main.rs);
# every server option takes one value (engine/crates/server/src/main.rs).
ENGINE_VALUES = {"--catalog": 1, "--events": 1, "--run-id": 1, "--inputs": 1, "--input": 2}
LISTEN = re.compile(r"(?:\[([0-9a-fA-F:]+)\]|([0-9.]+)):[0-9]{1,5}\Z")


class Supervisor:
    def __init__(self):
        self.group = None
        self.signal = None
        self.deadline = None
        for number in STOP_SIGNALS:
            signal.signal(number, self.on_signal)

    def on_signal(self, number, _frame):
        if self.signal is None:
            self.signal = number
            self.deadline = time.monotonic() + GRACE_S
        self.kill(signal.SIGTERM)

    def kill(self, number):
        if self.group is not None:
            try:
                os.killpg(self.group, number)
            except ProcessLookupError:
                pass

    def run(self, argv, **popen):
        """The child's status once its group is gone; None if signalled before."""
        if self.signal is not None:
            return None
        child = subprocess.Popen(argv, stdin=subprocess.DEVNULL, process_group=0, **popen)
        self.group = child.pid
        # A signal that came while the child was starting found no group.
        if self.signal is not None:
            self.kill(signal.SIGTERM)
        while True:
            child.poll()
            try:
                os.killpg(self.group, 0)
            except ProcessLookupError:
                break
            if child.returncode is not None and self.deadline is None:
                self.deadline = time.monotonic() + GRACE_S
                self.kill(signal.SIGTERM)
            if self.deadline is not None and time.monotonic() >= self.deadline:
                self.kill(signal.SIGKILL)
            time.sleep(0.05)
        self.group = None
        if self.signal is None:
            self.deadline = None
        return 128 - child.returncode if child.returncode < 0 else child.returncode


def options(cmd, args):
    """(option, values) pairs; a value is never read as an option."""
    pairs, i = [], 0 if cmd == "serve" else 1  # run and check start with GRAPH
    while i < len(args):
        count = 1 if cmd == "serve" else ENGINE_VALUES.get(args[i], 0)
        pairs.append((args[i], args[i + 1:i + 1 + count]))
        i += 1 + count
    return pairs


def loopback(address):
    match = LISTEN.match(address)
    try:
        return bool(match) and ipaddress.ip_address(match[1] or match[2]).is_loopback
    except ValueError:
        return False


def main():
    supervisor = Supervisor()
    engine_bin, base, schemas, ui, *rest = sys.argv[1:]
    if not rest or rest[0] not in ("run", "check", "serve"):
        sys.exit(USAGE)
    cmd, args = rest[0], rest[1:]
    root = os.getcwd()
    if not os.path.isdir(f"{root}/local-nodes"):
        sys.exit("run from the repository root")
    os.environ["RHYSIS_ROOT"] = root
    os.umask(0o077)
    state = Path(os.environ.get("XDG_STATE_HOME") or f"{os.environ['HOME']}/.local/state",
                 "rhysis/local")
    for option, values in options(cmd, args):
        if option == "--catalog":
            sys.exit("rhysis-local builds the catalog itself; drop --catalog")
        # The server has no authentication and runs local nodes with this user's
        # environment, so it listens on a literal loopback IP only (a hostname
        # would be resolved by the server).
        if option == "--listen" and not (values and loopback(values[0])):
            sys.exit("rhysis-local serve listens on a loopback IP only"
                     " (127.0.0.1:PORT or [::1]:PORT)")
        if option == "--state-dir" and values:
            state = Path(values[0])
    if cmd == "serve":
        # One server per state directory: a starting server fails the running
        # records it finds, which would break another server's runs. The fd is
        # not inherited, so nothing the server starts can keep the lock.
        state.mkdir(parents=True, exist_ok=True)
        lock = os.open(state / ".rhysis-local.lock", os.O_WRONLY | os.O_APPEND | os.O_CREAT)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit(f"another rhysis-local serve uses {state}")
    snapshot = tempfile.mkdtemp(prefix="rhysis-local.")
    try:
        catalog = f"{snapshot}/catalog.json"
        nodes = sorted(str(p) for p in Path(root, "local-nodes").iterdir()
                       if p.is_dir() and not p.name.startswith("."))
        with open(catalog, "w") as out:
            status = supervisor.run([sys.executable, f"{root}/scripts/local-catalog.py", base,
                                     f"{snapshot}/nodes", schemas, *nodes], stdout=out)
        if status == 0:
            if cmd == "serve":
                command = [f"{engine_bin}/rhysis-server", "--catalog", catalog, "--ui", ui,
                           "--state-dir", str(state), *args]
            else:
                command = [f"{engine_bin}/rhysis", cmd, *args, "--catalog", catalog]
            status = supervisor.run(command)
    finally:
        shutil.rmtree(snapshot, ignore_errors=True)
    sys.exit(128 + supervisor.signal if supervisor.signal is not None else status)


if __name__ == "__main__":
    main()
