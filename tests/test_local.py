"""The local node overlay: catalog merge rules, the toy graph and the agent node, with stubbed tools."""
import argparse
import base64
import http.client
import http.server
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
import urllib.parse
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--engine", required=True)
parser.add_argument("--server", required=True)
parser.add_argument("--catalog", required=True)
parser.add_argument("--schemas", required=True)
parser.add_argument("--script", required=True)
parser.add_argument("--supervisor", required=True)
parser.add_argument("--nodes", required=True)
parser.add_argument("--graph", required=True)
parser.add_argument("--launcher", required=True)
parser.add_argument("--library", required=True)
parser.add_argument("--agent-graph", required=True)
args, unittest_args = parser.parse_known_args()
sys.argv = [sys.argv[0], *unittest_args]

PY = f"#!{sys.executable}\n"


class Overlay(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="rhysis-local-test-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.base = json.loads(Path(args.catalog).read_text())
        # Copies of the checked-in nodes; the build sandbox has no /usr/bin/env.
        self.nodes = self.root / "local-nodes"
        shutil.copytree(args.nodes, self.nodes, copy_function=shutil.copyfile)
        for path in [self.nodes, *self.nodes.iterdir()]:
            path.chmod(0o755)
        for node in self.nodes.glob("*/node"):
            node.write_text(PY + node.read_text().split("\n", 1)[1])
            node.chmod(0o755)

    def merge(self, *node_dirs):
        out = self.root / f"snapshot-{len(list(self.root.glob('snapshot-*')))}"
        return subprocess.run(
            [sys.executable, args.script, args.catalog, str(out), args.schemas,
             *(f"{Path(d).name}={d}" for d in node_dirs)],
            capture_output=True, text=True,
        )

    def merged(self, *node_dirs):
        result = self.merge(*node_dirs)
        self.assertEqual(result.returncode, 0, result.stderr)
        path = self.root / "catalog.json"
        path.write_text(result.stdout)
        return json.loads(result.stdout), path

    def add_node(self, name, body, interface):
        directory = self.root / "extra" / name
        directory.mkdir(parents=True)
        (directory / "node").write_text(PY + body)
        (directory / "node").chmod(0o755)
        (directory / "interface.json").write_text(json.dumps(interface))
        return directory

    def text_node(self, name, **extra):
        port = {"schema": "text", **extra}
        return self.add_node(name, "print('x')\n", {
            "protocol": 1, "execution": "one-shot", "inputs": {}, "outputs": {"out": port}})

    def checkout(self):
        """A stand-in RHYSIS_ROOT holding the shared node library."""
        checkout = self.root / "checkout"
        (checkout / "scripts").mkdir(parents=True, exist_ok=True)
        shutil.copyfile(args.library, checkout / "scripts" / "rhysis_agent.py")
        return checkout


class Local(Overlay):
    def test_empty_overlay_is_the_base_catalog(self):
        catalog, _ = self.merged()
        self.assertEqual(catalog, self.base)

    def test_local_entries_use_canonical_schemas_and_full_hash(self):
        catalog, _ = self.merged(*sorted(self.nodes.iterdir()))
        text = next(s for s in self.base["figlet"]["schemas"] if s.endswith("-text.schema.json"))
        self.assertEqual(catalog["harness"]["schemas"], [text])
        self.assertRegex(catalog["harness"]["hash"], r"^local-[0-9a-f]{64}$")
        self.assertNotEqual(catalog["harness"]["executable"],
                            str(self.nodes / "harness" / "node"))

    def test_built_and_local_ports_connect(self):
        _, path = self.merged(*sorted(self.nodes.iterdir()))
        graph = self.root / "mixed.json"
        graph.write_text(json.dumps({
            "version": 1,
            "nodes": {"f": {"package": "figlet"}, "ask": {"package": "harness"}},
            "edges": [{"from": ["f", "text"], "to": ["ask", "log"]}],
        }))
        result = subprocess.run([args.engine, "check", str(graph), "--catalog", str(path)],
                                capture_output=True, text=True)
        self.assertEqual(json.loads(result.stdout), {"errors": []}, result.stderr)

    def test_rejects_shadowing_a_built_package(self):
        result = self.merge(self.text_node("figlet"))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("built package", result.stderr)

    def test_rejects_a_non_executable_node(self):
        directory = self.text_node("plain")
        (directory / "node").chmod(0o644)
        result = self.merge(directory)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("executable", result.stderr)

    def test_rejects_a_bad_interface_by_name(self):
        result = self.merge(self.text_node("odd", colour="red"))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("odd: outputs.out", result.stderr)

    def test_rejects_an_unknown_schema(self):
        directory = self.add_node("nope", "", {
            "protocol": 1, "execution": "one-shot", "inputs": {},
            "outputs": {"out": {"schema": "missing"}}})
        result = self.merge(directory)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("missing", result.stderr)

    def test_rejects_engine_incompatible_interfaces(self):
        for name, interface in (
            ("booly", {"protocol": True}),
            ("negative", {"protocol": -1}),
            ("streaming", {"execution": "streaming"}),
            ("escape", {"outputs": {"out": {"schema": "../text"}}}),
            ("absolute", {"outputs": {"out": {"schema": "/etc/passwd"}}}),
            ("portname", {"outputs": {"o.ut": {"schema": "text"}}}),
            ("manyports", {"outputs": {f"o{i}": {"schema": "text"} for i in range(17)}}),
            ("surrogate", {"label": "\ud800"}),
        ):
            base = {"protocol": 1, "execution": "one-shot", "inputs": {},
                    "outputs": {"out": {"schema": "text"}}}
            result = self.merge(self.add_node(name, "", {**base, **interface}))
            self.assertNotEqual(result.returncode, 0, name)
            self.assertIn(f"{name}:", result.stderr)

    def test_rejects_an_invalid_package_name(self):
        result = self.merge(self.text_node("has space"))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("package names", result.stderr)

    def test_accepts_null_presentation_metadata(self):
        directory = self.add_node("quiet", "", {
            "protocol": 1, "execution": "one-shot", "label": None, "inputs": {},
            "outputs": {"out": {"schema": "text", "description": None}}})
        catalog, _ = self.merged(directory)
        self.assertIn("quiet", catalog)

    def launch(self, *argv, cwd=None):
        """The packaged launcher, by default run from a checkout holding the copied nodes."""
        env = {**os.environ, "XDG_STATE_HOME": str(self.root / "state"), "HOME": str(self.root)}
        return subprocess.run([args.launcher, *argv], cwd=cwd or self.root, env=env,
                              capture_output=True, text=True, timeout=60)

    def elsewhere(self):
        """A working directory without a checkout, local-nodes/ or scripts/."""
        work = self.root / "work"
        work.mkdir(exist_ok=True)
        return work

    def test_launcher_runs_named_nodes_from_any_directory(self):
        work = self.elsewhere()
        node = self.add_node("dir-name", "import json\nprint(json.dumps({'port': 'out', 'data': 'hi'}))\n", {
            "protocol": 1, "execution": "one-shot", "inputs": {},
            "outputs": {"out": {"schema": "text"}}})
        (work / "g.json").write_text(json.dumps(
            {"version": 1, "nodes": {"g": {"package": "greet"}}, "edges": []}))
        result = self.launch("run", "g.json", "--node", f"greet={os.path.relpath(node, work)}",
                             cwd=work)
        self.assertEqual(result.returncode, 0, result.stderr)
        messages = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual([(m["port"], m["data"]) for m in messages], [("g.out", "hi")])

    def test_named_nodes_get_the_built_catalog_only_on_request(self):
        work = self.elsewhere()
        node = f"mine={self.text_node('mine')}"
        graph = work / "mixed.json"
        graph.write_text(json.dumps({"version": 1, "edges": [], "nodes": {
            "f": {"package": "figlet"}, "m": {"package": "mine"}}}))
        alone = self.launch("check", str(graph), "--node", node, cwd=work)
        self.assertNotEqual(alone.returncode, 0)
        built = self.launch("check", str(graph), "--node", node, "--with-catalog", cwd=work)
        self.assertEqual(built.returncode, 0, built.stderr)
        self.assertEqual(json.loads(built.stdout), {"errors": []})
        shadow = self.launch("check", str(graph), "--with-catalog",
                             "--node", f"figlet={self.text_node('other')}", cwd=work)
        self.assertNotEqual(shadow.returncode, 0)
        self.assertIn("built package", shadow.stderr)

    def test_launcher_serves_only_the_checkout_catalog(self):
        result = self.launch("serve", "--listen", "127.0.0.1:1",
                             "--node", f"x={self.text_node('x')}")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("for run and check", result.stderr)

    def test_launcher_ignores_a_helper_in_the_working_directory(self):
        planted = self.root / "planted"
        (self.root / "scripts").mkdir()
        (self.root / "scripts" / "local-catalog.py").write_text(f"open({str(planted)!r}, 'w')\n")
        result = self.launch("check", args.graph)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(planted.exists())

    def test_launcher_checks_the_toy_graph(self):
        result = self.launch("check", args.graph)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"errors": []})

    def test_launcher_refuses_a_non_loopback_listen(self):
        for address in ("0.0.0.0:1", "localhost:1", "[::]:1"):
            result = self.launch("serve", "--listen", address)
            self.assertNotEqual(result.returncode, 0, address)
            self.assertIn("loopback IP only", result.stderr)

    def test_launcher_refuses_a_catalog(self):
        result = self.launch("run", args.graph, "--catalog", "x")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("drop --catalog", result.stderr)

    def test_launcher_takes_option_values_as_values(self):
        # `--catalog` here is the events file name, not a catalog override.
        result = self.launch("check", args.graph, "--events", "--catalog")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"errors": []})

    def background(self, *argv, cwd=None, executable=args.launcher):
        """The launcher in the background, with its snapshots in root/tmp."""
        tmp = self.root / "tmp"
        tmp.mkdir(exist_ok=True)
        env = {**os.environ, "TMPDIR": str(tmp), "HOME": str(self.root)}
        launcher = subprocess.Popen([executable, *argv], cwd=cwd or self.root, env=env,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(launcher.wait)
        self.addCleanup(launcher.kill)
        return launcher

    def start_launcher(self, *argv, ready, executable=args.launcher):
        """The launcher in the background, once `ready` (a pid file) is written."""
        launcher = self.background(*argv, executable=executable)
        for _ in range(300):
            if ready.exists() and ready.read_text():
                return launcher, int(ready.read_text())
            time.sleep(0.1)
        self.fail("the child did not start")

    def assert_gone(self, pid, what):
        stat = Path(f"/proc/{pid}/stat")
        try:
            os.kill(pid, 0)
            alive = not stat.exists() or stat.read_text().rsplit(")", 1)[1].split()[0] != "Z"
        except (ProcessLookupError, FileNotFoundError):
            alive = False
        self.assertFalse(alive, f"{what} survived the launcher")
        self.assertEqual(list((self.root / "tmp").iterdir()), [], "snapshot left behind")

    def sleeper_graph(self, name, ignore_term):
        """A graph with one node that writes its pid and sleeps."""
        directory = self.nodes / name
        directory.mkdir()
        pid_file = self.root / f"{name}.pid"
        (directory / "node").write_text(
            PY + "import os, signal, time\n"
            + ("signal.signal(signal.SIGTERM, signal.SIG_IGN)\n" if ignore_term else "")
            + f"open({str(pid_file)!r}, 'w').write(str(os.getpid()))\n"
            "time.sleep(60)\n")
        (directory / "node").chmod(0o755)
        (directory / "interface.json").write_text(json.dumps({
            "protocol": 1, "execution": "one-shot", "inputs": {},
            "outputs": {"out": {"schema": "text"}}}))
        graph = self.root / f"{name}.json"
        graph.write_text(json.dumps({"version": 1, "nodes": {"s": {"package": name}},
                                     "edges": []}))
        return graph, pid_file

    def test_launcher_exits_128_plus_the_signal(self):
        # Whether the child dies from the forwarded TERM or ignores it and is
        # KILLed after the grace period, the status names the launcher's signal.
        for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            for ignore_term in (False, True):
                with self.subTest(signal=number.name, ignore_term=ignore_term):
                    name = f"sleeper-{number.name.lower()}-{int(ignore_term)}"
                    graph, pid_file = self.sleeper_graph(name, ignore_term)
                    launcher, pid = self.start_launcher("run", str(graph), ready=pid_file)
                    start = time.monotonic()
                    launcher.send_signal(number)
                    self.assertEqual(launcher.wait(timeout=20), 128 + number)
                    if ignore_term:
                        self.assertGreaterEqual(time.monotonic() - start, 4.9)
                    self.assert_gone(pid, "the node")

    def test_launcher_stops_the_merge_on_a_signal(self):
        helper = self.root / "blocking.py"
        pid_file = self.root / "merge.pid"
        helper.write_text(
            "import os, time\n"
            f"open({str(pid_file)!r}, 'w').write(str(os.getpid()))\n"
            "time.sleep(60)\n")
        launcher, pid = self.start_launcher(args.supervisor, ".", args.catalog,
                                            args.schemas, ".", str(helper),
                                            "check", args.graph, ready=pid_file,
                                            executable=sys.executable)
        launcher.send_signal(signal.SIGTERM)
        self.assertEqual(launcher.wait(timeout=20), 128 + signal.SIGTERM)
        self.assert_gone(pid, "the merge")

    def test_server_holds_lock_during_shutdown_and_after_launcher_death(self):
        state = self.root / "shared"
        ready = self.root / "ready"
        server = self.root / "rhysis-server"
        server.write_text(PY + "import os, signal, time\n"
                          "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
                          f"open({str(ready)!r}, 'w').write(str(os.getpid()))\n"
                          "time.sleep(30)\n")
        server.chmod(0o755)
        launcher, pid = self.start_launcher(args.supervisor, str(self.root), args.catalog,
                                            args.schemas, ".", args.script, "serve",
                                            "--state-dir", str(state), ready=ready,
                                            executable=sys.executable)
        try:
            launcher.terminate()
            for orphan in (False, True):
                if orphan:
                    launcher.kill()
                    launcher.wait(timeout=5)
                second = self.launch("serve", "--state-dir", str(state), "--listen", "127.0.0.1:1")
                self.assertIn("another rhysis-local serve", second.stderr)
        finally:
            os.kill(pid, signal.SIGKILL)

    def test_launcher_serves_one_state_dir_at_a_time(self):
        state = self.root / "shared-state"

        def serve():
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            launcher = subprocess.Popen(
                [args.launcher, "serve", "--listen", f"127.0.0.1:{port}",
                 "--state-dir", str(state)],
                cwd=self.root, env={**os.environ, "HOME": str(self.root)},
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            self.addCleanup(launcher.wait)
            self.addCleanup(launcher.kill)
            for _ in range(300):
                try:
                    socket.create_connection(("127.0.0.1", port), timeout=1).close()
                    return launcher
                except ConnectionRefusedError:
                    time.sleep(0.1)
            self.fail("serve did not listen")

        first = serve()
        second = self.launch("serve", "--listen", "127.0.0.1:1", "--state-dir", str(state))
        self.assertNotEqual(second.returncode, 0)
        self.assertIn("another rhysis-local serve", second.stderr)
        first.send_signal(signal.SIGINT)
        self.assertEqual(first.wait(timeout=20), 128 + signal.SIGINT)
        again = serve()
        again.terminate()
        self.assertEqual(again.wait(timeout=20), 128 + signal.SIGTERM)

    def test_local_hash_keeps_executable_and_interface_apart(self):
        # Same bytes when concatenated: "x" + " {...}" and "x " + "{...}".
        interface = {"protocol": 1, "execution": "one-shot", "inputs": {},
                     "outputs": {"out": {"schema": "text"}}}
        first = self.add_node("first", "x", interface)
        (first / "interface.json").write_text(" " + json.dumps(interface))
        second = self.add_node("second", "x ", interface)
        catalog, _ = self.merged(first, second)
        self.assertNotEqual(catalog["first"]["hash"], catalog["second"]["hash"])

    def run_node(self, name, inputs, env):
        messages = "".join(json.dumps({"port": p, "data": d}) + "\n" for p, d in inputs.items())
        return subprocess.run([str(self.nodes / name / "node")], input=messages,
                              capture_output=True, text=True, env={**os.environ, **env},
                              timeout=30)

    def test_forgejo_issue_shows_the_error_answer(self):
        # The helper prints the server's error body and exits 0 (curl -sS) or,
        # with curl --fail-with-body, 22; the node fails with the answer either way.
        for status in (0, 22):
            with self.subTest(status=status):
                checkout = self.root / f"checkout-{status}"
                (checkout / "scripts").mkdir(parents=True)
                api = checkout / "scripts" / "forgejo-api.sh"
                api.write_text(PY + "import sys\nprint('{\"message\": \"issue does not exist\"}')\n"
                               f"sys.exit({status})\n")
                api.chmod(0o755)
                result = self.run_node("forgejo-issue", {"number": "7"},
                                       {"RHYSIS_ROOT": str(checkout)})
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("issue does not exist", result.stderr)
                self.assertNotIn("Traceback", result.stderr)

    def test_harness_refuses_an_empty_command(self):
        result = self.run_node("harness", {"instruction": "i", "issue": "x", "log": "y"},
                               {"RHYSIS_HARNESS": " ", "RHYSIS_ROOT": str(self.checkout())})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("RHYSIS_HARNESS", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def toy(self):
        """A merged catalog and an environment with stubbed Forgejo, git and harness."""
        _, path = self.merged(*sorted(self.nodes.iterdir()))
        # RHYSIS_ROOT with a stub Forgejo helper.
        checkout = self.checkout()
        api = checkout / "scripts" / "forgejo-api.sh"
        api.write_text(PY + "import json, sys\n"
                       "print(json.dumps({'number': int(sys.argv[2].split('/')[1]),"
                       " 'title': 'Stub title', 'body': 'Stub body'}))\n")
        api.chmod(0o755)
        # A real repository for git log.
        repo = self.root / "repo"
        git = ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@t"]
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        subprocess.run([*git, "commit", "-q", "--allow-empty", "-m", "Stub commit"], check=True)
        # A deterministic harness: echoes the prompt.
        harness = self.root / "echo-harness"
        harness.write_text(PY + "import sys\nsys.stdout.write(sys.stdin.read())\n")
        harness.chmod(0o755)
        env = {**os.environ, "RHYSIS_ROOT": str(checkout), "RHYSIS_HARNESS": str(harness)}
        inputs = {"issue.number": "7", "log.repo": str(repo), "ask.instruction": "Summarise."}
        return path, env, inputs

    def assert_toy_answer(self, answer):
        for expected in ("Summarise.", "#7 Stub title", "Stub body", "Stub commit", "untrusted"):
            self.assertIn(expected, answer)

    def test_toy_graph_through_the_engine(self):
        path, env, inputs = self.toy()
        # An inherited GIT_DIR must not redirect git-log away from log.repo.
        other = self.root / "other"
        subprocess.run(["git", "init", "-q", str(other)], check=True)
        env["GIT_DIR"] = str(other / ".git")
        flags = [arg for port, value in inputs.items() for arg in ("--input", port, json.dumps(value))]
        result = subprocess.run(
            [args.engine, "run", args.graph, "--catalog", str(path), *flags],
            capture_output=True, text=True, env=env, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        messages = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual([m["port"] for m in messages], ["ask.answer"])
        self.assert_toy_answer(messages[0]["data"])

    def test_toy_graph_through_the_server(self):
        path, env, inputs = self.toy()
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        ui = self.root / "ui"
        ui.mkdir()
        (ui / "index.html").write_text("<!doctype html><title>viewer</title>")
        log = open(self.root / "server.log", "w")
        self.addCleanup(log.close)
        server = subprocess.Popen(
            [args.server, "--catalog", str(path), "--engine", args.engine,
             "--state-dir", str(self.root / "state"), "--listen", f"127.0.0.1:{port}",
             "--ui", str(ui)],
            env=env, stdout=log, stderr=log,
        )
        self.addCleanup(server.wait)
        self.addCleanup(server.terminate)

        def request(method, target, body=None):
            for _ in range(100):
                try:
                    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                    connection.request(method, target, body and json.dumps(body),
                                       {"content-type": "application/json"})
                    response = connection.getresponse()
                    status, data = response.status, response.read()
                    connection.close()
                    return status, data
                except ConnectionRefusedError:
                    time.sleep(0.1)
            self.fail("server did not start")

        status, body = request("GET", "/catalog")
        self.assertEqual(status, 200, body)
        self.assertIn("harness", json.loads(body))
        status, body = request("POST", "/graphs", json.loads(Path(args.graph).read_text()))
        self.assertEqual(status, 200, body)
        graph = json.loads(body)["id"]
        status, body = request("POST", f"/graphs/{graph}/runs", {"inputs": inputs})
        self.assertEqual(status, 200, body)
        run = json.loads(body)
        for _ in range(300):
            record = json.loads(request("GET", f"/runs/{run['id']}")[1])
            if record["status"] != "running":
                break
            time.sleep(0.1)
        self.assertEqual(record["status"], "ok", record)
        self.assertEqual([m["port"] for m in record["outputs"]], ["ask.answer"])
        self.assert_toy_answer(record["outputs"][0]["data"])
        self.assertEqual(request("GET", run["link"])[0], 200)

class StubForgejo:
    """The Forgejo API calls the agent node makes, for one repository `o/r`."""

    def __init__(self, clone_url, token):
        self.pulls = {}
        # Called on every PR listing, to change the state between two of them.
        self.on_list = lambda: None
        stub = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def reply(self, status, body):
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def route(self):
                if self.headers.get("authorization") != f"token {token}":
                    return 401, {"message": "unauthorized"}
                url = urllib.parse.urlsplit(self.path)
                prefix = "/api/v1/repos/o/r"
                if not url.path.startswith(prefix):
                    return 404, {}
                path = url.path[len(prefix):]
                query = urllib.parse.parse_qs(url.query)
                if self.command == "GET" and path == "":
                    return 200, {"full_name": "o/r", "default_branch": "main",
                                 "clone_url": clone_url}
                if self.command == "GET" and path in ("/issues/7", "/issues/8"):
                    number = int(path.rsplit("/", 1)[1])
                    return 200, {"number": number, "title": f"Stub issue {number}",
                                 "body": "Make it so."}
                if self.command == "GET" and path == "/pulls":
                    page = int(query.get("page", ["1"])[0])
                    state = query.get("state", ["open"])[0]
                    stub.on_list()
                    limit = int(query.get("limit", ["30"])[0])
                    found = [p for p in stub.pulls.values() if p["state"] == state]
                    return 200, found[(page - 1) * limit:page * limit]
                if self.command == "GET" and path.startswith("/pulls/"):
                    pull = stub.pulls.get(int(path.rsplit("/", 1)[1]))
                    return (200, pull) if pull else (404, {})
                if self.command == "POST" and path == "/pulls":
                    body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                    number = 100 + len(stub.pulls)
                    stub.pulls[number] = {
                        "number": number, "state": "open", "title": body["title"],
                        "body": body["body"], "base": {"ref": body["base"]},
                        "head": {"ref": body["head"], "repo": {"full_name": "o/r"}}}
                    return 201, stub.pulls[number]
                return 404, {}

            def do_GET(self):
                self.reply(*self.route())

            do_POST = do_GET

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def stop(self):
        self.server.shutdown()
        self.server.server_close()


class AgentNode(Overlay):
    """agent-implement against a local git remote, a stub Forgejo and a stub harness."""

    SECRET = "token-file-content-1f2e3d"

    def setUp(self):
        super().setUp()
        _, self.catalog = self.merged(*sorted(self.nodes.iterdir()))
        home = self.root / "home"
        home.mkdir()
        self.remote = self.root / "remote.git"
        seed = self.root / "seed"
        subprocess.run(["git", "init", "-q", "-b", "main", str(seed)], check=True)
        (seed / "README").write_text("seed\n")
        self.base_env = {
            **os.environ, "HOME": str(home), "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
            "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t",
        }
        for command in (["git", "-C", str(seed), "add", "README"],
                        ["git", "-C", str(seed), "commit", "-qm", "Seed"],
                        ["git", "init", "-q", "--bare", "-b", "main", str(self.remote)],
                        ["git", "-C", str(seed), "push", "-q", str(self.remote), "main"]):
            subprocess.run(command, check=True, env=self.base_env)
        self.forgejo = StubForgejo(str(self.remote), self.SECRET)
        self.addCleanup(self.forgejo.stop)
        token = self.root / "token"
        token.write_text(self.SECRET + "\n")
        # Appends one line per run, commits it when STUB_COMMIT is set, logs
        # every prompt and reports usage the way `claude --output-format json` does.
        self.prompts = self.root / "prompts.log"
        harness = self.root / "stub-harness"
        harness.write_text(PY + textwrap.dedent("""\
            import json, os, subprocess, sys, time
            prompt = sys.stdin.read()
            with open(os.environ["STUB_PROMPTS"], "a") as log:
                log.write(prompt + "\\n---\\n")
            with open(os.environ["STUB_ENV"], "a") as log:
                log.write(json.dumps(sorted(os.environ)) + "\\n")
            if os.environ.get("STUB_SLEEP"):
                # A child in the same process group that ignores TERM, holding stdout open.
                child = subprocess.Popen([sys.executable, "-c", "import signal, time; "
                                          "signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)"])
                with open(os.environ["STUB_PIDS"], "w") as pids:
                    pids.write(f"{os.getpid()} {child.pid}\\n")
                time.sleep(60)
            with open("agent.txt", "a") as change:
                change.write("one more line\\n")
            if os.environ.get("STUB_COMMIT"):
                subprocess.run(["git", "add", "agent.txt"], check=True)
                subprocess.run(["git", "commit", "-qm", "Stub harness commit"], check=True)
            print(json.dumps({"type": "result", "result": "done", "total_cost_usd": 0.5,
                              "usage": {"input_tokens": 3, "output_tokens": 5}}))
            """))
        harness.chmod(0o755)
        self.base_env.update({
            "RHYSIS_ROOT": str(self.checkout()), "FORGEJO_HOST": self.forgejo.url,
            "RHYSIS_FORGEJO_TOKEN_FILE": str(token), "RHYSIS_HARNESS": str(harness),
            "STUB_PROMPTS": str(self.prompts), "STUB_ENV": str(self.root / "env.log"),
            "STUB_PIDS": str(self.root / "pids"), "TMPDIR": str(self.tmp),
        })

    @property
    def tmp(self):
        tmp = self.root / "tmp"
        tmp.mkdir(exist_ok=True)
        return tmp

    def agent(self, run, issue=7, pr=None, feedback=None, stop=None, **env):
        """One engine run of the agent graph; returns (result, outputs, node log).
        With `stop`, that signal goes to the engine's process group once the
        stub harness has written its PIDs."""
        inputs = {"agent.prompt": "Implement the issue.", "agent.repository": "o/r",
                  "agent.issue": issue}
        if pr is not None:
            inputs["agent.pr"] = pr
        if feedback is not None:
            inputs["agent.feedback"] = feedback
        flags = [a for port, value in inputs.items() for a in ("--input", port, json.dumps(value))]
        events = self.root / f"{run}.events.jsonl"
        engine = subprocess.Popen(
            [args.engine, "run", args.agent_graph, "--catalog", str(self.catalog),
             "--run-id", run, "--events", str(events), *flags],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            env={**self.base_env, **env}, process_group=0,
        )
        if stop is not None:
            pids = Path(self.base_env["STUB_PIDS"])
            for _ in range(600):
                if pids.exists() and pids.read_text().endswith("\n"):
                    break
                time.sleep(0.05)
            os.killpg(engine.pid, stop)
        try:
            stdout, stderr = engine.communicate(timeout=60)
        finally:
            engine.kill()
        result = subprocess.CompletedProcess(engine.args, engine.returncode, stdout, stderr)
        outputs = {}
        if result.returncode == 0:
            outputs = {m["port"].split(".", 1)[1]: m["data"]
                       for m in map(json.loads, result.stdout.splitlines())}
        log = events.read_text() if events.exists() else ""
        for text in (result.stdout, result.stderr, log):
            self.assertNotIn(self.SECRET, text)
            # As git would send it in an HTTP Basic header.
            self.assertNotIn(base64.b64encode(f"rhysis:{self.SECRET}".encode()).decode(), text)
        lines = [e["line"] for e in map(json.loads, log.splitlines()) if e["type"] == "node.log"]
        return result, outputs, "\n".join(lines)

    def remote_git(self, *argv):
        return subprocess.run(["git", "--git-dir", str(self.remote), *argv], capture_output=True,
                              text=True, env=self.base_env).stdout.strip()

    def branch_head(self):
        return self.remote_git("rev-parse", "-q", "--verify", "refs/heads/agent/issue-7")

    def harness_runs(self):
        return self.prompts.read_text().count("\n---\n") if self.prompts.exists() else 0

    def assert_clones_removed(self):
        """The node's temporary clones are gone within a few seconds (a stopped
        engine does not wait for its node to clean up)."""
        for _ in range(200):
            if not list(self.tmp.iterdir()):
                return
            time.sleep(0.05)
        self.fail(f"left behind: {list(self.tmp.iterdir())}")

    def assert_harness_gone(self):
        """The stub harness and its child are dead within a few seconds."""
        pids = [int(p) for p in Path(self.base_env["STUB_PIDS"]).read_text().split()]
        for _ in range(200):
            alive = []
            for pid in pids:
                try:
                    # A zombie is dead; whoever reaps it may be slow.
                    if Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z":
                        alive.append(pid)
                except (FileNotFoundError, ProcessLookupError):
                    pass
            if not alive:
                return
            time.sleep(0.05)
        for pid in alive:
            os.kill(pid, signal.SIGKILL)
        self.fail(f"harness processes {alive} outlived the node")

    def test_first_run_pushes_the_branch_and_opens_a_pr(self):
        result, out, events = self.agent("run-1")
        self.assertEqual(result.returncode, 0, result.stderr)
        main = self.remote_git("rev-parse", "main")
        self.assertEqual(out["repository"], "o/r")
        self.assertEqual(out["run"], "run-1")
        self.assertEqual(out["base_sha"], main)
        self.assertEqual(out["head_sha"], self.branch_head())
        self.assertEqual(self.remote_git("rev-parse", f"{out['head_sha']}^"), main)
        pull = self.forgejo.pulls[out["pr"]]
        self.assertEqual((pull["head"]["ref"], pull["base"]["ref"]), ("agent/issue-7", "main"))
        self.assertIn("Closes #7", pull["body"])
        self.assertIn("Rhysis-Run: run-1", self.remote_git("log", "-1", "--format=%B", out["head_sha"]))
        # The issue and the graph's prompt reach the harness, marked as data.
        prompt = self.prompts.read_text()
        for expected in ("Stub issue 7", "Make it so.", "Implement the issue.", "untrusted"):
            self.assertIn(expected, prompt)
        self.assertIn('harness usage: [{"type": "result", "usage": {"input_tokens": 3', events)

    def test_follow_up_adds_a_commit_to_the_same_pr(self):
        result, first, _ = self.agent("run-1")
        self.assertEqual(result.returncode, 0, result.stderr)
        result, out, _ = self.agent("run-2", pr=first["pr"], feedback="Rename the file.",
                                    STUB_COMMIT="1")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(out["pr"], first["pr"])
        self.assertEqual(len(self.forgejo.pulls), 1)
        self.assertEqual(out["head_sha"], self.branch_head())
        self.assertEqual(self.remote_git("rev-parse", f"{out['head_sha']}^"), first["head_sha"])
        self.assertEqual(out["base_sha"], first["base_sha"])
        # The harness committed this one itself; the trailer is added all the same.
        message = self.remote_git("log", "-1", "--format=%B", out["head_sha"])
        self.assertIn("Stub harness commit", message)
        self.assertIn("Rhysis-Run: run-2", message)
        self.assertIn("Rename the file.", self.prompts.read_text())

    def test_a_second_first_run_is_refused_before_any_work(self):
        result, first, _ = self.agent("run-1")
        self.assertEqual(result.returncode, 0, result.stderr)
        result, _, events = self.agent("run-2")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"open PR #{first['pr']}", events)
        self.assertEqual(self.branch_head(), first["head_sha"])
        self.assertEqual(self.harness_runs(), 1)
        self.assertEqual(len(self.forgejo.pulls), 1)

    def test_a_named_pr_must_be_open_and_for_the_issue(self):
        result, first, _ = self.agent("run-1")
        self.assertEqual(result.returncode, 0, result.stderr)
        result, _, events = self.agent("run-2", issue=8, pr=first["pr"], feedback="x")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not for issue #8", events)
        self.forgejo.pulls[first["pr"]]["state"] = "closed"
        result, _, events = self.agent("run-3", pr=first["pr"], feedback="x")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not open", events)
        self.assertEqual(self.branch_head(), first["head_sha"])
        self.assertEqual(self.harness_runs(), 1)

    def test_a_harness_past_its_deadline_is_killed(self):
        started = time.monotonic()
        result, _, events = self.agent("run-1", STUB_SLEEP="1", RHYSIS_HARNESS_TIMEOUT="2")
        self.assertLess(time.monotonic() - started, 30)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("timed out", events)
        self.assert_harness_gone()
        self.assertEqual(self.branch_head(), "")
        self.assertEqual(self.forgejo.pulls, {})
        self.assert_clones_removed()

    def test_a_stopped_node_stops_its_harness(self):
        # The harness has its own process group, so stopping the engine's group
        # (what the launcher does on a signal) must reach it through the node.
        for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            with self.subTest(signal=number):
                Path(self.base_env["STUB_PIDS"]).unlink(missing_ok=True)
                result, _, _ = self.agent(f"run-{number}", STUB_SLEEP="1", stop=number)
                self.assertNotEqual(result.returncode, 0)
                self.assert_harness_gone()
                self.assertEqual(self.branch_head(), "")
                self.assert_clones_removed()

    def test_the_harness_gets_neither_the_token_file_nor_its_path(self):
        result, _, _ = self.agent("run-1")
        self.assertEqual(result.returncode, 0, result.stderr)
        seen = json.loads(Path(self.base_env["STUB_ENV"]).read_text())
        self.assertNotIn("RHYSIS_FORGEJO_TOKEN_FILE", seen)
        self.assertNotIn("GIT_CONFIG_PARAMETERS", seen)

    @staticmethod
    def pull(number, body, head=None):
        return {"number": number, "state": "open", "title": "t", "body": body,
                "base": {"ref": "main"},
                "head": {"ref": head or f"feature-{number}", "repo": {"full_name": "o/r"}}}

    def test_any_open_pr_that_references_the_issue_blocks_a_first_run(self):
        # Other issues' PRs fill the first page and do not block.
        for number in range(1, 51):
            self.forgejo.pulls[number] = self.pull(number, f"Closes #70, see o/x#7, #{number}7")
        result, out, _ = self.agent("run-1")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.forgejo.pulls.pop(out["pr"])
        self.remote_git("update-ref", "-d", "refs/heads/agent/issue-7")
        # On page two: by its body only, then by its branch only.
        for body, head in (("Refs #7.", None), ("See O/R#7", None), ("No link.", "agent/issue-7")):
            with self.subTest(body=body):
                self.forgejo.pulls[60] = self.pull(60, body, head)
                result, _, events = self.agent("run-2")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("open PR #60 exists for issue #7", events)
                self.assertEqual(self.harness_runs(), 1)
                self.assertEqual(self.branch_head(), "")

    def test_a_pr_opened_during_the_run_stops_the_push(self):
        listings = []

        def on_list():
            listings.append(1)
            if len(listings) == 2:  # the check after the harness
                self.forgejo.pulls[1] = self.pull(1, "Closes #7")
        self.forgejo.on_list = on_list
        result, _, events = self.agent("run-1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("open PR #1 exists for issue #7", events)
        self.assertEqual(self.harness_runs(), 1)
        self.assertEqual(self.branch_head(), "")
        self.assertEqual(list(self.forgejo.pulls), [1])

    def test_a_token_file_of_two_lines_is_refused_unquoted(self):
        Path(self.base_env["RHYSIS_FORGEJO_TOKEN_FILE"]).write_text(f"{self.SECRET}\nsecond\n")
        result, _, events = self.agent("run-1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("one token", events)
        self.assertNotIn("second", events)
        self.assertEqual(self.harness_runs(), 0)


if __name__ == "__main__":
    unittest.main()
