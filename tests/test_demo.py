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

    def closed_cycle(self):
        """generator <-> condition with both outputs fed back: no edge leaves the cycle."""
        return [{"from": ["generator", "value"], "to": ["condition", "value"]},
                {"from": ["condition", "odd"], "to": ["generator", "record"]},
                {"from": ["condition", "even"], "to": ["generator", "record"]}]

    def test_cycles_without_exit_or_entry_rejected_before_execution(self):
        graph = copy.deepcopy(self.parity)
        graph["edges"] = self.closed_cycle()
        result = self.run_graph(graph)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("has no exit", result.stderr)
        self.assertNotIn("[rhysis] start", result.stderr)
        # square <-> double: each required input is written only inside the cycle.
        graph = copy.deepcopy(self.parallel)
        graph["edges"] = [e for e in graph["edges"] if e["from"][0] != "generator"]
        graph["edges"].append({"from": ["double", "value"], "to": ["square", "value"]})
        graph["edges"].append({"from": ["square", "value"], "to": ["double", "value"]})
        result = self.run_graph(graph)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("can never start", result.stderr)
        self.assertNotIn("[rhysis] start", result.stderr)

    def loop(self, step):
        """gen -> A -> (B -> A | graph output A.even): A breaks once the value exceeds 100."""
        catalog = copy.deepcopy(self.catalog)
        catalog["condition"]["executable"] = self.script("check", """import json, sys
record = {m["port"]: m["data"] for m in map(json.loads, sys.stdin)}["value"]
print(json.dumps({"port": "even" if record["value"] > 100 else "odd", "data": record}))
""")
        catalog["double"]["executable"] = self.script("step", f"""import json, sys
record = {{m["port"]: m["data"] for m in map(json.loads, sys.stdin)}}["value"]
record["value"] = {step}
print(json.dumps({{"port": "value", "data": record}}))
""")
        graph = {"version": 1,
                 "nodes": {"gen": {"package": "generator"}, "A": {"package": "condition"},
                           "B": {"package": "double"}},
                 "edges": [{"from": ["gen", "value"], "to": ["A", "value"]},
                           {"from": ["A", "odd"], "to": ["B", "value"]},
                           {"from": ["B", "value"], "to": ["A", "value"]}]}
        return graph, catalog

    def test_while_loop_breaks_on_data(self):
        graph, catalog = self.loop('record["value"] * 2 + 1')
        event_path = self.root / "events.jsonl"
        result = self.engine(graph, catalog, "--input", "gen.value", "3", "--events", str(event_path))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["data"]["value"], 127)
        events = [json.loads(line) for line in event_path.read_text().splitlines()]
        self.assertEqual(events[0]["protocol"], 2)
        started = [(e["node"], e["activation"]) for e in events if e["type"] == "node.started"]
        # 3 -> 7 -> 15 -> 31 -> 63 -> 127: A fires six times, B five.
        self.assertEqual([a for n, a in started if n == "A"], [1, 2, 3, 4, 5, 6])
        self.assertEqual([a for n, a in started if n == "B"], [1, 2, 3, 4, 5])
        edges = {e["edge"] for e in events if e["type"] == "edge.transferred"}
        self.assertEqual(edges, {"gen.value->A.value", "A.odd->B.value", "B.value->A.value"})
        self.assertFalse(any(e["type"] == "node.skipped" for e in events))

    def test_graph_limit_stops_the_run_cleanly(self):
        graph, catalog = self.loop('record["value"]')
        graph["limits"] = {"max_activations": 4}
        event_path = self.root / "events.jsonl"
        result = self.engine(graph, catalog, "--input", "gen.value", "3", "--events", str(event_path))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("activation limit reached: limits.max_activations is 4", result.stderr)
        events = [json.loads(line) for line in event_path.read_text().splitlines()]
        # gen, A, B, A: the fifth activation would exceed the limit and never starts.
        self.assertEqual([(e["node"], e["activation"]) for e in events if e["type"] == "node.started"],
                         [("gen", 1), ("A", 1), ("B", 1), ("A", 2)])
        self.assertEqual(sum(e["type"] == "node.finished" for e in events), 4)
        self.assertEqual(events[-1]["status"], "failed")
        self.assertIn("activation limit reached", events[-1]["error"])
        graph["limits"] = {"max_activations": 0}
        result, errors = self.check_graph(graph, catalog)
        self.assertEqual(errors[0]["error"], "limits")

    def test_dag_events_use_activations_and_edge_ids(self):
        event_path = self.root / "events.jsonl"
        result = self.engine(self.parallel, None, "--input", "generator.value", "2", "--events", str(event_path))
        self.assertEqual(result.returncode, 0, result.stderr)
        events = [json.loads(line) for line in event_path.read_text().splitlines()]
        self.assertEqual(events[0]["protocol"], 2)
        for e in events:
            if e["type"] in ("node.started", "node.log", "node.finished", "edge.transferred"):
                self.assertEqual(e["activation"], 1)
            if e["type"] == "edge.transferred":
                self.assertEqual(e["edge"], f'{e["from"]}->{e["to"]}')

    # Small integer graphs, after the native-cycles review cases. A node spec is
    # (kind, inputs, outputs, env); an input is True (required), False (optional),
    # "sticky" (required sticky) or "sticky?" (optional sticky).
    # add: emit sum+1 on every output. brk: emit the sum on `done` once it reaches
    # LIMIT, else on `cont`. count: count rounds on its sticky `round` port and emit
    # `v` on `done` after LIMIT rounds, else on `cont`.
    KINDS = {
        "add": "for p in OUTS: print(json.dumps({'port': p, 'data': v + 1}))",
        "brk": "print(json.dumps({'port': 'done' if v >= LIMIT else 'cont', 'data': v}))",
        "count": """r = inputs.pop('round', 0) + 1
print(json.dumps({'port': 'round', 'data': r}))
print(json.dumps({'port': 'done' if r >= LIMIT else 'cont', 'data': inputs['v']}))""",
    }

    def spec_catalog(self, nodes):
        schema = self.root / "integer.schema.json"
        schema.write_text(json.dumps({"$schema": "https://json-schema.org/draft/2020-12/schema",
                                      "type": "integer"}))
        catalog = {}
        for name, (kind, inputs, outputs, limit) in nodes.items():
            body = (f"import json, sys\nOUTS, LIMIT = {outputs!r}, {limit!r}\n"
                    "inputs = {m['port']: m['data'] for m in map(json.loads, sys.stdin)}\n"
                    "print('in=' + json.dumps(inputs, sort_keys=True), file=sys.stderr)\n"
                    "v = sum(inputs.values())\n" + self.KINDS[kind] + "\n")
            def port(kind):
                return {"schema": str(schema), "required": kind in (True, "sticky"),
                        **({"sticky": True} if kind in ("sticky", "sticky?") else {})}
            interface = {"protocol": 1, "execution": "one-shot",
                         "inputs": {p: port(k) for p, k in inputs.items()},
                         "outputs": {p: {"schema": str(schema)} for p in outputs}}
            path = self.root / f"{name}.interface.json"
            path.write_text(json.dumps(interface))
            catalog[name] = {"executable": self.script(name, body), "interface": str(path),
                             "schemas": [str(schema)], "hash": "test"}
        return catalog

    def spec_graph(self, nodes, edges, **extra):
        return {"version": 1, "nodes": {n: {"package": n} for n in nodes},
                "edges": [{"from": a.split("."), "to": b.split(".")} for a, b in edges], **extra}

    def spec_run(self, nodes, edges, *inputs, timeout=15, **extra):
        catalog = self.spec_catalog(nodes)
        event_path = self.root / "events.jsonl"
        (self.root / "catalog.json").write_text(json.dumps(catalog))
        flags = [x for name, value in inputs for x in ("--input", name, json.dumps(value))]
        result = subprocess.run(
            [args.engine, "run", self.write_graph(self.spec_graph(nodes, edges, **extra)),
             "--catalog", str(self.root / "catalog.json"), "--events", str(event_path), *flags],
            capture_output=True, text=True, timeout=timeout)
        events = [json.loads(line) for line in event_path.read_text().splitlines()] if event_path.exists() else []
        outputs = [json.loads(line) for line in result.stdout.splitlines()]
        return result, events, outputs

    def spec_check(self, nodes, edges):
        catalog = self.spec_catalog(nodes)
        return self.check_graph(self.spec_graph(nodes, edges), catalog)

    def activations(self, events):
        counts = {}
        for e in events:
            if e["type"] == "node.started":
                counts[e["node"]] = e["activation"]
        return counts

    LOOP = [("start.out", "A.init"), ("A.cont", "B.x"), ("B.out", "A.back"), ("A.done", "end.x")]

    def test_loop_head_with_separate_init_and_back_ports(self):
        for body in (True, False):  # B's input required, then optional
            with self.subTest(body_required=body):
                nodes = {"start": ("add", {"x": True}, ["out"], None),
                         "A": ("brk", {"init": False, "back": False}, ["cont", "done"], 5),
                         "B": ("add", {"x": body}, ["out"], None),
                         "end": ("add", {"x": True}, ["out"], None)}
                result, events, outputs = self.spec_run(nodes, self.LOOP, ("start.x", 1))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(outputs, [{"port": "end.out", "data": 6}])
                self.assertEqual(self.activations(events), {"start": 1, "A": 4, "B": 3, "end": 1})
                self.assertFalse(any(e["type"] == "node.skipped" for e in events))

    def test_nested_loops(self):
        # Outer loop A -> I .. K -> A, inner loop I -> J -> I; the heads use one port
        # with two writers, then separate init/back ports.
        for split in (False, True):
            with self.subTest(split_ports=split):
                head = {"init": False, "back": False} if split else {"v": True}
                into = (lambda n, p: f"{n}.{p}") if split else (lambda n, p: f"{n}.v")
                nodes = {"start": ("add", {"x": True}, ["out"], None),
                         "A": ("brk", head, ["cont", "done"], 12),
                         "I": ("brk", head, ["cont", "done"], 8),
                         "J": ("add", {"x": True}, ["out"], None),
                         "K": ("add", {"x": True}, ["out"], None),
                         "end": ("add", {"x": True}, ["out"], None)}
                edges = [("start.out", into("A", "init")), ("A.cont", into("I", "init")),
                         ("I.cont", "J.x"), ("J.out", into("I", "back")), ("I.done", "K.x"),
                         ("K.out", into("A", "back")), ("A.done", "end.x")]
                result, events, outputs = self.spec_run(nodes, edges, ("start.x", 1))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(outputs, [{"port": "end.out", "data": 13}])
                self.assertEqual(self.activations(events), {"start": 1, "A": 5, "I": 10, "J": 6, "K": 4, "end": 1})

    def test_sticky_input_is_reused_by_every_round(self):
        nodes = {"start": ("add", {"x": True}, ["out", "k"], None),
                 "A": ("brk", {"v": True}, ["cont", "done"], 20),
                 "B": ("add", {"x": True, "k": True}, ["out"], None),
                 "end": ("add", {"x": True}, ["out"], None)}
        edges = [("start.out", "A.v"), ("start.k", "B.k"), ("A.cont", "B.x"), ("B.out", "A.v"), ("A.done", "end.x")]
        result, errors = self.spec_check(nodes, edges)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([(e["error"], e["node"], e["port"]) for e in errors], [("loop-input-needs-sticky", "B", "k")])
        nodes["B"] = ("add", {"x": True, "k": "sticky"}, ["out"], None)
        result, events, outputs = self.spec_run(nodes, edges, ("start.x", 1))
        self.assertEqual(result.returncode, 0, result.stderr)
        # 2 -> 5 -> 8 -> ... -> 20: B adds the sticky k=2 plus one in every round.
        self.assertEqual(outputs, [{"port": "end.out", "data": 21}])
        logs = [e["line"] for e in events if e["type"] == "node.log" and e["node"] == "B"]
        self.assertEqual(len(logs), 6)
        self.assertTrue(all('"k": 2' in line for line in logs))

    def test_merge_needs_sticky_inputs(self):
        nodes = {"gen": ("add", {"x": True}, ["a", "b", "c"], None),
                 "P": ("add", {"x": True}, ["out"], None),
                 "Q": ("add", {"x": True}, ["out"], None),
                 "M": ("add", {"x": True, "r": True}, ["out"], None)}
        edges = [("gen.a", "P.x"), ("gen.b", "Q.x"), ("gen.c", "M.r"), ("P.out", "M.x"), ("Q.out", "M.x")]
        result, errors = self.spec_check(nodes, edges)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([(e["error"], e["node"], e["port"]) for e in errors], [("merge-needs-sticky", "M", "r")])
        nodes["M"] = ("add", {"x": True, "r": "sticky"}, ["out"], None)
        result, events, outputs = self.spec_run(nodes, edges, ("gen.x", 1))
        self.assertEqual(result.returncode, 0, result.stderr)
        # gen emits 2 everywhere; P and Q emit 3; M runs once per value: 3 + 2 + 1.
        self.assertEqual(outputs, [{"port": "M.out", "data": 6}] * 2)
        self.assertEqual(self.activations(events)["M"], 2)

    def test_node_counts_rounds_and_stops_without_an_engine_limit(self):
        # More rounds than the old default budget of 100; the count lives on a sticky self-edge.
        nodes = {"start": ("add", {"x": True}, ["out"], None),
                 "A": ("count", {"v": True, "round": "sticky?"}, ["cont", "done", "round"], 105)}
        edges = [("start.out", "A.v"), ("A.cont", "A.v"), ("A.round", "A.round")]
        result, events, outputs = self.spec_run(nodes, edges, ("start.x", 1), timeout=120)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(outputs, [{"port": "A.done", "data": 2}])
        self.assertEqual(self.activations(events)["A"], 105)

    def test_cycle_that_can_never_start_or_only_sticky_inputs_rejected(self):
        # A loop head whose only input is the back edge: nothing ever triggers it.
        nodes = {"A": ("brk", {"back": False}, ["cont", "done"], 5), "B": ("add", {"x": True}, ["out"], None)}
        result, errors = self.spec_check(nodes, [("A.cont", "B.x"), ("B.out", "A.back")])
        self.assertEqual(errors[0]["error"], "cycles")
        self.assertIn("can never start", errors[0]["message"])
        nodes = {"start": ("add", {"x": True}, ["out"], None), "S": ("add", {"x": "sticky"}, ["out"], None)}
        result, errors = self.spec_check(nodes, [("start.out", "S.x")])
        self.assertEqual([(e["error"], e["node"]) for e in errors], [("never-fires", "S")])

    def test_dag_optional_join_unselected_branch_and_incomplete_join(self):
        nodes = {"gen": ("add", {"x": True}, ["a", "b"], None),
                 "cond": ("brk", {"v": True}, ["cont", "done"], 5),
                 "C1": ("add", {"x": True}, ["out"], None),
                 "C2": ("add", {"x": False}, ["out"], None),
                 "D": ("add", {"x": True}, ["out"], None),
                 "J": ("add", {"x": True, "y": False}, ["out"], None)}
        edges = [("gen.a", "cond.v"), ("gen.b", "D.x"), ("cond.cont", "C1.x"), ("C1.out", "C2.x"),
                 ("C2.out", "J.y"), ("cond.done", "J.x")]
        # cond takes `done`: C1 and the all-optional C2 can never fire, J joins without y.
        result, events, outputs = self.spec_run(nodes, edges, ("gen.x", 10))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sorted(o["port"] for o in outputs), ["D.out", "J.out"])
        self.assertEqual([(e["node"], e["reason"]) for e in events if e["type"] == "node.skipped"],
                         [("C1", "can never fire"), ("C2", "can never fire")])
        # cond takes `cont`: J gets its optional y but never its required x.
        result, events, outputs = self.spec_run(nodes, edges, ("gen.x", 1))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("J: incomplete join", result.stderr)
        self.assertFalse(any(e["type"] == "node.skipped" for e in events))

    def test_loop_in_an_unselected_branch_is_skipped(self):
        nodes = {"cond": ("brk", {"v": True}, ["cont", "done"], 5),
                 "A": ("brk", {"init": False, "back": False}, ["cont", "done"], 5),
                 "B": ("add", {"x": True}, ["out"], None),
                 "end": ("add", {"x": False}, ["out"], None)}
        edges = [("cond.cont", "A.init"), ("A.cont", "B.x"), ("B.out", "A.back"), ("A.done", "end.x")]
        result, events, outputs = self.spec_run(nodes, edges, ("cond.v", 10))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(outputs, [{"port": "cond.done", "data": 10}])
        self.assertEqual(sorted(e["node"] for e in events if e["type"] == "node.skipped"), ["A", "B", "end"])

    def test_inner_loop_input_from_the_outer_loop_needs_sticky(self):
        # Z (outer loop) feeds J.c once per outer round, but J runs once per inner round.
        nodes = {"start": ("add", {"x": True}, ["out"], None),
                 "A": ("brk", {"v": True}, ["cont", "done"], 10),
                 "Z": ("add", {"x": True}, ["out", "c"], None),
                 "I": ("brk", {"v": True}, ["cont", "done"], 10),
                 "J": ("add", {"x": True, "c": True}, ["out"], None),
                 "K": ("add", {"x": True}, ["out"], None)}
        edges = [("start.out", "A.v"), ("A.cont", "Z.x"), ("Z.out", "I.v"), ("Z.c", "J.c"),
                 ("I.cont", "J.x"), ("J.out", "I.v"), ("I.done", "K.x"), ("K.out", "A.v")]
        result, errors = self.spec_check(nodes, edges)
        self.assertEqual([(e["error"], e["node"], e["port"]) for e in errors], [("loop-input-needs-sticky", "J", "c")])
        self.assertIn("loop {I, J}", errors[0]["message"])
        nodes["J"] = ("add", {"x": True, "c": "sticky"}, ["out"], None)
        result, events, outputs = self.spec_run(nodes, edges, ("start.x", 0))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(outputs, [{"port": "A.done", "data": 12}])

    def test_diamond_inside_a_loop_needs_no_sticky(self):
        # J's two inputs come from two paths of the same loop, so both arrive every round.
        nodes = {"start": ("add", {"x": True}, ["out"], None),
                 "A": ("brk", {"v": True}, ["cont", "done"], 40),
                 "B1": ("add", {"x": True}, ["out"], None),
                 "B2": ("add", {"x": True}, ["out"], None),
                 "B3": ("add", {"x": True}, ["out"], None),
                 "J": ("add", {"x": True, "y": True}, ["out"], None)}
        edges = [("start.out", "A.v"), ("A.cont", "B1.x"), ("A.cont", "B2.x"), ("B2.out", "B3.x"),
                 ("B1.out", "J.x"), ("B3.out", "J.y"), ("J.out", "A.v")]
        result, errors = self.spec_check(nodes, edges)
        self.assertEqual(errors, [])
        result, events, outputs = self.spec_run(nodes, edges, ("start.x", 1))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(outputs, [{"port": "A.done", "data": 44}])

    def test_sticky_port_may_have_several_writers(self):
        # B.k starts with start's value and is replaced by C inside the loop.
        nodes = {"start": ("add", {"x": True}, ["out", "k"], None),
                 "A": ("brk", {"v": True}, ["cont", "done"], 30),
                 "B": ("add", {"x": True, "k": "sticky"}, ["out"], None),
                 "C": ("add", {"x": True}, ["out"], None)}
        edges = [("start.out", "A.v"), ("start.k", "B.k"), ("A.cont", "B.x"), ("A.cont", "C.x"),
                 ("C.out", "B.k"), ("B.out", "A.v")]
        result, errors = self.spec_check(nodes, edges)
        self.assertEqual(errors, [])
        result, events, outputs = self.spec_run(nodes, edges, ("start.x", 0))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(outputs), 1)

    def test_sticky_written_inside_the_loop_is_fresh_in_round_one_then_one_round_old(self):
        nodes = {"start": ("add", {"x": True}, ["out"], None),
                 "A": ("brk", {"v": True}, ["cont", "done"], 30),
                 "B": ("add", {"x": True, "k": "sticky"}, ["out"], None),
                 "C": ("add", {"x": True}, ["out"], None)}
        edges = [("start.out", "A.v"), ("A.cont", "B.x"), ("A.cont", "C.x"), ("C.out", "B.k"), ("B.out", "A.v")]
        result, events, _ = self.spec_run(nodes, edges, ("start.x", 1))
        self.assertEqual(result.returncode, 0, result.stderr)
        logs = [e["line"] for e in events if e["type"] == "node.log" and e["node"] == "B"]
        # Round 1 waits for C; later rounds start beside C and read its previous value.
        self.assertEqual(logs[:3], ['in={"k": 3, "x": 2}', 'in={"k": 3, "x": 6}', 'in={"k": 7, "x": 10}'])

    def test_node_in_a_cycle_with_only_sticky_inputs_never_fires(self):
        nodes = {"start": ("add", {"x": True}, ["out"], None),
                 "H": ("brk", {"v": True}, ["cont", "done"], 5),
                 "B": ("add", {"k": "sticky"}, ["out"], None)}
        result, errors = self.spec_check(nodes, [("start.out", "H.v"), ("H.cont", "B.k"), ("B.out", "H.v")])
        self.assertEqual([(e["error"], e["node"]) for e in errors], [("never-fires", "B")])

    def test_graph_limit_boundary(self):
        # gen once, A six times and B five times: 12 activations in all.
        graph, catalog = self.loop('record["value"] * 2 + 1')
        for limit, ok in ((12, True), (11, False)):
            with self.subTest(limit=limit):
                graph["limits"] = {"max_activations": limit}
                result = self.engine(graph, catalog, "--input", "gen.value", "3")
                self.assertEqual(result.returncode == 0, ok, result.stderr)
                if not ok:
                    self.assertIn("limits.max_activations is 11, 11 activations ran", result.stderr)

    def test_mutual_optional_wait_is_a_deadlock_without_skips(self):
        nodes = {"A": ("add", {"x": False, "y": False}, ["out", "o"], None),
                 "B": ("add", {"x": False, "y": False}, ["out", "o"], None)}
        edges = [("A.out", "B.y"), ("B.out", "A.y")]
        result, events, _ = self.spec_run(nodes, edges, ("A.x", 1), ("B.x", 1))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("A: deadlock", result.stderr)
        self.assertEqual([e["type"] for e in events], ["run.started", "run.finished"])

    def test_node_started_events_of_a_step_are_sorted(self):
        nodes = {"start": ("add", {"x": True}, ["a", "b", "c"], None),
                 **{n: ("add", {"x": True}, ["out"], None) for n in ("Z", "M", "A")}}
        edges = [("start.a", "Z.x"), ("start.b", "M.x"), ("start.c", "A.x")]
        result, events, _ = self.spec_run(nodes, edges, ("start.x", 1))
        self.assertEqual(result.returncode, 0, result.stderr)
        started = [e["node"] for e in events if e["type"] == "node.started"]
        self.assertEqual(started, ["start", "A", "M", "Z"])
        first_finish = next(i for i, e in enumerate(events) if e["type"] == "node.finished" and e["node"] != "start")
        last_start = max(i for i, e in enumerate(events) if e["type"] == "node.started")
        self.assertLess(last_start, first_finish)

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
        result = self.run_graph(self.parity, catalog=catalog)
        self.assertNotEqual(result.returncode, 0)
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

    def test_unknown_port_and_duplicate_edge_rejected(self):
        for error in ("unknown", "duplicate"):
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

    def test_check_error_kinds_and_context(self):
        cases = []
        for kind in ("versions", "unknown-package", "unknown-node", "unknown-port", "cycles", "duplicate-edge", "limits", "invalid-name"):
            graph = copy.deepcopy(self.parity)
            if kind == "versions": graph["version"] = 2
            elif kind == "unknown-package": graph["nodes"]["generator"]["package"] = "missing"
            elif kind == "unknown-node": graph["edges"][0]["from"][0] = "missing"
            elif kind == "unknown-port": graph["edges"][0]["to"][1] = "missing"
            elif kind == "cycles": graph["edges"] = self.closed_cycle()
            elif kind == "duplicate-edge": graph["edges"].append(graph["edges"][0])
            elif kind == "limits": graph["nodes"] = {}
            elif kind == "invalid-name": graph["nodes"]["bad.name"] = graph["nodes"].pop("generator")
            cases.append((kind,graph))
        for kind, graph in cases:
            with self.subTest(kind=kind):
                result, errors = self.check_graph(graph)
                self.assertNotEqual(result.returncode,0)
                error = next(e for e in errors if e["error"] == kind)
                self.assertTrue(error["message"])
                if kind in ("unknown-node", "unknown-port", "duplicate-edge"):
                    edge = graph["edges"][0]
                    self.assertEqual(error["edge"], ".".join(edge["from"]) + "->" + ".".join(edge["to"]))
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
        self.assertEqual(events[index("node.skipped","figlet")]["reason"],"can never fire")
        transfers = [e for e in events if e["type"] == "edge.transferred"]
        self.assertTrue(transfers)
        for e in transfers:
            self.assertEqual(e["edge"],f"{e['from']}->{e['to']}")
            self.assertIn("value",e["data"])
        self.assertEqual(next(e for e in transfers if e["edge"]=="square.value->gather.square")["data"]["value"],4)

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
