"""Exercise the packaged engine and real nodes, including protocol failures."""
import argparse
import copy
import json
import os
import threading
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

parser = argparse.ArgumentParser()
parser.add_argument("--engine", required=True)
parser.add_argument("--catalog", required=True)
parser.add_argument("--parity", required=True)
parser.add_argument("--parallel", required=True)
args, unittest_args = parser.parse_known_args()
sys.argv = [sys.argv[0], *unittest_args]


class Demo(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="rhysis-test-")
        self.root = Path(self.directory.name)
        self.addCleanup(self.directory.cleanup)
        self.parity = json.loads(Path(args.parity).read_text())
        self.parallel = json.loads(Path(args.parallel).read_text())
        self.catalog = json.loads(Path(args.catalog).read_text())

    def script(self, name, body):
        path = self.root / name
        path.write_text(f"#!{sys.executable}\n" + body)
        path.chmod(0o755)
        return str(path)

    def run_graph(self, graph, number=17, input_port="generator.value", catalog=None):
        return self.engine(graph, catalog, "--input", input_port, json.dumps(number))

    def engine(self, graph, catalog=None, *extra):
        path = self.root / "catalog.json"
        path.write_text(json.dumps(catalog or self.catalog))
        return subprocess.run(
            [args.engine, "run", self.write_graph(graph), "--catalog", str(path), *extra],
            capture_output=True, text=True, timeout=15,
        )

    def package(self, catalog, graph, node):
        """The catalog entry a graph's node resolves to, for tests to replace."""
        return catalog[graph["nodes"][node]["package"]]

    def output(self, graph, number, catalog=None):
        result = self.run_graph(graph, number, catalog=catalog)
        self.assertEqual(result.returncode, 0, result.stderr)
        messages = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual(len(messages), 1)
        return messages[0], result.stderr

    def test_odd_uses_figlet_only(self):
        message, logs = self.output(self.parity, 17)
        self.assertEqual(message["port"], "figlet.text")
        self.assertIn("[rhysis] start figlet", logs)
        self.assertNotIn("[rhysis] start cowsay", logs)
        self.assertTrue(message["data"].strip())

    def test_even_and_zero_use_cowsay(self):
        for number in (18, 0):
            with self.subTest(number=number):
                message, logs = self.output(self.parity, number)
                self.assertEqual(message["port"], "cowsay.text")
                self.assertIn(str(number), message["data"])
                self.assertNotIn("[rhysis] start figlet", logs)

    def test_parallel_join(self):
        # 2 squared + 2 doubled = 8, rendered by cowsay.
        message, logs = self.output(self.parallel, 2)
        self.assertEqual(message["port"], "cowsay.text")
        self.assertIn("< 8 >", message["data"])
        for name in ("square", "double", "gather"):
            self.assertIn(f"[rhysis] start {name}", logs)

    def test_parallel_workers_overlap_and_receive_no_ids(self):
        catalog = copy.deepcopy(self.catalog)
        for name, other, operation in (("square", "double", "value ** 2"), ("double", "square", "value * 2")):
            self.package(catalog, self.parallel, name)["executable"] = self.script(name, f'''
import json, sys, time
from pathlib import Path
records = [json.loads(line) for line in sys.stdin]
assert len(records) == 1 and set(records[0]) == {{"port", "data"}}
record = records[0]["data"]
value = record["value"]
Path({str(self.root / (name + '.started'))!r}).touch()
deadline = time.monotonic() + 5
while not Path({str(self.root / (other + '.started'))!r}).exists():
    if time.monotonic() > deadline:
        raise RuntimeError("other worker did not start concurrently")
    time.sleep(0.01)
record["value"] = {operation}
record["history"].append({{"operation": {name!r}, "inputs": [value]}})
print(json.dumps({{"port": "value", "data": record}}))
''')
        message, _ = self.output(self.parallel, 2, catalog)
        self.assertIn("< 8 >", message["data"])

    def test_cycle_rejected_before_execution(self):
        graph = copy.deepcopy(self.parity)
        graph["edges"].append({"from": ["condition", "odd"], "to": ["generator", "record"]})
        result = self.engine(graph)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("cycle", result.stderr)
        self.assertNotIn("[rhysis] start", result.stderr)

    def write_graph(self, graph):
        path = self.root / "graph.json"
        path.write_text(json.dumps(graph))
        return str(path)

    def test_schema_mismatch_rejected_before_execution(self):
        catalog = copy.deepcopy(self.catalog)
        condition = self.package(catalog, self.parity, "condition")
        interface = json.loads(Path(condition["interface"]).read_text())
        renderer = json.loads(Path(self.package(catalog, self.parity, "figlet")["interface"]).read_text())
        interface["inputs"]["value"]["schema"] = renderer["outputs"]["text"]["schema"]
        path = self.root / "interface.json"
        path.write_text(json.dumps(interface))
        condition["interface"] = str(path)
        result = self.run_graph(self.parity, catalog=catalog)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("schema mismatch", result.stderr)
        self.assertNotIn("[rhysis] start", result.stderr)

    def test_invalid_node_outputs(self):
        valid = json.dumps({"port": "value", "data": self.record(1)})
        cases = [
            ('print("not JSON")', "invalid output JSON Line"),
            ('print(\'{"port":"unknown","data":1}\')', "undeclared output"),
            ('print(\'{"port":"value","data":"wrong"}\')', "schema validation failed"),
            (f'print({valid!r}); print({valid!r})', "duplicate output"),
            ('sys.stdout.write("x" * (1024 * 1024 + 1)); sys.stdout.flush()', "exceeds 1 MiB"),
            ('sys.exit(7)', "node exited unsuccessfully"),
        ]
        for body, error in cases:
            with self.subTest(error=error):
                catalog = copy.deepcopy(self.catalog)
                self.package(catalog, self.parity, "generator")["executable"] = self.script("invalid", "import sys\nsys.stdin.read()\n" + body + "\n")
                result = self.run_graph(self.parity, catalog=catalog)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(error, result.stderr)

    def record(self, value=17):
        return {
            "value": value,
            "metadata": {"label": "custom", "tags": ["test", "structured"]},
            "history": [{"operation": "seed", "inputs": [value]}],
        }

    def test_shared_schema_paths_in_generated_interfaces(self):
        interfaces = {
            name: json.loads(Path(self.package(self.catalog, self.parallel, name)["interface"]).read_text())
            for name in self.parallel["nodes"]
        }
        shared = interfaces["generator"]["outputs"]["value"]["schema"]
        self.assertTrue(shared.startswith("/nix/store/"))
        for name in ("condition", "square", "double", "figlet", "cowsay"):
            self.assertEqual(interfaces[name]["inputs"]["value"]["schema"], shared)
        for name in ("square", "double"):
            self.assertEqual(interfaces[name]["outputs"]["value"]["schema"], shared)
        for name in ("square", "double"):
            self.assertEqual(interfaces["gather"]["inputs"][name]["schema"], shared)
        schema = json.loads(Path(shared).read_text())
        self.assertEqual(schema["properties"]["metadata"]["$ref"], "#/$defs/metadata")

    def test_interfaces_carry_presentation_metadata(self):
        for name, node in self.parallel["nodes"].items():
            with self.subTest(node=name):
                interface = json.loads(Path(self.catalog[node["package"]]["interface"]).read_text())
                for key in ("label", "description", "category"):
                    self.assertTrue(interface[key])
                for port in (*interface["inputs"].values(), *interface["outputs"].values()):
                    self.assertTrue(port["description"])

    def test_unknown_interface_fields_rejected(self):
        for location in ("interface", "port"):
            with self.subTest(location=location):
                graph = copy.deepcopy(self.parity)
                catalog = copy.deepcopy(self.catalog)
                package = self.package(catalog, graph, "condition")
                interface = json.loads(Path(package["interface"]).read_text())
                target = interface if location == "interface" else interface["inputs"]["value"]
                target["colour"] = "red"
                path = self.root / "interface.json"
                path.write_text(json.dumps(interface))
                package["interface"] = str(path)
                result = self.run_graph(graph, catalog=catalog)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("colour", result.stderr)
                self.assertNotIn("[rhysis] start", result.stderr)

    def test_structured_record_survives_branch_and_join(self):
        record = self.record(3)
        # Without the renderers, gather.value is unconnected and so the graph's output.
        graph = copy.deepcopy(self.parallel)
        kept = {"generator", "square", "double", "gather"}
        graph["nodes"] = {name: node for name, node in graph["nodes"].items() if name in kept}
        graph["edges"] = [e for e in graph["edges"] if e["to"][0] in kept]
        result = self.run_graph(graph, record, "generator.record")
        self.assertEqual(result.returncode, 0, result.stderr)
        output = json.loads(result.stdout)["data"]
        self.assertEqual(output["value"], 15)
        self.assertEqual(output["metadata"], record["metadata"])
        self.assertEqual([step["operation"] for step in output["history"]], ["seed", "square", "seed", "double", "gather"])
        self.assertEqual(output["history"][-1]["inputs"], [9, 6])

    def test_nested_input_validation_before_execution(self):
        cases = []
        record = self.record()
        del record["metadata"]["label"]
        cases.append((record, "/metadata"))
        record = self.record()
        record["metadata"]["tags"][0] = 42
        cases.append((record, "/metadata/tags/0"))
        record = self.record()
        record["history"][0]["operation"] = "not-an-operation"
        cases.append((record, "/history/0/operation"))
        record = self.record()
        record["history"][0]["inputs"][0] = "17"
        cases.append((record, "/history/0/inputs/0"))
        record = self.record()
        record["metadata"]["tags"] = ["duplicate", "duplicate"]
        cases.append((record, "/metadata/tags"))
        record = self.record()
        record["metadata"]["label"] = ""
        cases.append((record, "/metadata/label"))
        record = self.record()
        record["extra"] = True
        cases.append((record, "Additional properties"))
        for value in (True, "17", 1000001):
            record = self.record()
            record["value"] = value
            cases.append((record, "/value"))
        for record, location in cases:
            with self.subTest(record=record):
                result = self.run_graph(self.parity, record, "generator.record")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("input generator.record: schema validation failed", result.stderr)
                self.assertIn(location, result.stderr)
                self.assertNotIn("[rhysis] start", result.stderr)

    def test_nested_output_validation_before_routing(self):
        record = self.record()
        record["metadata"]["tags"] = [False]
        catalog = copy.deepcopy(self.catalog)
        message = json.dumps({"port": "value", "data": record})
        self.package(catalog, self.parity, "generator")["executable"] = self.script("invalid-record", f"import sys\nsys.stdin.read()\nprint({message!r})\n")
        events = self.root / "events.jsonl"
        result = self.engine(self.parity, catalog, "--input", "generator.value", "17", "--events", str(events))
        self.assertNotEqual(result.returncode, 0)
        log = [json.loads(line) for line in events.read_text().splitlines()]
        self.assertFalse(any(e["type"] == "edge.transferred" for e in log))
        failure = next(e["payload_error"] for e in log if e["type"] == "node.finished")
        self.assertEqual(log[-1]["payload_errors"], [failure])
        self.assertEqual((failure["node"], failure["direction"], failure["port"]), ("generator", "output", "value"))
        self.assertEqual(failure["pointer"], "/metadata/tags/0")
        self.assertTrue(failure["keyword"].endswith("/type"))
        self.assertIn(failure["reason"], result.stderr)
        self.assertNotIn("data", failure)
        self.assertIn("generator: output value: schema validation failed at /metadata/tags/0", result.stderr)
        self.assertNotIn("[rhysis] start condition", result.stderr)

    def test_invalid_schema_rejected_before_execution(self):
        catalog = copy.deepcopy(self.catalog)
        generator = self.package(catalog, self.parity, "generator")
        interface = json.loads(Path(generator["interface"]).read_text())
        schema_path = self.root / "schema.json"
        interface["inputs"]["value"]["schema"] = str(schema_path)
        interface_path = self.root / "interface.json"
        interface_path.write_text(json.dumps(interface))
        generator["interface"] = str(interface_path)
        for schema, error in (
            ({"$schema": "https://json-schema.org/draft/2020-12/schema", "type": "made-up"}, "invalid schema"),
            ({"$schema": "https://json-schema.org/draft/2020-12/schema", "type": "string", "minLength": "bad"}, "invalid schema"),
            ({"$schema": "https://json-schema.org/draft/2020-12/schema", "$ref": "https://example.invalid/schema"}, "cannot compile schema"),
            ({"type": "integer"}, "explicit JSON Schema Draft"),
        ):
            with self.subTest(schema=schema):
                schema_path.write_text(json.dumps(schema))
                result = self.run_graph(self.parity, catalog=catalog)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(error, result.stderr)
                self.assertNotIn("[rhysis] start", result.stderr)

    def test_identical_copy_is_not_the_shared_schema(self):
        catalog = copy.deepcopy(self.catalog)
        condition = self.package(catalog, self.parity, "condition")
        interface = json.loads(Path(condition["interface"]).read_text())
        schema = Path(interface["inputs"]["value"]["schema"])
        copied = self.root / "copy.schema.json"
        copied.write_bytes(schema.read_bytes())
        interface["inputs"]["value"]["schema"] = str(copied)
        path = self.root / "interface.json"
        path.write_text(json.dumps(interface))
        condition["interface"] = str(path)
        result = self.run_graph(self.parity, catalog=catalog)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("schema mismatch", result.stderr)
        self.assertNotIn("[rhysis] start", result.stderr)

    def test_incomplete_join_is_an_error(self):
        catalog = copy.deepcopy(self.catalog)
        self.package(catalog, self.parallel, "square")["executable"] = self.script("silent", "import sys\nsys.stdin.read()\n")
        result = self.run_graph(self.parallel, catalog=catalog)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("incomplete join", result.stderr)

    def test_unknown_port_and_multiple_writers_rejected(self):
        for error in ("unknown", "multiple"):
            graph = copy.deepcopy(self.parity)
            if error == "unknown":
                graph["edges"][0]["from"][1] = "missing"
            else:
                graph["edges"].append(copy.deepcopy(graph["edges"][0]))
            result = self.run_graph(graph)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(error, result.stderr)
            self.assertNotIn("[rhysis] start", result.stderr)

    def test_unknown_package_rejected_before_execution(self):
        graph = copy.deepcopy(self.parity)
        graph["nodes"]["figlet"]["package"] = "toilet"
        result = self.run_graph(graph)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('figlet: unknown package "toilet"', result.stderr)
        self.assertNotIn("[rhysis] start", result.stderr)

    def test_document_rejects_resolved_node_fields(self):
        graph = copy.deepcopy(self.parity)
        graph["nodes"]["generator"] = self.package(self.catalog, self.parity, "generator")
        result = self.run_graph(graph)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("unknown field", result.stderr)

    def check_graph(self, graph, catalog=None, *extra):
        path = self.root / "catalog.json"
        path.write_text(json.dumps(catalog or self.catalog))
        result = subprocess.run([args.engine, "check", self.write_graph(graph), "--catalog", str(path), *extra], capture_output=True, text=True, timeout=15)
        return result, json.loads(result.stdout)["errors"]

    def test_repeated_keys_are_refused_before_execution(self):
        # Written as text, because a dict cannot hold the repeats.
        def file(name, text):
            path = self.root / name
            path.write_text(text)
            return str(path)
        catalog = copy.deepcopy(self.catalog)
        generator = self.package(catalog, self.parallel, "generator")
        interface = Path(generator["interface"]).read_text()
        port = json.loads(interface)["inputs"]["value"]
        generator["interface"] = file("interface.json", json.dumps(json.loads(interface)).replace(
            '"inputs": {', f'"inputs": {{"value": {json.dumps(port)}, ', 1))
        schemas = copy.deepcopy(self.catalog)
        other = json.loads(interface)
        schema = Path(port["schema"]).read_text()
        other["inputs"]["value"]["schema"] = file("schema.json", '{"title": "x", "title": "y", ' + schema.lstrip()[1:])
        self.package(schemas, self.parallel, "generator")["interface"] = file("other.json", json.dumps(other))
        good = args.parallel, args.catalog
        node = file("node.json", json.dumps(self.parallel).replace(
            '"nodes": {', '"nodes": {"square": {"package": "double"}, '))
        value = ("--input", "generator.value", "2")
        cases = [
            ("node", (node, args.catalog), value, "node.json: $.nodes.square: duplicate key"),
            ("catalog", (args.parallel, file("catalog.json", f'{{"square": {json.dumps(self.catalog["double"])}, ' + json.dumps(self.catalog)[1:])), value,
             "catalog.json: $.square: duplicate key"),
            ("interface", (args.parallel, file("interfaces.json", json.dumps(catalog))), value,
             "interface.json: $.inputs.value: duplicate key"),
            ("schema", (args.parallel, file("schemas.json", json.dumps(schemas))), value,
             "schema.json: $.title: duplicate key"),
            ("--inputs", good, ("--inputs", file("inputs.json", '{"generator.value": 1, "generator.value": 2}')),
             'inputs.json: $["generator.value"]: duplicate key'),
            ("--input", good, ("--input", "generator.record", '{"value": 1, "value": 2}'),
             "generator.record: $.value: duplicate key"),
        ]
        for name, (document, mapping), inputs, message in cases:
            for command in ("check", "run"):
                with self.subTest(name, command=command):
                    result = subprocess.run([args.engine, command, document, "--catalog", mapping, *inputs],
                                            capture_output=True, text=True, timeout=15)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(message, result.stderr)
                    self.assertNotIn("[rhysis] start", result.stderr)
        for command in ("pin", "bundle"):
            result = subprocess.run([args.engine, command, node, "--catalog", args.catalog],
                                    capture_output=True, text=True, timeout=15)
            self.assertEqual((result.returncode, result.stdout), (1, ""))

    def test_check_error_kinds_and_context(self):
        cases = []
        for kind in ("versions", "unknown-package", "unknown-node", "unknown-port", "cycles", "multiple-writers", "limits", "invalid-name"):
            graph = copy.deepcopy(self.parity)
            if kind == "versions": graph["version"] = 2
            elif kind == "unknown-package": graph["nodes"]["generator"]["package"] = "missing"
            elif kind == "unknown-node": graph["edges"][0]["from"][0] = "missing"
            elif kind == "unknown-port": graph["edges"][0]["to"][1] = "missing"
            elif kind == "cycles": graph["edges"].append({"from":["condition","odd"],"to":["generator","record"]})
            elif kind == "multiple-writers": graph["edges"].append(graph["edges"][0])
            elif kind == "limits": graph["nodes"] = {}
            elif kind == "invalid-name": graph["nodes"]["bad.name"] = graph["nodes"].pop("generator")
            cases.append((kind,graph))
        for kind, graph in cases:
            with self.subTest(kind=kind):
                result, errors = self.check_graph(graph)
                self.assertNotEqual(result.returncode,0)
                error = next(e for e in errors if e["error"] == kind)
                self.assertTrue(error["message"])
                if kind in ("unknown-node", "unknown-port", "multiple-writers"):
                    self.assertEqual(error["edge"], ".".join(graph["edges"][0]["to"]))
                self.assertNotIn("[rhysis] start",result.stderr)

    def test_check_schema_interface_and_input_errors(self):
        catalog = copy.deepcopy(self.catalog)
        package = catalog["condition"]
        interface = json.loads(Path(package["interface"]).read_text())
        interface["inputs"]["value"]["schema"] = json.loads(Path(catalog["figlet"]["interface"]).read_text())["outputs"]["text"]["schema"]
        path = self.root / "interface.json"
        path.write_text(json.dumps(interface)); package["interface"] = str(path)
        result, errors = self.check_graph(self.parity,catalog)
        self.assertEqual(errors[0]["error"],"schema-mismatch")
        self.assertIn("edge",errors[0])
        for field,value,kind in (("protocol",2,"versions"),("execution","stream","versions"),("colour","red","invalid-document")):
            changed = copy.deepcopy(interface); changed[field]=value; path.write_text(json.dumps(changed))
            _, errors = self.check_graph(self.parity,catalog)
            self.assertEqual(errors[0]["error"],kind)
            self.assertEqual(errors[0]["node"],"condition")
        graph = {"version":1,"nodes":{"square":{"package":"square"}},"edges":[]}
        result, errors = self.check_graph(graph,None,"--require-inputs")
        self.assertNotEqual(result.returncode,0)
        self.assertEqual(errors[0]["error"],"unwired-required-input")
        result, errors = self.check_graph(graph)  # Required unconnected ports are graph parameters.
        self.assertEqual(result.returncode,0)
        result, errors = self.check_graph(self.parity,None,"--input","generator.value",'"wrong"')
        self.assertEqual(errors[0]["error"],"invalid-input")
        payload = errors[0]["payload"]
        self.assertEqual(payload["pointer"], "")
        self.assertEqual(payload["direction"], "input")
        self.assertEqual(payload["node"], "generator")
        self.assertEqual(payload["port"], "value")
        self.assertIn(payload["schema"], errors[0]["message"])

    def test_check_paths_schemas_and_port_limits(self):
        for kind in ("invalid-path","invalid-schema","limits"):
            with self.subTest(kind=kind):
                catalog = copy.deepcopy(self.catalog)
                interface = json.loads(Path(catalog["generator"]["interface"]).read_text())
                if kind == "invalid-path": catalog["generator"]["executable"] = "relative"
                elif kind == "invalid-schema":
                    schema = self.root / "bad-schema.json"; schema.write_text('{"type":"integer"}')
                    interface["inputs"]["value"]["schema"] = str(schema)
                else: interface["inputs"] = {f"p{i}":interface["inputs"]["value"] for i in range(17)}
                path = self.root / "interface.json"; path.write_text(json.dumps(interface)); catalog["generator"]["interface"] = str(path)
                _,errors = self.check_graph(self.parity,catalog)
                self.assertEqual(errors[0]["error"],kind)
                self.assertEqual(errors[0]["node"],"generator")

    def events(self, graph=None, catalog=None):
        event_path = self.root / "events.jsonl"
        result = self.engine(graph or self.parallel,catalog,"--input","generator.value","2","--events",str(event_path))
        return result,[json.loads(line) for line in event_path.read_text().splitlines()]

    def test_event_order_payloads_and_skips(self):
        result, events = self.events()
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(events[0]["type"],"run.started")
        self.assertEqual(events[-1]["type"],"run.finished")
        self.assertEqual(events[-1]["outputs"],[json.loads(result.stdout)])
        self.assertEqual(events[0]["inputs"],{"generator.value":2})
        self.assertEqual(len({e["run"] for e in events}),1)
        self.assertEqual(len(events[0]["graph"]),64)
        self.assertTrue(all(isinstance(e["timestamp"],int) for e in events))
        def index(kind,node): return next(i for i,e in enumerate(events) if e["type"] == kind and e.get("node") == node)
        for node in ("square","double"):
            self.assertLess(index("node.started",node),index("node.finished",node))
            self.assertLess(index("node.finished",node),index("node.started","gather"))
        self.assertEqual(events[index("node.skipped","figlet")]["reason"],"unselected branch")
        transfers = [e for e in events if e["type"] == "edge.transferred"]
        self.assertTrue(transfers)
        for e in transfers:
            self.assertEqual(e["edge"],e["to"])
            self.assertIn("value",e["data"])
        self.assertEqual(next(e for e in transfers if e["edge"]=="gather.square")["data"]["value"],4)

    def test_event_failures_and_stderr(self):
        for body,expected in (("print('diagnostic',file=sys.stderr); sys.exit(7)",7),("print('not JSON')",None)):
            catalog = copy.deepcopy(self.catalog)
            catalog["generator"]["executable"] = self.script("fail","import sys\nsys.stdin.read()\n"+body+"\n")
            result, events = self.events(catalog=catalog)
            self.assertNotEqual(result.returncode,0)
            finished = next(e for e in events if e["type"] == "node.finished")
            self.assertEqual(finished["status"],"failed")
            self.assertTrue(finished["error"])
            if expected is not None:
                self.assertEqual(finished["exit_code"],expected)
                self.assertEqual(next(e for e in events if e["type"]=="node.log")["line"],"diagnostic")
            self.assertEqual(events[-1]["status"],"failed")
            self.assertFalse(any(e["type"] == "edge.transferred" for e in events))
        result = self.run_graph(self.parity,catalog=catalog)
        self.assertNotEqual(result.returncode,0)

    def test_unread_input_fails_only_a_failing_node(self):
        # More than a pipe holds, so writing the input always fails.
        record = self.record()
        record["metadata"]["tags"] = ["x" * 200_000]
        inputs = self.root / "inputs.json"
        inputs.write_text(json.dumps({"generator.record": record}))
        output = json.dumps({"port": "value", "data": self.record(17)})
        for body, code, expected in (
            ("", 0, "start figlet"),
            ("sys.exit(7)", 1, "generator: node exited unsuccessfully"),
            ("os.kill(os.getpid(), 9)", 1, "generator: node exited unsuccessfully"),
            ("print('not JSON')", 1, "generator: invalid output JSON Line"),
        ):
            with self.subTest(body=body):
                catalog = copy.deepcopy(self.catalog)
                self.package(catalog, self.parity, "generator")["executable"] = self.script(
                    "unread", f"import os, sys\nprint({output!r}, flush=True)\n{body}\n")
                result = self.engine(self.parity, catalog, "--inputs", str(inputs))
                self.assertEqual(result.returncode, code, result.stderr)
                self.assertIn(expected, result.stderr)

    def test_stderr_is_prefixed_and_capped(self):
        for body,success in (("print('diagnostic',file=sys.stderr); print('diagnostic2',file=sys.stderr)",True),("sys.stderr.write('x' * (1024*1024+1))",False)):
            catalog=copy.deepcopy(self.catalog)
            # Silent optional-input source is legal and skips the downstream branch.
            catalog["generator"]["executable"]=self.script("logs","import sys\nsys.stdin.read()\n"+body+"\n")
            result=self.run_graph(self.parity,catalog=catalog)
            self.assertEqual(result.returncode == 0,success,result.stderr[:200])
            if success: self.assertIn("[generator] diagnostic",result.stderr)
            else: self.assertIn("stderr exceeds 1 MiB",result.stderr)

    def test_live_fifo_events(self):
        fifo=self.root/"events.fifo"; os.mkfifo(fifo)
        events=[]
        def read_events():
            with fifo.open() as f:
                for line in f: events.append(json.loads(line))
        reader=threading.Thread(target=read_events,daemon=True); reader.start()
        result=self.engine(self.parallel,None,"--events",str(fifo),"--input","generator.value","2")
        reader.join(5)
        self.assertFalse(reader.is_alive())
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(events[0]["type"],"run.started")
        self.assertEqual(events[-1]["type"],"run.finished")

    def run_started(self, command, log, **parent):
        """Run an engine command with only the given parent variables; its first event."""
        env = {k: v for k, v in os.environ.items() if not k.startswith("RHYSIS_PARENT_")}
        result = subprocess.run(command, capture_output=True, text=True, timeout=30, env=env | parent)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(Path(log).read_text().splitlines()[0])

    def test_nested_runs_record_their_direct_parent(self):
        # outer -> middle -> leaf: the first two each hold a node that runs the next graph.
        command, logs = None, {}
        for level in ("leaf", "middle", "outer"):
            catalog = copy.deepcopy(self.catalog)
            if command:
                catalog["generator"]["executable"] = self.script(
                    f"{level}-node", "import subprocess, sys\nsys.stdin.read()\n"
                    f"subprocess.run({command!r}, check=True, stdout=subprocess.DEVNULL)\n")
            graph = {"version": 1, "nodes": {f"{level}-node": {"package": "generator"}}, "edges": []}
            paths = {name: self.root / f"{level}-{name}" for name in ("graph", "catalog", "events")}
            paths["graph"].write_text(json.dumps(graph))
            paths["catalog"].write_text(json.dumps(catalog))
            logs[level] = paths["events"]
            command = [args.engine, "run", str(paths["graph"]), "--catalog", str(paths["catalog"]),
                       "--events", str(paths["events"])]
        outer = self.run_started(command, logs["outer"])
        middle, leaf = (json.loads(logs[level].read_text().splitlines()[0]) for level in ("middle", "leaf"))
        self.assertEqual(len({outer["run"], middle["run"], leaf["run"]}), 3)
        self.assertFalse({"parent_run", "parent_node"} & outer.keys())
        self.assertEqual((middle.get("parent_run"), middle.get("parent_node")), (outer["run"], "outer-node"))
        self.assertEqual((leaf.get("parent_run"), leaf.get("parent_node")), (middle["run"], "middle-node"))

    def test_parent_is_recorded_only_when_both_variables_are_set(self):
        catalog, log = self.root / "catalog.json", self.root / "events.jsonl"
        catalog.write_text(json.dumps(self.catalog))
        graph = {"version": 1, "nodes": {"source": {"package": "generator"}}, "edges": []}
        command = [args.engine, "run", self.write_graph(graph), "--catalog", str(catalog), "--events", str(log)]
        for run, node, recorded in (("r0", "step", {"parent_run": "r0", "parent_node": "step"}),
                                    ("r0", None, {}), (None, "step", {}), ("r0", "", {}), ("", "step", {})):
            with self.subTest(run=run, node=node):
                parent = {"RHYSIS_PARENT_RUN": run, "RHYSIS_PARENT_NODE": node}
                started = self.run_started(command, log, **{k: v for k, v in parent.items() if v is not None})
                self.assertEqual({k: v for k, v in started.items() if k.startswith("parent_")}, recorded)

    def test_bundle_self_contained_and_hash_stable(self):
        result,events=self.events()
        self.assertEqual(result.returncode,0,result.stderr)
        catalog_path=self.root/"catalog.json"
        result=subprocess.run([args.engine,"bundle",self.write_graph(self.parallel),"--catalog",str(catalog_path),"--events",str(self.root/"events.jsonl")],capture_output=True,text=True,timeout=15)
        self.assertEqual(result.returncode,0,result.stderr)
        bundle=json.loads(result.stdout)
        self.assertEqual(bundle["events"],events)
        self.assertEqual(bundle["hash"],events[0]["graph"])
        for node in bundle["nodes"].values():
            self.assertTrue(node["hash"])
            self.assertTrue(node["interface"]["description"])
            for port in (*node["interface"]["inputs"].values(),*node["interface"]["outputs"].values()): self.assertIn(port["schema"],bundle["schemas"])
        graph=copy.deepcopy(self.parallel); graph["edges"].reverse()
        result=subprocess.run([args.engine,"bundle",self.write_graph(graph),"--catalog",str(catalog_path)],capture_output=True,text=True,timeout=15)
        self.assertEqual(json.loads(result.stdout)["hash"],bundle["hash"])
        graph["nodes"]["square"]["package"]="double"
        result=subprocess.run([args.engine,"bundle",self.write_graph(graph),"--catalog",str(catalog_path)],capture_output=True,text=True,timeout=15)
        self.assertNotEqual(json.loads(result.stdout)["hash"],bundle["hash"])

    def cli(self, command, graph, catalog=None):
        path = self.root / "catalog.json"
        path.write_text(json.dumps(catalog or self.catalog))
        return subprocess.run([args.engine, command, self.write_graph(graph), "--catalog", str(path)], capture_output=True, text=True, timeout=15)

    def test_pin_prints_the_normalized_pinned_graph(self):
        result = self.cli("pin", self.parallel)
        self.assertEqual(result.returncode, 0, result.stderr)
        pinned = json.loads(result.stdout)
        for name, node in self.parallel["nodes"].items():
            package = node["package"]
            self.assertEqual(pinned["nodes"][name]["package"], {"name": package, "hash": self.catalog[package]["hash"]})
        reordered = copy.deepcopy(self.parallel)
        reordered["edges"].reverse()
        self.assertEqual(self.cli("pin", reordered).stdout, result.stdout)
        again = self.cli("pin", pinned)
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(again.stdout, result.stdout)
        # Pinned graphs run, and hash apart from the same graph by name.
        message, _ = self.output(pinned, 2)
        self.assertIn("< 8 >", message["data"])
        legacy, pinned_bundle = (json.loads(self.cli("bundle", g).stdout) for g in (self.parallel, pinned))
        self.assertNotEqual(legacy["hash"], pinned_bundle["hash"])
        self.assertEqual(pinned_bundle["graph"]["nodes"], pinned["nodes"])
        self.assertEqual(legacy["graph"]["nodes"], self.parallel["nodes"])

    def test_pins_fail_closed_everywhere(self):
        hash = self.catalog["square"]["hash"]
        for package, kind in (
            ({"name": "square", "hash": hash + "0"}, "package-hash-mismatch"),
            ({"name": "square", "hash": ""}, "invalid-package"),
            ({"name": "missing", "hash": hash}, "unknown-package"),
        ):
            with self.subTest(kind=kind):
                graph = copy.deepcopy(self.parallel)
                graph["nodes"]["square"]["package"] = package
                result, errors = self.check_graph(graph)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual((errors[0]["error"], errors[0]["node"]), (kind, "square"))
                for command in ("pin", "bundle"):
                    result = self.cli(command, graph)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, "")
                    self.assertIn("square: ", result.stderr)
                result = self.run_graph(graph, 2)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("[rhysis] start", result.stderr)
        for package in ({"name": "square"}, {"name": "square", "hash": hash, "extra": 1}, ["square", hash]):
            with self.subTest(package=package):
                graph = copy.deepcopy(self.parallel)
                graph["nodes"]["square"]["package"] = package
                result = self.cli("pin", graph)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")

    def test_pin_mixed_and_missing_identity(self):
        graph = copy.deepcopy(self.parallel)
        expected = self.cli("pin", graph).stdout
        graph["nodes"]["square"] = json.loads(expected)["nodes"]["square"]
        self.assertEqual(self.cli("pin", graph).stdout, expected)
        catalog = copy.deepcopy(self.catalog)
        catalog["double"]["hash"] = ""
        result = self.cli("pin", graph, catalog)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("double: cannot pin", result.stderr)
        graph["nodes"]["square"]["package"].pop("hash")
        self.assertIn("missing field `hash`", self.cli("pin", graph).stderr)

    def test_pin_rejects_runtime_flags(self):
        for flag in ("--input", "--events", "--text", "--json"):
            result = subprocess.run([args.engine, "pin", args.parallel, "--catalog", args.catalog, flag],
                                    capture_output=True, text=True, timeout=15)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("pin only accepts", result.stderr)

    def test_pin_never_repins_after_a_catalog_change(self):
        pinned = json.loads(self.cli("pin", self.parallel).stdout)
        catalog = copy.deepcopy(self.catalog)
        catalog["square"]["hash"] += "-rebuilt"
        result = self.cli("pin", pinned, catalog)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertIn('square: package "square" is pinned to hash', result.stderr)

    def test_missing_executable_emits_failed_node(self):
        catalog=copy.deepcopy(self.catalog)
        catalog['generator']['executable']=str(self.root/'does-not-exist')
        result,events=self.events(catalog=catalog)
        self.assertNotEqual(result.returncode,0)
        node=next(e for e in events if e['type']=='node.finished')
        self.assertEqual(node['status'],'failed')
        self.assertIsNone(node['exit_code'])
        self.assertIn('cannot execute',node['error'])
        self.assertEqual(events[-1]['status'],'failed')


if __name__ == "__main__":
    unittest.main()
