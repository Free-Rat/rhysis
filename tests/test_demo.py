"""Exercise the packaged engine and real nodes, including protocol failures."""
import argparse
import copy
import json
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
        self.directory = tempfile.TemporaryDirectory(prefix="paipes-test-")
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
        self.assertIn("[paipes] start figlet", logs)
        self.assertNotIn("[paipes] start cowsay", logs)
        self.assertTrue(message["data"].strip())

    def test_even_and_zero_use_cowsay(self):
        for number in (18, 0):
            with self.subTest(number=number):
                message, logs = self.output(self.parity, number)
                self.assertEqual(message["port"], "cowsay.text")
                self.assertIn(str(number), message["data"])
                self.assertNotIn("[paipes] start figlet", logs)

    def test_parallel_join(self):
        # 2 squared + 2 doubled = 8, rendered by cowsay.
        message, logs = self.output(self.parallel, 2)
        self.assertEqual(message["port"], "cowsay.text")
        self.assertIn("< 8 >", message["data"])
        for name in ("square", "double", "gather"):
            self.assertIn(f"[paipes] start {name}", logs)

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
        self.assertNotIn("[paipes] start", result.stderr)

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
        self.assertNotIn("[paipes] start", result.stderr)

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
                interface = json.loads(Path(node["interface"]).read_text())
                for key in ("label", "description", "category"):
                    self.assertTrue(interface[key])
                for port in (*interface["inputs"].values(), *interface["outputs"].values()):
                    self.assertTrue(port["description"])

    def test_unknown_interface_fields_rejected(self):
        for location in ("interface", "port"):
            with self.subTest(location=location):
                graph = copy.deepcopy(self.parity)
                interface = json.loads(Path(graph["nodes"]["condition"]["interface"]).read_text())
                target = interface if location == "interface" else interface["inputs"]["value"]
                target["colour"] = "red"
                path = self.root / "interface.json"
                path.write_text(json.dumps(interface))
                graph["nodes"]["condition"]["interface"] = str(path)
                result = self.run_graph(graph)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("colour", result.stderr)
                self.assertNotIn("[paipes] start", result.stderr)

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
                self.assertNotIn("[paipes] start", result.stderr)

    def test_nested_output_validation_before_routing(self):
        record = self.record()
        record["metadata"]["tags"] = [False]
        catalog = copy.deepcopy(self.catalog)
        message = json.dumps({"port": "value", "data": record})
        self.package(catalog, self.parity, "generator")["executable"] = self.script("invalid-record", f"import sys\nsys.stdin.read()\nprint({message!r})\n")
        result = self.run_graph(self.parity, catalog=catalog)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("generator: output value: schema validation failed at /metadata/tags/0", result.stderr)
        self.assertNotIn("[paipes] start condition", result.stderr)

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
                self.assertNotIn("[paipes] start", result.stderr)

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
        self.assertNotIn("[paipes] start", result.stderr)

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
            self.assertNotIn("[paipes] start", result.stderr)

    def test_unknown_package_rejected_before_execution(self):
        graph = copy.deepcopy(self.parity)
        graph["nodes"]["figlet"]["package"] = "toilet"
        result = self.run_graph(graph)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('figlet: unknown package "toilet"', result.stderr)
        self.assertNotIn("[paipes] start", result.stderr)

    def test_document_rejects_resolved_node_fields(self):
        graph = copy.deepcopy(self.parity)
        graph["nodes"]["generator"] = self.package(self.catalog, self.parity, "generator")
        result = self.run_graph(graph)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("unknown field", result.stderr)


if __name__ == "__main__":
    unittest.main()
