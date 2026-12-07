"""The local node overlay: catalog merge rules and the toy graph with stubbed tools."""
import argparse
import http.client
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--engine", required=True)
parser.add_argument("--server", required=True)
parser.add_argument("--catalog", required=True)
parser.add_argument("--schemas", required=True)
parser.add_argument("--script", required=True)
parser.add_argument("--nodes", required=True)
parser.add_argument("--graph", required=True)
parser.add_argument("--launcher", required=True)
args, unittest_args = parser.parse_known_args()
sys.argv = [sys.argv[0], *unittest_args]

PY = f"#!{sys.executable}\n"


class Local(unittest.TestCase):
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
             *map(str, node_dirs)],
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

    def launch(self, *argv):
        """The packaged launcher, run from a checkout holding the copied nodes."""
        (self.root / "scripts").mkdir(exist_ok=True)
        shutil.copyfile(args.script, self.root / "scripts" / "local-catalog.py")
        env = {**os.environ, "XDG_STATE_HOME": str(self.root / "state"), "HOME": str(self.root)}
        return subprocess.run([args.launcher, *argv], cwd=self.root, env=env,
                              capture_output=True, text=True, timeout=60)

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

    def test_launcher_stops_its_group_on_a_signal(self):
        # A node that ignores TERM: the launcher must still end it and remove
        # its snapshot.
        stubborn = self.nodes / "stubborn"
        stubborn.mkdir()
        pid_file = self.root / "stubborn.pid"
        (stubborn / "node").write_text(
            PY + "import os, signal, sys, time\n"
            "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
            f"open({str(pid_file)!r}, 'w').write(str(os.getpid()))\n"
            "time.sleep(60)\n")
        (stubborn / "node").chmod(0o755)
        (stubborn / "interface.json").write_text(json.dumps({
            "protocol": 1, "execution": "one-shot", "inputs": {},
            "outputs": {"out": {"schema": "text"}}}))
        graph = self.root / "stubborn.json"
        graph.write_text(json.dumps({"version": 1, "nodes": {"s": {"package": "stubborn"}},
                                     "edges": []}))
        (self.root / "scripts").mkdir(exist_ok=True)
        shutil.copyfile(args.script, self.root / "scripts" / "local-catalog.py")
        tmp = self.root / "tmp"
        tmp.mkdir()
        env = {**os.environ, "TMPDIR": str(tmp), "HOME": str(self.root)}
        launcher = subprocess.Popen([args.launcher, "run", str(graph)], cwd=self.root, env=env,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(launcher.kill)
        for _ in range(300):
            if pid_file.exists() and pid_file.read_text():
                break
            time.sleep(0.1)
        else:
            self.fail("the node did not start")
        pid = int(pid_file.read_text())
        launcher.send_signal(signal.SIGTERM)
        self.assertNotEqual(launcher.wait(timeout=20), 0)
        self.assertEqual(list(tmp.iterdir()), [], "snapshot left behind")
        stat = Path(f"/proc/{pid}/stat")
        alive = stat.exists() and stat.read_text().rsplit(")", 1)[1].split()[0] != "Z"
        self.assertFalse(alive, "the node survived the launcher")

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
        checkout = self.root / "checkout"
        (checkout / "scripts").mkdir(parents=True)
        api = checkout / "scripts" / "forgejo-api.sh"
        api.write_text(PY + "import sys\nprint('{\"message\": \"issue does not exist\"}')\n"
                       "sys.exit(22)\n")
        api.chmod(0o755)
        result = self.run_node("forgejo-issue", {"number": "7"}, {"RHYSIS_ROOT": str(checkout)})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("issue does not exist", result.stderr)

    def test_harness_refuses_an_empty_command(self):
        result = self.run_node("harness", {"instruction": "i", "issue": "x", "log": "y"},
                               {"RHYSIS_HARNESS": " "})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("RHYSIS_HARNESS", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def toy(self):
        """A merged catalog and an environment with stubbed Forgejo, git and harness."""
        _, path = self.merged(*sorted(self.nodes.iterdir()))
        # RHYSIS_ROOT with a stub Forgejo helper.
        checkout = self.root / "checkout"
        (checkout / "scripts").mkdir(parents=True)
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


if __name__ == "__main__":
    unittest.main()
