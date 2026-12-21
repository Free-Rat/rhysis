"""The trusted local build and run, with built nodes and a stub `nix` (no nested Nix)."""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--script", required=True)
parser.add_argument("--engine", required=True)
parser.add_argument("--graph", required=True)
parser.add_argument("--catalog", required=True)
parser.add_argument("--node", action="append", required=True, help="NAME=/nix/store/...")
args, unittest_args = parser.parse_known_args()
sys.argv = [sys.argv[0], *unittest_args]

# Builds installables from STUB_BUILDS; for the artifact, writes the --argstr
# files where the real derivation would and checks the references are given.
STUB = f"""#!{sys.executable}
import json, os, sys, tempfile
from pathlib import Path
argv = sys.argv[1:]
with open(os.environ["STUB_LOG"], "a") as log:
    log.write(json.dumps(argv) + "\\n")
if "--expr" not in argv:
    print(json.loads(os.environ["STUB_BUILDS"])[argv[-1]])
    sys.exit(0)
strings = {{argv[i + 1]: argv[i + 2] for i, a in enumerate(argv) if a == "--argstr"}}
out = Path(tempfile.mkdtemp(dir=os.environ["STUB_STORE"]))
for name in ("graph", "catalog"):
    (out / f"{{name}}.json").write_bytes(Path(strings["source"], f"{{name}}.json").read_bytes())
if "--out-link" in argv:
    os.symlink(out, argv[argv.index("--out-link") + 1])
print(out)
"""


class Build(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="rhysis-build-test-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "bin").mkdir()
        (self.root / "store").mkdir()
        nix = self.root / "bin" / "nix"
        nix.write_text(STUB)
        nix.chmod(0o755)
        self.log = self.root / "nix.log"
        self.nodes = dict(node.split("=", 1) for node in args.node)
        self.env = {**os.environ, "PATH": f"{self.root / 'bin'}:{os.environ.get('PATH', '')}",
                    "STUB_LOG": str(self.log), "STUB_STORE": str(self.root / "store"),
                    "STUB_BUILDS": json.dumps({".#figlet-node": self.nodes["figlet"]})}

    def script(self, command, *argv):
        return subprocess.run([sys.executable, args.script, args.engine, command, *argv],
                              capture_output=True, text=True, env=self.env, cwd=self.root,
                              timeout=60)

    def build(self, *extra, nodes=None):
        nodes = nodes or self.nodes
        flags = [arg for name, path in nodes.items() for arg in ("--node", f"{name}={path}")]
        return self.script("build", args.graph, *flags, *extra)

    def calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def built_artifact(self, *extra, nodes=None):
        result = self.build(*extra, nodes=nodes)
        self.assertEqual(result.returncode, 0, result.stderr)
        return Path(result.stdout.strip())

    def test_catalog_follows_the_nix_catalog_convention(self):
        artifact = self.built_artifact()
        catalog = json.loads((artifact / "catalog.json").read_text())
        real = json.loads(Path(args.catalog).read_text())
        self.assertEqual(catalog, {name: real[name] for name in self.nodes})
        for name, package in self.nodes.items():
            entry = catalog[name]
            self.assertTrue(Path(entry["executable"]).is_file())
            self.assertEqual(entry["interface"], f"{package}/share/rhysis/interface.json")
            self.assertEqual(entry["hash"], Path(package).name.split("-", 1)[0])
            self.assertTrue(entry["schemas"])
            self.assertTrue(all(s.startswith("/nix/store/") for s in entry["schemas"]))

    def test_graph_is_pinned_against_the_catalog(self):
        artifact = self.built_artifact()
        pinned = subprocess.run([args.engine, "pin", args.graph, "--catalog",
                                 str(artifact / "catalog.json")],
                                capture_output=True, text=True, check=True)
        self.assertEqual(json.loads((artifact / "graph.json").read_text()),
                         json.loads(pinned.stdout))

    def test_artifact_references_every_node_and_schema(self):
        artifact = self.built_artifact()
        catalog = json.loads((artifact / "catalog.json").read_text())
        expr = next(call for call in self.calls() if "--expr" in call)
        refs = json.loads(expr[expr.index("refs") + 1])
        self.assertIn("--no-link", expr)
        for package in self.nodes.values():
            self.assertIn(package, refs)
        for schema in (s for e in catalog.values() for s in e["schemas"]):
            self.assertIn("/".join(schema.split("/")[:4]), refs)

    def test_store_paths_are_not_rebuilt_but_installables_are(self):
        self.built_artifact()
        self.assertEqual([c for c in self.calls() if "--expr" not in c], [])
        artifact = self.built_artifact(nodes={**self.nodes, "figlet": ".#figlet-node"})
        catalog = json.loads((artifact / "catalog.json").read_text())
        self.assertEqual(catalog["figlet"]["executable"], json.loads(Path(args.catalog).read_text())["figlet"]["executable"])
        self.assertIn(".#figlet-node", self.calls()[-2])

    def test_single_bin_entry_is_the_executable(self):
        artifact = self.built_artifact(nodes={**self.nodes, "say": self.nodes["cowsay"]})
        catalog = json.loads((artifact / "catalog.json").read_text())
        self.assertEqual(catalog["say"]["executable"], catalog["cowsay"]["executable"])

    def test_rejects_bad_nodes(self):
        for node, error in (("figlet", "NAME="), (f"x={args.graph}", "single executable"),
                            ("x=/tmp/pkg", "not in /nix/store"),
                            (f"x={self.nodes['figlet']}/bin", "top-level")):
            with self.subTest(node=node):
                result = self.script("build", args.graph, "--node", node)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(error, result.stderr)

    def test_duplicate_and_conflicting_pin(self):
        duplicate = self.build("--node", f"figlet={self.nodes['figlet']}")
        self.assertNotEqual(duplicate.returncode, 0)
        self.assertIn("given twice", duplicate.stderr)
        graph = json.loads(Path(args.graph).read_text())
        graph["nodes"]["figlet"]["package"] = {"name": "figlet", "hash": "wrong"}
        path = self.root / "stale.json"
        path.write_text(json.dumps(graph))
        flags = [arg for name, pkg in self.nodes.items() for arg in ("--node", f"{name}={pkg}")]
        stale = self.script("build", str(path), *flags)
        self.assertNotEqual(stale.returncode, 0)
        self.assertIn("wrong", stale.stderr)

    def test_out_link_is_passed_to_nix(self):
        link = self.root / "result"
        artifact = self.built_artifact("--out-link", str(link))
        self.assertEqual(link.resolve(), artifact.resolve())

    def test_built_runs_the_artifact(self):
        artifact = self.built_artifact()
        result = self.script("built", str(artifact), "--input", "generator.value", "17")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["port"], "figlet.text")
        # `--catalog` here is the events file name, not a catalog override.
        result = self.script("built", str(artifact), "--events", "--catalog",
                             "--input", "generator.value", "18")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["port"], "cowsay.text")
        self.assertTrue((self.root / "--catalog").exists())

    def test_built_refuses_another_catalog(self):
        artifact = self.built_artifact()
        result = self.script("built", str(artifact), "--catalog", "other.json")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("drop --catalog", result.stderr)

    def test_built_refuses_a_non_artifact(self):
        result = self.script("built", str(self.root))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not a graph artifact", result.stderr)


if __name__ == "__main__":
    unittest.main()
