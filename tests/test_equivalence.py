"""Black-box properties for the packaged Rhysis commands and HTTP server.

Resolution: `rhysis pin` and `rhysis check` on generated chains that repeat
package names, mix bare and pinned references, and meet missing packages,
changed catalog hashes and stale pins on single nodes.

Execution: graphs/parallel.json gives the same outputs through `rhysis run`
(bare and pinned), `rhysis-local run` (directory nodes, and a directory node
mixed with the catalog), `rhysis-local serve`, `rhysis-server` (registered and
direct runs) and `rhysis-built` on a graph artifact. The artifact comes from the
real `rhysis-build` (nix build). With --sandbox, where nested Nix is not
available, its files come from the same script's prepare() instead, so the
catalog entries and pins are the builder's but the final store copy is not run.
A graph that asks for a VM runs through none of the local commands, and both run
routes of `rhysis-server` deny generated ones alike, leaving nothing behind.
"""
import argparse
import copy
import importlib.util
import json
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from hypothesis import given, note, settings, strategies as st

args = catalog = builder = None  # set by main()
# Requests go to 127.0.0.1 only, never through an HTTP proxy from the environment.
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
LISTENING = re.compile(r"listening at (http://127\.0\.0\.1:[0-9]+)\n")
VM_SPEC = {"version": 1, "kind": "worker", "packages": [], "roles": [], "network": "none",
           "entrypoint": {"path": f"/nix/store/{'0' * 32}-x/bin/x", "args": []},
           "vcpu": 1, "memMiB": 512, "diskMiB": 0, "deadlineS": 60, "workspace": False}


def write(path, value):
    path.write_text(json.dumps(value))
    return path


def command(*argv, timeout=60):
    result = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise AssertionError(f"{argv}: {result.stderr}")
    return result.stdout


def pin(graph, mapping):
    return json.loads(command(args.engine, "pin", graph, "--catalog", mapping))


def engine(*argv):
    return subprocess.run([args.engine, *argv], capture_output=True, text=True, timeout=10)


class Resolution(unittest.TestCase):
    def assert_rejected(self, graph_path, mapping, expected):
        """check reports exactly EXPECTED (node, error) pairs; pin writes nothing."""
        result = engine("check", graph_path, "--catalog", mapping)
        self.assertNotEqual(result.returncode, 0)
        errors = json.loads(result.stdout)["errors"]
        self.assertEqual(sorted((e["node"], e["error"]) for e in errors), sorted(expected))
        repin = engine("pin", graph_path, "--catalog", mapping)
        self.assertNotEqual(repin.returncode, 0)
        self.assertEqual(repin.stdout, "")

    @settings(max_examples=64, derandomize=True, deadline=None)
    @given(data=st.data(), operations=st.lists(st.sampled_from(["double", "square"]),
                                               min_size=1, max_size=6))
    def test_resolution(self, data, operations):
        # Repeated package names, independent node IDs and partially pinned chains.
        names = ["generator", *operations]
        ids = [f"n{i}" for i in range(len(names))]
        entries = {name: catalog[name] for name in sorted(set(names))}
        nodes, expected, pinned_ids = {}, {}, set()
        for node, name in zip(ids, names):
            ref = {"name": name, "hash": entries[name]["hash"]}
            expected[node] = {"package": ref}
            if data.draw(st.booleans()):
                pinned_ids.add(node)
            nodes[node] = {"package": ref if node in pinned_ids else name}
        edges = [{"from": [a, "value"], "to": [b, "value"]} for a, b in zip(ids, ids[1:])]
        graph = {"version": 1, "nodes": nodes, "edges": edges}
        with tempfile.TemporaryDirectory() as tmp:
            graph_path, pinned_path = Path(tmp, "graph.json"), Path(tmp, "pinned.json")
            mapping = Path(tmp, "catalog.json")
            pinned = pin(write(graph_path, graph), write(mapping, entries))
            self.assertEqual(pinned, {**graph, "nodes": expected})
            self.assertEqual(pin(write(pinned_path, pinned), mapping), pinned)
            self.assertEqual(pin(graph_path, args.catalog), pinned)
            reversed_edges = {**graph, "edges": graph["edges"][::-1]}
            self.assertEqual(pin(write(Path(tmp, "reversed.json"), reversed_edges), mapping), pinned)

            # Every node naming a missing package fails, bare or pinned.
            changed = data.draw(st.sampled_from(sorted(entries)))
            same = [node for node, name in zip(ids, names) if name == changed]
            write(mapping, {k: v for k, v in entries.items() if k != changed})
            for path in (graph_path, pinned_path):
                self.assert_rejected(path, mapping, [(n, "unknown-package") for n in same])

            # A rebuilt package: pins to the old hash fail, bare names follow it.
            rebuilt = "rebuilt-" + entries[changed]["hash"]
            write(mapping, {**entries, changed: {**entries[changed], "hash": rebuilt}})
            self.assert_rejected(pinned_path, mapping, [(n, "package-hash-mismatch") for n in same])
            stale = [(n, "package-hash-mismatch") for n in same if n in pinned_ids]
            if stale:
                self.assert_rejected(graph_path, mapping, stale)
            else:
                repinned = pin(graph_path, mapping)
                self.assertEqual({n for n, node in repinned["nodes"].items()
                                  if node["package"]["hash"] == rebuilt}, set(same))

            # One stale pin among repeated references fails alone.
            repeated = [node for node, name in zip(ids, names) if names.count(name) > 1]
            node = data.draw(st.sampled_from(repeated or ids))
            single = copy.deepcopy(pinned)
            single["nodes"][node]["package"]["hash"] = "stale"
            write(mapping, entries)
            self.assert_rejected(write(graph_path, single), mapping,
                                 [(node, "package-hash-mismatch")])


