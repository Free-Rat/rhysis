"""Black-box properties for the packaged Rhysis commands and HTTP server."""
import argparse
import copy
import json
import selectors
import shutil
import subprocess
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path

from hypothesis import given, settings, strategies as st

parser = argparse.ArgumentParser()
for flag in ("engine", "catalog", "local", "build", "built", "parallel"):
    parser.add_argument("--" + flag, required=True, type=Path)
parser.add_argument("--artifact", type=Path, help="Preassembled fixture inside a Nix sandbox")
args, rest = parser.parse_known_args()
catalog = json.loads(args.catalog.read_text())


def write(path, value):
    path.write_text(json.dumps(value))
    return path


def command(*argv):
    result = subprocess.run(argv, capture_output=True, text=True, timeout=60)
    if result.returncode:
        raise AssertionError(f"{argv}: {result.stderr}")
    return result.stdout


def pin(graph, mapping):
    return json.loads(command(args.engine, "pin", graph, "--catalog", mapping))


class Resolution(unittest.TestCase):
    @settings(max_examples=64, derandomize=True, deadline=None)
    @given(data=st.data(), operations=st.lists(st.sampled_from(["double", "square"]),
                                               min_size=1, max_size=6))
    def test_resolution(self, data, operations):
        # Repeated package names, independent node IDs and partially pinned chains.
        names = ["generator", *operations]
        ids = [f"n{i}" for i in range(len(names))]
        entries = {name: catalog[name] for name in sorted(set(names))}
        nodes, expected = {}, {}
        for node, name in zip(ids, names):
            ref = {"name": name, "hash": entries[name]["hash"]}
            expected[node] = {"package": ref}
            nodes[node] = {"package": ref if data.draw(st.booleans()) else name}
        edges = [{"from": [a, "value"], "to": [b, "value"]} for a, b in zip(ids, ids[1:])]
        graph = {"version": 1, "nodes": nodes, "edges": edges}
        with tempfile.TemporaryDirectory() as tmp:
            graph_path, mapping = Path(tmp, "graph.json"), Path(tmp, "catalog.json")
            pinned = pin(write(graph_path, graph), write(mapping, entries))
            self.assertEqual(pinned, {**graph, "nodes": expected})
            self.assertEqual(pin(write(graph_path, pinned), mapping), pinned)
            self.assertEqual(pin(write(graph_path, graph), args.catalog), pinned)
            graph["edges"].reverse()
            self.assertEqual(pin(write(graph_path, graph), mapping), pinned)

            changed = data.draw(st.sampled_from(sorted(entries)))
            affected = ids[names.index(changed)]
            write(graph_path, pinned)
            wrong_hash = catalog["gather"]["hash"]
            for replacement, kind in [(None, "unknown-package"), (wrong_hash, "package-hash-mismatch")]:
                altered = dict(entries)
                if replacement is None:
                    del altered[changed]
                else:
                    altered[changed] = {**entries[changed], "hash": replacement}
                write(mapping, altered)
                result = subprocess.run([args.engine, "check", graph_path, "--catalog", mapping],
                                        capture_output=True, text=True, timeout=10)
                self.assertNotEqual(result.returncode, 0)
                errors = json.loads(result.stdout)["errors"]
                self.assertIn((affected, kind), [(e["node"], e["error"]) for e in errors])
                repin = subprocess.run([args.engine, "pin", graph_path, "--catalog", mapping],
                                       capture_output=True, text=True, timeout=10)
                self.assertNotEqual(repin.returncode, 0)
                self.assertEqual(repin.stdout, "")


def filesystem_node(directory, entry):
    directory.mkdir()
    shutil.copy(entry["executable"], directory / "node")
    interface = json.loads(Path(entry["interface"]).read_text())
    for side in ("inputs", "outputs"):
        for port in interface[side].values():
            # The packaged schema filename starts with its store hash.
            port["schema"] = Path(port["schema"]).name.split("-", 1)[1].removesuffix(".schema.json")
    write(directory / "interface.json", interface)


