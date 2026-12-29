#!/usr/bin/env python3
"""rhysis-local: the engine or server with directory nodes merged into a private
catalog snapshot (the flake app `local`, which supplies the store paths).

usage: rhysis-local.py ENGINE_BIN SHELL BASE_CATALOG SCHEMAS UI HELPER run|check|serve [ARGS...]

Catalog:
- No launcher options: run from the checkout; every `local-nodes/*/` joins the
  built catalog, and RHYSIS_ROOT is the checkout. `serve` works this way only.
- `run|check GRAPH --node NAME=DIR ...` (repeatable): from any directory, the
  catalog holds just these nodes; `--with-catalog` adds the built packages.
- The merge is HELPER (the packaged scripts/local-catalog.py), never a file of
  the current directory.

Process model:
- The INT, TERM and HUP handlers are installed before any child starts.
- Every child (the catalog merge, then the engine or server) starts through
  `Supervisor.run`, in its own process group, which becomes the current group.
  It starts as a gate that becomes the command only on the launcher's go, and
  the go is not given once the launcher has been signalled, so no command
  starts after a stop.
- On a signal: remember the first one, send TERM to the current group and to
  the direct child (which may have left the group), and KILL them GRACE_S later.
- A child is over once it is reaped and its group is gone: what an exited child
  leaves in its group gets TERM, then KILL after GRACE_S. Group members that
  are still listed REAP_S after the first KILL are zombies nobody in reach will
  reap, and are not waited for. The snapshot and the serve lock go only after.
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

USAGE = ("usage: rhysis-local serve [args] | rhysis-local run|check GRAPH"
         " [--node NAME=DIR]... [--with-catalog] [args]")
GRACE_S = 5
REAP_S = 1
STOP_SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
# Engine options and how many values each takes (engine/crates/engine/src/main.rs);
# every server option takes one value (engine/crates/server/src/main.rs).
ENGINE_VALUES = {"--catalog": 1, "--events": 1, "--run-id": 1, "--inputs": 1, "--input": 2}
LAUNCHER_VALUES = {"--node": 1, "--with-catalog": 0}
LISTEN = re.compile(r"(?:\[([0-9a-fA-F:]+)\]|([0-9.]+)):[0-9]{1,5}\Z")
# A private pipe gates exec without taking the command's stdin.
GATE = """import os, sys
fd = int(sys.argv[1])
if os.read(fd, 1) != b"g":
    sys.exit(125)
os.close(fd)
try:
    os.execv(sys.argv[2], sys.argv[2:])
except OSError as error:
    sys.exit(f"rhysis-local: {sys.argv[2]}: {error}")
"""


class Supervisor:
    def __init__(self):
        self.child = None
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
            except (ProcessLookupError, PermissionError):
                pass
        # Until it is reaped, the direct child's pid cannot be reused.
        if self.child is not None and self.child.returncode is None:
            try:
                os.kill(self.child.pid, number)
            except ProcessLookupError:
                pass

    def group_alive(self):
        """Whether the group has a member (zombies included), without /proc."""
        try:
            os.killpg(self.group, 0)
        except ProcessLookupError:
            return False
        except PermissionError:  # a member we may not signal is still a member
            pass
        return True

    def run(self, argv, inherit=(), **popen):
        """The child's status once it is over; None if signalled before."""
        if self.signal is not None:
            return None
        read_fd, write_fd = os.pipe()
        try:
            child = subprocess.Popen([sys.executable, "-I", "-c", GATE, str(read_fd), *argv],
                                     pass_fds=(read_fd, *inherit), process_group=0, **popen)
            self.child, self.group = child, child.pid
            if self.signal is None:
                os.write(write_fd, b"g")
        except BrokenPipeError:
            pass
        finally:
            os.close(read_fd)
            os.close(write_fd)
        killed = None
        while True:
            child.poll()
            now = time.monotonic()
            if child.returncode is not None:
                if not self.group_alive() or (killed is not None and now >= killed + REAP_S):
                    break
                if self.deadline is None:
                    self.deadline = now + GRACE_S
                    self.kill(signal.SIGTERM)
            if self.deadline is not None and now >= self.deadline:
                self.kill(signal.SIGKILL)
                killed = killed or now
            time.sleep(0.05)
        self.child = self.group = None
        if self.signal is None:
            self.deadline = None
        return 128 - child.returncode if child.returncode < 0 else child.returncode


def options(cmd, args):
    """(option, values) pairs after GRAPH; a value is never read as an option."""
    pairs, i = [], 0 if cmd == "serve" else 1  # run and check start with GRAPH
    while i < len(args):
        if args[i] in LAUNCHER_VALUES:
            count = LAUNCHER_VALUES[args[i]]
        else:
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
    engine_bin, shell, base, schemas, ui, helper, *rest = sys.argv[1:]
    if not rest or rest[0] not in ("run", "check", "serve"):
        sys.exit(USAGE)
    cmd, args = rest[0], rest[1:]
    pairs = options(cmd, args)
    launcher = [(option, values) for option, values in pairs if option in LAUNCHER_VALUES]
    args = args[:0 if cmd == "serve" else 1] + [
        arg for option, values in pairs if option not in LAUNCHER_VALUES
        for arg in (option, *values)]
    os.umask(0o077)
    state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state",
                 "rhysis/local")
    for option, values in pairs:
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
    if launcher:
        if cmd == "serve":
            sys.exit("rhysis-local serve uses the built catalog and local-nodes/;"
                     " --node and --with-catalog are for run and check")
        nodes = [values[0] for option, values in launcher if option == "--node" and values]
        if any(option == "--node" and not values for option, values in launcher) or not nodes:
            sys.exit(USAGE)
        if ("--with-catalog", []) not in launcher:
            base = "-"
    else:
        root = os.getcwd()
        if not os.path.isdir(f"{root}/local-nodes"):
            sys.exit("run from the repository root, or name nodes with --node NAME=DIR")
        os.environ["RHYSIS_ROOT"] = root
        nodes = [f"{p.name}={p}" for p in sorted(Path(root, "local-nodes").iterdir())
                 if p.is_dir() and not p.name.startswith(".")]
    if cmd == "serve":
        # One server per state directory: a starting server fails the running
        # records it finds, which would break another server's runs. The server
        # inherits the lock so it survives an abrupt launcher death.
        state.mkdir(parents=True, exist_ok=True)
        lock = os.open(state / ".rhysis-local.lock", os.O_WRONLY | os.O_APPEND | os.O_CREAT)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit(f"another rhysis-local serve uses {state}")
    snapshot = tempfile.mkdtemp(prefix="rhysis-local.")
    try:
        catalog = f"{snapshot}/catalog.json"
        with open(catalog, "w") as out:
            status = supervisor.run([sys.executable, "-I", helper, base, f"{snapshot}/nodes",
                                     schemas, *nodes], stdout=out)
        if status == 0:
            if cmd == "serve":
                command = [f"{engine_bin}/rhysis-server", "--catalog", catalog, "--shell", shell,
                           "--ui", ui, "--state-dir", str(state), *args]
            else:
                command = [f"{engine_bin}/rhysis", cmd, *args, "--catalog", catalog]
            status = supervisor.run(command, inherit=(lock,) if cmd == "serve" else ())
    finally:
        shutil.rmtree(snapshot, ignore_errors=True)
    sys.exit(128 + supervisor.signal if supervisor.signal is not None else status)


if __name__ == "__main__":
    main()
