"""The local node overlay: catalog merge rules and the toy graph with stubbed tools."""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--engine", required=True)
parser.add_argument("--catalog", required=True)
parser.add_argument("--schemas", required=True)
parser.add_argument("--script", required=True)
parser.add_argument("--nodes", required=True)
parser.add_argument("--graph", required=True)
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

    def test_toy_graph_with_stubbed_forgejo_git_and_harness(self):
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
        result = subprocess.run(
            [args.engine, "run", args.graph, "--catalog", str(path),
             "--input", "issue.number", json.dumps("7"),
             "--input", "log.repo", json.dumps(str(repo)),
             "--input", "ask.instruction", json.dumps("Summarise.")],
            capture_output=True, text=True, env=env, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        messages = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual([m["port"] for m in messages], ["ask.answer"])
        answer = messages[0]["data"]
        for expected in ("Summarise.", "#7 Stub title", "Stub body", "Stub commit", "untrusted"):
            self.assertIn(expected, answer)


if __name__ == "__main__":
    unittest.main()