class Execution(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.graph = json.loads(args.parallel.read_text())
        self.pinned = pin(args.parallel, args.catalog)
        self.path = write(self.root / "pinned.json", self.pinned)
        self.packages = {}
        self.bindings = []
        targets = []
        for name in sorted({node["package"] for node in self.graph["nodes"].values()}):
            entry = catalog[name]
            root = Path(entry["executable"]).parents[1]
            self.packages[name] = {"storePath": str(root)}
            targets.extend(["--node", f"{name}={root}"])
            directory = self.root / name
            filesystem_node(directory, entry)
            self.bindings.extend(["--node", f"{name}={directory}"])

        self.artifact = args.artifact
        if not self.artifact:
            self.artifact = Path(command(args.build, args.parallel, *targets,
                                         "--out-link", self.root / "artifact").strip())
        self.assertEqual(json.loads((self.artifact / "graph.json").read_text()), self.pinned)

        # A local alias prevents the mixed case from silently using the built node.
        mixed = copy.deepcopy(self.graph)
        mixed["nodes"]["square"]["package"] = "local-square"
        self.mixed = write(self.root / "mixed.json", mixed)
        (self.root / "local-nodes").mkdir()
        (self.root / "local-nodes/local-square").symlink_to(self.root / "square")
        self.local_url = self.serve("overlay", args.local, "serve")
        self.overlay = self.request("/graphs", mixed, base=self.local_url)["id"]
        self.base = self.serve("state", args.engine.with_name("rhysis-server"),
                               "--catalog", args.catalog, "--engine", args.engine, "--ui", self.root)
        self.registered = self.request("/graphs", self.graph)["id"]
        self.pinned_id = self.request("/graphs", self.pinned)["id"]
        self.assertNotEqual(self.registered, self.pinned_id)

    def serve(self, state, *argv):
        server = subprocess.Popen([*argv, "--state-dir", self.root / state, "--listen", "127.0.0.1:0"],
                                  cwd=self.root, stderr=subprocess.PIPE, text=True)
        self.addCleanup(server.stderr.close)
        self.addCleanup(server.wait, timeout=10)
        self.addCleanup(server.terminate)
        with selectors.DefaultSelector() as selector:
            selector.register(server.stderr, selectors.EVENT_READ)
            self.assertTrue(selector.select(timeout=10), f"{state} server failed to start")
            line = server.stderr.readline()
        self.assertRegex(line, r"listening at http://127\.0\.0\.1:[0-9]+")
        return line.split()[-1]

    def request(self, route, body=None, base=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request((base or self.base) + route, data, {"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=10) as response:
            return json.load(response)

    def run_http(self, route, body, graph_id, base=None):
        run = self.request(route, body, base=base)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            record = self.request("/runs/" + run["id"], base=base)
            if record["status"] != "running":
                self.assertEqual(record["status"], "ok", record)
                self.assertEqual(record["graph"], graph_id)
                return record["outputs"]
            time.sleep(0.02)
        self.fail(f"run {run['id']} timed out")

    def test_same_outputs(self):
        for value in (-3, 0, 2, 5):
            inputs = {"generator.value": value}
            seed = ["--input", "generator.value", str(value)]

            def outputs(*argv):
                return [json.loads(line) for line in command(*argv, *seed).splitlines()]

            expected = outputs(args.engine, "run", args.parallel, "--catalog", args.catalog)
            port = "figlet.text" if value % 2 else "cowsay.text"
            self.assertEqual([msg["port"] for msg in expected], [port])
            paths = {
                "pinned": [args.engine, "run", self.path, "--catalog", args.catalog],
                "filesystem": [args.local, "run", args.parallel, *self.bindings],
                "mixed": [args.local, "run", self.mixed, "--with-catalog",
                          "--node", f"local-square={self.root / 'square'}"],
                "artifact": [args.built, self.artifact],
            }
            for name, argv in paths.items():
                with self.subTest(value=value, method=name):
                    self.assertEqual(outputs(*argv), expected)
            with self.subTest(value=value, method="local serve"):
                route = f"/graphs/{self.overlay}/runs"
                self.assertEqual(self.run_http(route, {"inputs": inputs}, self.overlay,
                                               base=self.local_url), expected)
            for graph, graph_id in [(self.graph, self.registered), (self.pinned, self.pinned_id)]:
                with self.subTest(value=value, graph=graph_id, method="registered"):
                    route = f"/graphs/{graph_id}/runs"
                    self.assertEqual(self.run_http(route, {"inputs": inputs}, graph_id), expected)
                with self.subTest(value=value, graph=graph_id, method="direct"):
                    body = {"graph": graph, "inputs": inputs, "packages": self.packages}
                    self.assertEqual(self.run_http("/runs", body, self.pinned_id), expected)


if __name__ == "__main__":
    unittest.main(argv=[__file__, *rest])