def schema_names():
    """Schema store path -> name, from the same directory rhysis-local resolves names in."""
    return {str(path.resolve()): path.name.removesuffix(".schema.json")
            for path in args.schemas.iterdir() if path.name.endswith(".schema.json")}


def filesystem_node(directory, entry, names):
    directory.mkdir()
    shutil.copy(entry["executable"], directory / "node")
    interface = json.loads(Path(entry["interface"]).read_text())
    for side in ("inputs", "outputs"):
        for port in interface[side].values():
            port["schema"] = names[str(Path(port["schema"]).resolve())]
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
        store_paths = {}
        names = schema_names()
        for name in sorted({node["package"] for node in self.graph["nodes"].values()}):
            entry = catalog[name]
            store_paths[name] = builder.store_root(entry["executable"])
            self.packages[name] = {"storePath": store_paths[name]}
            directory = self.root / name
            filesystem_node(directory, entry, names)
            self.bindings.extend(["--node", f"{name}={directory}"])

        self.store_paths = store_paths
        self.artifact = self.build(args.parallel, "artifact")
        self.assertEqual(json.loads((self.artifact / "graph.json").read_text()), self.pinned)
        self.assertEqual(json.loads((self.artifact / "catalog.json").read_text()),
                         {name: catalog[name] for name in store_paths})

        # A local alias prevents the mixed case from silently using the built node.
        mixed = copy.deepcopy(self.graph)
        mixed["nodes"]["square"]["package"] = "local-square"
        self.mixed = write(self.root / "mixed.json", mixed)
        (self.root / "local-nodes").mkdir()
        (self.root / "local-nodes/local-square").symlink_to(self.root / "square")
        self.logs = {}
        self.local_url = self.serve("overlay", args.local, "serve")
        self.overlay = self.request("/graphs", mixed, base=self.local_url)["id"]
        self.base = self.serve("state", args.engine.with_name("rhysis-server"),
                               "--catalog", args.catalog, "--engine", args.engine, "--ui", self.root)
        self.registered = self.request("/graphs", self.graph)["id"]
        self.pinned_id = self.request("/graphs", self.pinned)["id"]
        self.assertNotEqual(self.registered, self.pinned_id)

    def build(self, graph_path, name):
        """The graph artifact of GRAPH_PATH, linked or assembled as ROOT/NAME."""
        if not args.sandbox:
            targets = [arg for package, path in self.store_paths.items()
                       for arg in ("--node", f"{package}={path}")]
            return Path(command(args.build, graph_path, *targets,
                                "--out-link", self.root / name, timeout=300).strip())
        artifact = self.root / name
        artifact.mkdir()
        files, refs = builder.prepare(args.engine, graph_path, self.store_paths)
        expected_refs = set(self.store_paths.values())
        for package in self.store_paths:
            expected_refs.update(builder.store_root(s) for s in catalog[package]["schemas"])
        self.assertEqual(set(refs), expected_refs)
        for filename, text in files.items():
            (artifact / filename).write_text(text)
        return artifact

    def serve(self, state, *argv):
        # A file keeps draining even after readiness, without a pipe or reader thread.
        log = self.root / f"{state}.log"
        with log.open("wb") as stderr:
            server = subprocess.Popen(
                [*argv, "--state-dir", self.root / state, "--listen", "127.0.0.1:0"],
                cwd=self.root, stdin=subprocess.DEVNULL, stderr=stderr)

        def stop():
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()

        self.addCleanup(stop)
        deadline = time.monotonic() + 10
        with log.open(errors="replace") as stream:
            tail = ""
            while time.monotonic() < deadline:
                chunk = stream.read(8192)
                tail = (tail + chunk)[-16384:]
                match = LISTENING.search(tail)
                if match:
                    self.logs[match.group(1)] = log
                    return match.group(1)
                if not chunk:
                    if server.poll() is not None:
                        break
                    time.sleep(0.02)
        self.fail(f"{state} server did not report its address: {tail}")

    def request(self, route, body=None, base=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request((base or self.base) + route, data, {"Content-Type": "application/json"})
        with OPENER.open(req, timeout=10) as response:
            return json.load(response)

    def log_tail(self, base):
        with self.logs[base or self.base].open("rb") as log:
            log.seek(max(0, log.seek(0, 2) - 4096))
            return log.read().decode(errors="replace")

    def run_http(self, route, body, graph_id, base=None):
        run = self.request(route, body, base=base)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            record = self.request("/runs/" + run["id"], base=base)
            if record["status"] != "running":
                if record["status"] != "ok":
                    self.fail(f"{record}\n{self.log_tail(base)}")
                self.assertEqual(record["graph"], graph_id)
                return record["outputs"]
            time.sleep(0.02)
        self.fail(f"run {run['id']} timed out\n{self.log_tail(base)}")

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

    def test_vm_specs_are_checked_pinned_and_built_but_never_run(self):
        seed = ["--input", "generator.value", "2"]
        for asking in (["the graph"], ["generator"], ["the graph", "double", "square"]):
            graph = copy.deepcopy(self.graph)
            for who in asking:
                (graph if who == "the graph" else graph["nodes"][who])["vm"] = VM_SPEC
            name = asking[-1].replace(" ", "-")
            path = write(self.root / f"vm-{name}.json", graph)
            for check in ([args.engine, "check", path, "--catalog", args.catalog, *seed],
                          [args.local, "check", path, *self.bindings, *seed]):
                self.assertEqual(json.loads(command(*check)), {"errors": []})
            pinned = pin(path, args.catalog)
            self.assertEqual(pinned.get("vm"), graph.get("vm"))
            artifact = self.build(path, f"artifact-{name}")
            self.assertEqual(json.loads((artifact / "graph.json").read_text()), pinned)
            events = self.root / f"events-{name}"
            for argv in ([args.engine, "run", path, "--catalog", args.catalog],
                         [args.local, "run", path, *self.bindings],
                         [args.built, artifact]):
                with self.subTest(asking=asking, command=argv[0].name):
                    result = subprocess.run([*argv, *seed, "--events", events],
                                            capture_output=True, text=True, timeout=60)
                    self.assertEqual((result.returncode, result.stdout), (1, ""), result.stderr)
                    self.assertEqual(result.stderr.splitlines(), [
                        f"[rhysis] error: {who} asks for a VM, which this engine cannot start"
                        for who in asking])
                    self.assertFalse(events.exists())

    def test_both_run_routes_deny_a_vm_graph_and_run_it_without_vms(self):
        # The engine is wrapped to log every graph it is told to run, so a run
        # that leaves no record would still show.
        launches, wrapper = self.root / "launches", self.root / "engine"
        wrapper.write_text(f'#!/bin/sh\n[ "$1" != run ] || echo x >> {launches}\nexec {args.engine} "$@"\n')
        wrapper.chmod(0o755)
        # The policy allows every generated graph, so only the route can deny.
        limits = {"vcpu": 4, "memMiB": 4096, "diskMiB": 4096, "deadlineS": 3600, "maxVms": 5}
        policy = write(self.root / "policy.json", {
            "version": 1, "roles": {"build": {"networks": ["forge"]}},
            "triggers": {"api": {"kind": "api", "senders": ["token"], "graphs": ["demo"],
                                 "roles": ["build"], "limits": limits}}})
        base = self.serve("admission", args.engine.with_name("rhysis-server"), "--catalog", args.catalog,
                          "--engine", wrapper, "--ui", self.root, "--policy", policy)
        state = self.root / "admission"
        specs = st.builds(
            lambda identity, demand: {**VM_SPEC, **identity, **demand},
            st.sampled_from([{}, {"roles": ["build"]}, {"roles": ["build"], "network": "forge"}]),
            st.fixed_dictionaries({name: st.integers(1, limit) for name, limit in limits.items()
                                   if name != "maxVms"}))

        def left():
            return {str(path.relative_to(state)) for path in state.rglob("*")}

        def post(route, body):
            try:
                return 200, self.request(route, body, base=base)
            except urllib.error.HTTPError as error:
                with error:
                    return error.code, json.load(error)

        # Hypothesis picks new examples when this code changes, so the places
        # of the specs are not left to it.
        @settings(max_examples=6, derandomize=True, deadline=None)
        @given(data=st.data(), value=st.integers(-3, 3),
               operations=st.lists(st.sampled_from(["double", "square"]), max_size=3))
        def agree(on_graph, on_nodes, data, value, operations):
            note("replay: nix run path:.#verify-execution -- "
                 "Execution.test_both_run_routes_deny_a_vm_graph_and_run_it_without_vms")
            # From an empty state, so that an example does not depend on others.
            for path in [*(state / "graphs").iterdir(), *(state / "runs").iterdir()]:
                shutil.rmtree(path) if path.is_dir() else path.unlink()
            launches.write_text("")
            empty = left()
            names = ["generator", *operations]
            ids = [f"n{i}" for i in range(len(names))]
            plain = {"version": 1,
                     "nodes": {node: {"package": {"name": name, "hash": catalog[name]["hash"]}}
                               for node, name in zip(ids, names)},
                     "edges": [{"from": [a, "value"], "to": [b, "value"]} for a, b in zip(ids, ids[1:])]}
            packages = {name: self.packages[name] for name in names}
            inputs = {"n0.value": value}
            graph = copy.deepcopy(plain)
            if on_graph:
                graph["vm"] = data.draw(specs)
            if on_nodes:
                for node in sorted(data.draw(st.sets(st.sampled_from(ids), min_size=1))):
                    graph["nodes"][node]["vm"] = data.draw(specs)

            direct = {"graph": graph, "inputs": inputs, "packages": packages}
            answers = [post("/runs", direct), post("/runs", direct)]
            self.assertEqual(left(), empty)
            pushed = self.request("/graphs", graph, base=base)
            self.assertTrue(pushed["readiness"]["policy"]["eligible"])
            route = f"/graphs/{pushed['id']}/runs"
            answers += [post(route, {"inputs": inputs}), post(route, {"inputs": inputs})]
            stored = empty | {f"graphs/{pushed['id']}.json"}
            self.assertEqual(left(), stored)
            status, body = answers[0]
            self.assertEqual((status, [e["error"] for e in body["errors"]]), (403, ["policy-denied"]))
            self.assertEqual(answers, [answers[0]] * 4)

            expected = value
            for name in operations:
                expected = expected * 2 if name == "double" else expected ** 2
            plain_id = self.request("/graphs", plain, base=base)["id"]
            for route, body in ((f"/graphs/{plain_id}/runs", {"inputs": inputs}),
                                ("/runs", {**direct, "graph": plain})):
                [output] = self.run_http(route, body, plain_id, base=base)
                self.assertEqual((output["port"], output["data"]["value"]), (f"{ids[-1]}.value", expected))
            # By now a run started by a denied request would show too.
            self.assertEqual(launches.read_text(), "x\n" * 2)
            self.assertEqual(len(list((state / "runs").iterdir())), 2)

        for on_graph, on_nodes in ((True, False), (False, True), (True, True)):
            agree(on_graph, on_nodes)

    def test_every_command_refuses_a_repeated_key(self):
        # The second `square` would replace the first and drop its VM spec.
        square = '"square": {"package": "square"}'
        text = json.dumps(self.graph)
        self.assertIn(square, text)
        path = self.root / "repeated.json"
        path.write_text(text.replace(
            square, f'"square": {{"package": "square", "vm": {json.dumps(VM_SPEC)}}}, {square}'))
        inputs = self.root / "inputs.json"
        inputs.write_text('{"generator.value": 1, "generator.value": 2}')
        events = self.root / "repeated-events.jsonl"
        events.write_text('{"type": "x", "run": "r", "timestamp": 0, "node": "a", "node": "b"}\n')
        raw = "$serde_json::private::RawValue"  # serde_json would read the string as JSON
        artifact = self.root / "repeated-artifact"
        artifact.mkdir()
        shutil.copy(path, artifact / "graph.json")
        shutil.copy(args.catalog, artifact / "catalog.json")
        seed = ["--input", "generator.value", "2"]
        from_catalog = ["--catalog", args.catalog]
        node, value = "$.nodes.square: duplicate key", '$["generator.value"]: duplicate key'
        nodes = [arg for name, store_path in self.store_paths.items()
                 for arg in ("--node", f"{name}={store_path}")]
        for argv, error in (
            *(([args.engine, name, path, *from_catalog], node) for name in ("check", "pin", "bundle")),
            ([args.engine, "run", path, *from_catalog, *seed], node),
            ([args.local, "check", path, *self.bindings], node),
            ([args.local, "run", path, *self.bindings, *seed], node),
            ([args.build, path, *nodes], node),
            ([args.built, artifact, *seed], node),
            ([args.engine, "run", args.parallel, *from_catalog, "--inputs", inputs], value),
            ([args.engine, "run", args.parallel, *from_catalog,
              "--input", "generator.record", '{"value": 1, "value": 2}'], "$.value: duplicate key"),
            ([args.engine, "run", args.parallel, *from_catalog,
              "--input", "generator.value", json.dumps({raw: "2"})], f'$["{raw}"]: reserved key'),
            ([args.engine, "bundle", args.parallel, *from_catalog, "--events", events],
             "$.node: duplicate key"),
        ):
            with self.subTest(command=[argv[0].name, argv[1]]):
                result = subprocess.run(argv, capture_output=True, text=True, timeout=60)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(error, result.stderr)
                self.assertNotIn("[rhysis] start", result.stderr)


def main():
    global args, catalog, builder
    parser = argparse.ArgumentParser()
    for flag in ("engine", "catalog", "local", "build", "built", "parallel", "schemas", "script"):
        parser.add_argument("--" + flag, required=True, type=Path)
    parser.add_argument("--sandbox", action="store_true",
                        help="assemble the artifact with SCRIPT's prepare(), without nested Nix")
    args, rest = parser.parse_known_args()
    catalog = json.loads(args.catalog.read_text())
    spec = importlib.util.spec_from_file_location("rhysis_build", args.script)
    builder = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(builder)
    unittest.main(argv=[sys.argv[0], *rest])


if __name__ == "__main__":
    main()
