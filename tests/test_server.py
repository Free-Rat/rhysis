"""Exercise the server's real engine subprocess, storage and SSE resume path."""
import argparse
import base64
import concurrent.futures
import copy
import hashlib
import http.client
import json
import os
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import unittest.mock
import uuid
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--server', required=True)
parser.add_argument('--engine', required=True)
parser.add_argument('--shell', required=True)
parser.add_argument('--catalog', required=True)
parser.add_argument('--fixtures', type=Path)
parser.add_argument('--parallel', required=True)
args, rest = parser.parse_known_args()
sys.argv = [sys.argv[0], *rest]

BOOT_ID = Path('/proc/sys/kernel/random/boot_id')
MACHINE_ID = Path('/etc/machine-id')
# Containers and build sandboxes may have no machine ID, or an empty file.
MACHINE = MACHINE_ID.read_text().strip() if MACHINE_ID.is_file() else ''


class ServerClient(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='rhysis-server-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'ui').mkdir()
        (self.root / 'ui/index.html').write_text('<html>viewer</html>')
        (self.root / 'repo').mkdir()
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            self.port = sock.getsockname()[1]
        # The packaged shell leaves no trace once it became the engine, so log
        # the PID and arguments of each use before handing over to it.
        self.shell = self.root / 'logging-shell'
        self.shell_log = self.root / 'shell.jsonl'
        self.shell_log.touch()
        self.shell.write_text(f'''#!{sys.executable}
import json, os, sys
with open({str(self.shell_log)!r}, 'a') as log:
    log.write(json.dumps([os.getpid(), *sys.argv[1:]]) + '\\n')
os.execv({args.shell!r}, [{args.shell!r}, *sys.argv[1:]])
''')
        self.shell.chmod(0o755)
        self.log = (self.root / 'server.log').open('w')
        self.addCleanup(self.log.close)
        self.graph = json.loads(Path(args.parallel).read_text())
        self.command = [
            # A relative engine path must work although the shell refuses one.
            args.server, '--catalog', args.catalog, '--engine', os.path.relpath(args.engine),
            '--shell', str(self.shell),
            '--state-dir', str(self.root / 'state'), '--listen', f'127.0.0.1:{self.port}',
            '--ui', str(self.root / 'ui'),
        ]
        self.env = {**os.environ, 'RHYSIS_ROOT': str(self.root / 'repo')}
        self.start()

    def start(self):
        self.process = subprocess.Popen(self.command, stdout=self.log, stderr=self.log, env=self.env)
        self.addCleanup(self.stop)
        deadline = time.monotonic() + 10
        while True:
            try:
                status, _ = self.request('GET', '/catalog')
                if status == 200:
                    break
            except (OSError, http.client.HTTPException):
                pass
            if self.process.poll() is not None or time.monotonic() > deadline:
                self.fail((self.root / 'server.log').read_text())
            time.sleep(.02)

    def stop(self):
        if self.process.poll() is None:
            self.process.terminate()
            self.process.wait(timeout=5)

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection('127.0.0.1', self.port, timeout=10)
        try:
            connection.request(method, path, body if body is None or isinstance(body, str) else json.dumps(body),
                               headers or {'Content-Type': 'application/json'})
            response = connection.getresponse()
            content = response.read().decode()
            return response.status, json.loads(content) if content.startswith(('{', '[')) else content
        finally:
            connection.close()

    def push(self):
        status, response = self.request('POST', '/graphs', self.graph)
        self.assertEqual(status, 200, response)
        return response['id']

    def wait_run(self, run):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            status, record = self.request('GET', '/runs/' + run)
            self.assertEqual(status, 200)
            if record['status'] != 'running':
                return record
            time.sleep(.02)
        self.fail('run did not finish')

    def shell_uses(self):
        """PID, runtime and engine subcommand of each use of the shell."""
        uses = []
        for line in self.shell_log.read_text().splitlines():
            pid, run, option, runtime, separator, engine, command, *_ = json.loads(line)
            self.assertEqual((run, option, separator), ('run', '--runtime', '--'))
            self.assertTrue(os.path.isabs(engine), engine)
            uses.append((pid, runtime, command))
        return uses

    def supervisor(self, pids):
        status = Path(f"/proc/{pids[0]}/status").read_text()
        return int(status.split("PPid:")[1].split()[0])

    def kill_if_alive(self, pid):
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


class Server(ServerClient):
    def test_catalog_graph_storage_and_deduplication(self):
        status, catalog = self.request('GET', '/catalog')
        self.assertEqual(status, 200)
        self.assertTrue(catalog['square']['interface']['description'])
        self.assertTrue(catalog['square']['schemas'])
        graph = self.push()
        self.graph['edges'].reverse()
        self.assertEqual(self.push(), graph)
        status, bundle = self.request('GET', '/graphs/' + graph)
        self.assertEqual(status, 200)
        self.assertEqual(bundle['hash'], graph)
        self.assertTrue(bundle['schemas'])
        status, page = self.request('GET', f'/graphs/{graph}/view')
        self.assertEqual(status, 200)
        self.assertIn('viewer', page)
        changed = copy.deepcopy(self.graph)
        changed['nodes']['double']['package'] = 'square'
        status, child = self.request('POST', '/graphs', {'graph': changed, 'parent': graph})
        self.assertEqual(status, 200, child)
        self.assertNotEqual(child['id'], graph)
        _, bundle = self.request('GET', '/graphs/' + child['id'])
        self.assertEqual(bundle['parent'], graph)
        self.assertEqual(len(list((self.root/'state/graphs').glob('*.json'))), 3)

    def test_package_review(self):
        _, catalog = self.request('GET', '/catalog')
        repo = self.root / 'repo'
        (repo / 'nodes/square').mkdir(parents=True)
        (repo / 'nodes/square/default.nix').write_text('import ../package.nix { }\n')
        (repo / 'nodes/package.nix').write_text('{ }: { }\n')
        (repo / 'nodes/double').mkdir()
        (self.root / 'secret.txt').write_text('outside the repository')
        (repo / 'nodes/double/default.nix').symlink_to(self.root / 'secret.txt')
        status, package = self.request('GET', '/catalog/square')
        self.assertEqual(status, 200, package)
        self.assertEqual(package['name'], 'square')
        self.assertEqual(package['hash'], catalog['square']['hash'])
        self.assertTrue(package['executable'].startswith(package['store_path'] + '/'))
        self.assertIn(package['source']['kind'], ('text', 'binary'))
        if package['source']['kind'] == 'text':
            self.assertLessEqual(package['source']['bytes'], 256 * 1024)
        self.assertIsInstance(package['references'], list)
        definition = package['definition']
        self.assertEqual(definition['path'], 'nodes/square/default.nix')
        self.assertEqual(definition['origin'], 'checkout')
        self.assertTrue(definition['note'])
        self.assertEqual(
            [r['path'] for r in definition['related']], ['nodes/package.nix']
        )
        status, package = self.request('GET', '/catalog/double')
        self.assertEqual(status, 200, package)
        self.assertIsNone(
            package['definition'], 'a symlink out of the root must not be read'
        )
        (repo / 'nodes/generator').mkdir()
        (repo / 'nodes/generator/default.nix').write_text('#' * (256 * 1024 + 1))
        status, package = self.request('GET', '/catalog/generator')
        self.assertEqual(status, 200, package)
        self.assertIsNone(
            package['definition'], 'an oversized definition must not be read'
        )
        (repo / 'nodes/generator/default.nix').write_text('#' * (256 * 1024))
        self.assertEqual(
            self.request('GET', '/catalog/generator')[1]['definition']['path'],
            'nodes/generator/default.nix',
        )
        self.assertEqual(self.request('GET', '/catalog/missing')[0], 404)
        self.assertEqual(self.request('GET', '/catalog/..%2F..%2Fetc%2Fpasswd')[0], 404)

    def test_package_review_outside_the_store(self):
        catalog = json.loads(Path(args.catalog).read_text())
        source = self.root / 'local-source'
        text = f'#!{sys.executable}\nprint("hi")\n'
        source.write_text(text)
        catalog['generator']['executable'] = str(source)
        self.restart_with_catalog(catalog)
        status, package = self.request('GET', '/catalog/generator')
        self.assertEqual(status, 200, package)
        self.assertIsNone(package['store_path'])
        self.assertEqual(package['interpreter'], sys.executable)
        self.assertEqual(
            package['source'],
            {'kind': 'text', 'bytes': len(text.encode()), 'lines': 2, 'text': text},
        )
        self.assertEqual(package['references'], [])
        self.assertTrue(package['references_note'])
        self.assertIsNone(package['derivation'])
        self.assertIsNone(package['path_info'])
        # The executable is read on each request.
        for content, kind in (
            (b'\xff\xfe', 'binary'),
            (b'#' * (256 * 1024 + 1), 'too-large'),
        ):
            source.write_bytes(content)
            self.assertEqual(
                self.request('GET', '/catalog/generator')[1]['source']['kind'], kind
            )
        source.unlink()
        _, package = self.request('GET', '/catalog/generator')
        self.assertEqual(package['source']['kind'], 'missing')
        self.assertIsNone(package['interpreter'])

    def test_invalid_graph_not_stored(self):
        self.graph['nodes']['square']['package'] = 'missing'
        status, response = self.request('POST', '/graphs', self.graph)
        self.assertEqual(status, 422)
        self.assertEqual(response['errors'][0]['error'], 'unknown-package')
        self.assertEqual(response['errors'][0]['node'], 'square')
        self.assertEqual(list((self.root/'state/graphs').iterdir()), [])
        self.assertEqual(list((self.root/'state').glob('check-*')), [])
        self.assertEqual(self.request('GET', '/graphs/unknown')[0], 404)

    def pinned(self, catalog):
        graph = copy.deepcopy(self.graph)
        for node in graph['nodes'].values():
            node['package'] = {'name': node['package'], 'hash': catalog[node['package']]['hash']}
        return graph

    def test_pinned_graphs_are_stored_bundled_and_run(self):
        catalog = json.loads(Path(args.catalog).read_text())
        legacy = self.push()
        self.graph = self.pinned(catalog)
        graph = self.push()
        self.assertNotEqual(graph, legacy)
        status, bundle = self.request('GET', '/graphs/' + graph)
        self.assertEqual(status, 200, bundle)
        self.assertEqual(bundle['graph']['nodes'], self.graph['nodes'])
        self.assertEqual(bundle['nodes']['square']['hash'], catalog['square']['hash'])
        _, bundle = self.request('GET', '/graphs/' + legacy)
        self.assertEqual(bundle['graph']['nodes']['square'], {'package': 'square'})
        status, run = self.request('POST', f'/graphs/{graph}/runs', {'inputs': {'generator.value': 2}})
        self.assertEqual(status, 200, run)
        self.assertEqual(self.wait_run(run['id'])['status'], 'ok')

    def test_pins_fail_closed(self):
        catalog = json.loads(Path(args.catalog).read_text())
        for package, kind in (
            ({'name': 'square', 'hash': catalog['square']['hash'] + '0'}, 'package-hash-mismatch'),
            ({'name': 'square', 'hash': ''}, 'invalid-package'),
        ):
            with self.subTest(kind=kind):
                graph = copy.deepcopy(self.graph)
                graph['nodes']['square']['package'] = package
                status, response = self.request('POST', '/graphs', graph)
                self.assertEqual(status, 422, response)
                self.assertEqual(response['errors'][0]['error'], kind)
                self.assertEqual(response['errors'][0]['node'], 'square')
        status, response = self.request('POST', '/graphs', {**self.graph, 'nodes': {'square': {'package': {'name': 'square'}}}})
        self.assertEqual((status, response['errors'][0]['error']), (422, 'invalid-document'))
        self.assertEqual(list((self.root/'state/graphs').iterdir()), [])
        # A stored pin is never satisfied by a rebuilt package of the same name.
        self.graph = self.pinned(catalog)
        graph = self.push()
        catalog['square']['hash'] += '-rebuilt'
        self.restart_with_catalog(catalog)
        status, response = self.request('GET', '/graphs/' + graph)
        self.assertEqual(status, 422, response)
        self.assertEqual(response['errors'][0]['error'], 'package-hash-mismatch')
        status, response = self.request('POST', f'/graphs/{graph}/runs', {'inputs': {'generator.value': 2}})
        self.assertEqual(status, 422, response)
        self.assertEqual(response['errors'][0]['error'], 'package-hash-mismatch')
        self.assertEqual(list((self.root/'state/runs').iterdir()), [])

    def test_run_input_validation_before_spawn(self):
        graph = self.push()
        for inputs, kind in (({'generator.value':'bad'}, 'invalid-input'), ({'square.value':2}, 'multiple-writers'), ({'no.port':1}, 'unknown-port')):
            status, response = self.request('POST', f'/graphs/{graph}/runs', {'inputs':inputs})
            self.assertEqual(status, 422, response)
            self.assertEqual(response['errors'][0]['error'], kind)
        self.assertEqual(list((self.root/'state/runs').iterdir()), [])

    def test_concurrent_runs_and_sse_replay_resume(self):
        graph = self.push()
        def start(value):
            status, response = self.request('POST', f'/graphs/{graph}/runs', {'inputs':{'generator.value':value}})
            self.assertEqual(status, 200, response)
            return response['id']
        with concurrent.futures.ThreadPoolExecutor(2) as workers:
            runs = list(workers.map(start, (2, 3)))
        self.assertNotEqual(*runs)
        for run, port in zip(runs, ('cowsay.text', 'figlet.text')):
            record = self.wait_run(run)
            self.assertEqual(record['status'], 'ok', record)
            self.assertEqual(record['outputs'][0]['port'], port)
            status, text = self.request('GET', f'/runs/{run}/events')
            self.assertEqual(status, 200)
            records = [json.loads(line[6:]) for line in text.splitlines() if line.startswith('data: ')]
            ids = [int(line[4:]) for line in text.splitlines() if line.startswith('id: ')]
            self.assertEqual(ids, list(range(len(records))))
            self.assertEqual(records[0]['type'], 'run.started')
            self.assertEqual(records[-1]['type'], 'run.finished')
            self.assertEqual(records[-1]['outputs'], record['outputs'])
            self.assertEqual({event['run'] for event in records}, {run})
            _, resumed = self.request('GET', f'/runs/{run}/events', headers={'Last-Event-ID':'2'})
            self.assertEqual([int(line[4:]) for line in resumed.splitlines() if line.startswith('id: ')], ids[3:])
            self.assertEqual(self.request('GET', f'/runs/{run}/events', headers={'Last-Event-ID':'bad'})[0],400)

    def test_a_caller_chosen_run_id_starts_one_run(self):
        # A second engine would truncate the event log, so count its first node.
        catalog = json.loads(Path(args.catalog).read_text())
        launches, source = self.root / 'launches', self.root / 'counting-source'
        source.write_text(f'#!/bin/sh\necho x >> {launches}\nexec {catalog["generator"]["executable"]}\n')
        source.chmod(0o755)
        catalog['generator']['executable'] = str(source)
        self.restart_with_catalog(catalog)
        graph = self.push()
        run = str(uuid.uuid4())
        def start(value=2, run=run, graph=graph):
            return self.request('POST', f'/graphs/{graph}/runs', {'id': run, 'inputs': {'generator.value': value}})
        with concurrent.futures.ThreadPoolExecutor(8) as workers:
            replies = list(workers.map(lambda _: start(), range(8)))
        self.assertEqual(replies, [(200, {'id': run, 'link': f'/runs/{run}/view'})] * 8)
        record = self.wait_run(run)
        self.assertEqual(record['status'], 'ok', record)
        self.assertEqual(start(), replies[0])
        self.assertEqual(self.request('GET', '/runs/' + run)[1], record)
        changed = copy.deepcopy(self.graph)
        changed['nodes']['double']['package'] = 'square'
        other = self.request('POST', '/graphs', changed)[1]['id']
        for status, response in (start(3), start(graph=other)):
            self.assertEqual((status, response['errors'][0]['error']), (409, 'run-id-conflict'))
        self.assertEqual(start(run='../escape')[0], 422)
        self.assertEqual([p.name for p in (self.root/'state/runs').iterdir()], [run])
        self.assertEqual(list((self.root/'state').glob('run-*')), [])
        (self.root/'state/run-cut-off.tmp').mkdir()
        # The ID outlives the server and the packages the run was started with.
        del catalog['square']
        self.restart_with_catalog(catalog)
        self.assertEqual(start(), replies[0])
        self.assertEqual(start(run=str(uuid.uuid4()))[0], 422)
        self.assertEqual(launches.read_text(), 'x\n')
        self.assertEqual(list((self.root/'state').glob('run-*')), [])
        self.assertEqual(self.request('GET', '/runs/' + run)[1], record)

    def log_launches(self, engine=args.engine):
        """Push a graph of one node that logs the value of each launch."""
        launches, source = self.root / 'launches', self.root / 'logging-source'
        source.write_text(f'#!/bin/sh\nwhile read -r line; do echo "$line" >> {launches}; done\n')
        source.chmod(0o755)
        catalog = json.loads(Path(args.catalog).read_text())
        catalog['generator']['executable'] = str(source)
        self.restart_with_catalog(catalog, engine)
        self.graph = {'version': 1, 'nodes': {'generator': {'package': 'generator'}}, 'edges': []}
        return self.push(), lambda: sorted(
            json.loads(line)['data'] for line in launches.read_text().splitlines())

    def test_a_run_is_found_under_every_spelling_of_its_id(self):
        graph, launched = self.log_launches()
        run = str(uuid.uuid4())
        spellings = (run.upper(), run.replace('-', ''), run)
        for spelling in spellings:
            reply = self.request('POST', f'/graphs/{graph}/runs', {'id': spelling, 'inputs': {'generator.value': 2}})
            self.assertEqual(reply, (200, {'id': run, 'link': f'/runs/{run}/view'}))
        record = self.wait_run(run)
        events = self.request('GET', f'/runs/{run}/events')
        for spelling in spellings:
            self.assertEqual(self.request('GET', '/runs/' + spelling), (200, record))
            self.assertEqual(self.request('GET', f'/runs/{spelling}/events'), events)
        self.assertEqual(launched(), [2])

    def test_a_client_that_hangs_up_leaves_no_run_unfinished(self):
        graph, launched = self.log_launches()
        runs = self.root / 'state/runs'
        def start(run, value):
            return self.request('POST', f'/graphs/{graph}/runs', {'id': run, 'inputs': {'generator.value': value}})
        began = time.monotonic()
        self.assertEqual(start(str(uuid.uuid4()), 0)[0], 200)
        reply_time = time.monotonic() - began
        sent = {}
        for value in range(1, 41):
            run = sent[value] = str(uuid.uuid4())
            body = json.dumps({'id': run, 'inputs': {'generator.value': value}})
            with socket.create_connection(('127.0.0.1', self.port)) as client:
                client.sendall((f'POST /graphs/{graph}/runs HTTP/1.1\r\nHost: test\r\n'
                                f'Content-Type: application/json\r\nContent-Length: {len(body)}\r\n\r\n{body}').encode())
                if value % 2:
                    # Hang up as soon as the run is published.
                    deadline = time.monotonic() + 10
                    while not (runs / run).exists():
                        self.assertLess(time.monotonic(), deadline, 'run was never published')
                else:
                    time.sleep(reply_time * value / 40)
        for path in list(runs.iterdir()):
            self.assertEqual(self.wait_run(path.name)['status'], 'ok')
        # Repeating a request finds its run, or starts the one that was cut off.
        for value, run in sent.items():
            self.assertEqual(start(run, value)[0], 200)
            self.assertEqual(self.wait_run(run)['status'], 'ok')
        self.assertEqual(launched(), list(range(41)))

    def test_different_inputs_racing_for_one_run_id_conflict(self):
        # Hold both checks until the other request got there too, so neither
        # request sees the run of the other before it tries to publish its own.
        gate, engine = self.root / 'gate', self.root / 'gated-engine'
        engine.write_text(f'''#!{sys.executable}
import os, sys, time
gate = {str(gate)!r}
if sys.argv[1] == 'check' and os.path.isdir(gate):
    open(f'{{gate}}/{{os.getpid()}}', 'w').close()
    deadline = time.monotonic() + 5
    while len(os.listdir(gate)) < 2:
        if time.monotonic() > deadline:
            sys.exit('the other request never got to its check')
        time.sleep(.005)
os.execv({args.engine!r}, [{args.engine!r}, *sys.argv[1:]])
''')
        engine.chmod(0o755)
        graph, launched = self.log_launches(str(engine))
        winners = []
        for first in range(0, 10, 2):
            gate.mkdir()
            run = str(uuid.uuid4())
            def start(value):
                return value, *self.request('POST', f'/graphs/{graph}/runs',
                                            {'id': run, 'inputs': {'generator.value': value}})
            with concurrent.futures.ThreadPoolExecutor(2) as workers:
                won, lost = sorted(workers.map(start, (first, first + 1)), key=lambda reply: reply[1])
            for path in gate.iterdir():
                path.unlink()
            gate.rmdir()
            self.assertEqual((won[1], lost[1]), (200, 409), (won, lost))
            self.assertEqual(lost[2]['errors'][0]['error'], 'run-id-conflict')
            record = self.wait_run(run)
            self.assertEqual((record['status'], record['inputs']), ('ok', {'generator.value': won[0]}))
            winners.append(won[0])
        self.assertEqual(launched(), winners)

    def test_live_sse_starts_before_run_finishes(self):
        # Use a source that waits, so the test observes a live line before outputs exist.
        catalog = json.loads(Path(args.catalog).read_text())
        source = self.root/'slow-source'
        source.write_text(f'#!{sys.executable}\nimport sys,time\nsys.stdin.read()\ntime.sleep(1)\n')
        source.chmod(0o755)
        catalog['generator']['executable']=str(source)
        path=self.root/'catalog.json'; path.write_text(json.dumps(catalog))
        self.stop()
        self.process=subprocess.Popen([args.server,'--catalog',str(path),'--engine',args.engine,'--shell',str(self.shell),'--state-dir',str(self.root/'state'),'--listen',f'127.0.0.1:{self.port}','--ui',str(self.root/'ui')],stdout=self.log,stderr=self.log)
        for _ in range(200):
            try:
                if self.request('GET','/catalog')[0]==200: break
            except OSError: time.sleep(.02)
        graph=self.push()
        _,run=self.request('POST',f'/graphs/{graph}/runs',{'inputs':{'generator.value':2}})
        connection=http.client.HTTPConnection('127.0.0.1',self.port,timeout=5)
        self.addCleanup(connection.close)
        connection.request('GET',f'/runs/{run["id"]}/events')
        response=connection.getresponse()
        while True:
            line=response.readline().decode()
            if line.startswith('data: '): break
        self.assertEqual(json.loads(line[6:])['type'],'run.started')
        _,record=self.request('GET','/runs/'+run['id'])
        self.assertEqual(record['status'],'running')
        self.assertEqual(self.wait_run(run['id'])['status'],'ok')

    def restart_with_catalog(self, catalog, engine=args.engine):
        self.stop()
        path=self.root/'catalog.json';path.write_text(json.dumps(catalog))
        self.process=subprocess.Popen([args.server,'--catalog',str(path),'--engine',engine,'--shell',str(self.shell),
            '--state-dir',str(self.root/'state'),'--listen',f'127.0.0.1:{self.port}',
            '--ui',str(self.root/'ui')],stdout=self.log,stderr=self.log)
        for _ in range(200):
            try:
                if self.request('GET','/catalog')[0]==200: return
            except OSError: pass
            time.sleep(.02)
        self.fail('server failed to restart')

    def long_run(self):
        catalog = json.loads(Path(args.catalog).read_text())
        node = self.root / "writer"
        node.write_text(f"""#!{sys.executable}
import os, subprocess, sys, time
from pathlib import Path
root = Path({str(self.root)!r})
if len(sys.argv) == 1:
    child = subprocess.Popen([sys.executable, __file__, 'child'], start_new_session=True)
    (root / 'pids').write_text(f'{{os.getppid()}} {{os.getpid()}} {{child.pid}}')
else:
    (root / 'ready').touch()
for _ in range(1500):
    if (root / 'release').exists():
        (root / 'late').touch()
        break
    time.sleep(.01)
""")
        node.chmod(0o755)
        catalog["generator"]["executable"] = str(node)
        self.restart_with_catalog(catalog)
        graph = self.push()
        status, response = self.request(
            "POST", f"/graphs/{graph}/runs", {"inputs": {"generator.value": 2}}
        )
        self.assertEqual(status, 200, response)
        for _ in range(500):
            if (self.root / "ready").exists() and (self.root / "pids").exists():
                pids = (self.root / "pids").read_text().split()
                if len(pids) == 3:
                    pids = list(map(int, pids))
                    # The engine took over the process and group of the shell.
                    self.assertEqual(self.shell_uses(), [(pids[0], "local", "run")])
                    self.assertEqual(os.getpgid(pids[0]), pids[0])
                    return response["id"], pids
            time.sleep(0.01)
        self.fail("node and child never became ready")

    def assert_refused(self, reason):
        second = subprocess.run(
            [
                args.server,
                "--catalog",
                args.catalog,
                "--shell",
                args.shell,
                "--listen",
                "127.0.0.1:0",
                "--state-dir",
                str(self.root / "state"),
            ],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        self.assertNotEqual(second.returncode, 0)
        self.assertIn(reason, second.stderr)

    def assert_stopped(self, pids):
        (self.root / "release").touch()
        for pid in pids:
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)
        time.sleep(0.1)
        self.assertFalse((self.root / "late").exists())

    def assert_next_run_is_clean(self, run):
        record = self.request("GET", "/runs/" + run)
        graph, body = record[1]["graph"], {"inputs": {"generator.value": 2}}
        status, response = self.request("POST", f"/graphs/{graph}/runs", body)
        self.assertEqual(status, 200, response)
        self.assertEqual(self.wait_run(response["id"])["status"], "ok")
        self.assertEqual([use[1:] for use in self.shell_uses()], [("local", "run")] * 2)
        self.assertEqual(self.request("GET", "/runs/" + run), record)

    @unittest.skipUnless(sys.platform == "linux", "requires Linux child subreaper")
    def test_server_death_holds_writer_lock_through_cleanup(self):
        run, pids = self.long_run()
        directory = self.root / "state" / "runs" / run
        record = directory / "run.json"
        before = record.read_bytes()
        self.assert_refused("cannot lock")
        self.assertEqual(record.read_bytes(), before)

        # Freeze supervision across server death so recovery races deterministically.
        supervisor = self.supervisor(pids)
        os.kill(supervisor, signal.SIGSTOP)
        try:
            for _ in range(500):
                if "State:\tT" in Path(f"/proc/{supervisor}/status").read_text():
                    break
                time.sleep(0.01)
            else:
                self.fail("supervisor never stopped")
            self.process.kill()
            self.process.wait(timeout=5)
            self.assert_refused("cannot lock")
            self.assertEqual(record.read_bytes(), before)
        finally:
            os.kill(supervisor, signal.SIGCONT)

        self.check_recovery(supervisor, run, pids)
        error = self.request("GET", "/runs/" + run)[1]["error"]
        self.assertIn("server restarted", error)
        self.assertIn("External effects are unknown", error)

    def test_stopped_run_is_recovered_with_unknown_external_effects(self):
        self.stop()
        run = str(uuid.uuid4())
        directory = self.root / "state" / "runs" / run
        directory.mkdir()
        (directory / "run.json").write_text('{"status":"running"}')
        (directory / "stopped").touch()
        self.restart_with_catalog(json.loads(Path(args.catalog).read_text()))
        _, record = self.request("GET", "/runs/" + run)
        self.assertEqual(record["status"], "failed")
        self.assertIn("server restarted", record["error"])
        self.assertIn("External effects are unknown", record["error"])

    def make_unsyncable(self, folder):
        """Allow changing a folder's entries but not opening it to flush them."""
        folder.chmod(0o300)
        self.addCleanup(folder.chmod, 0o700)

    @unittest.skipIf(os.geteuid() == 0, "root ignores folder permissions")
    def test_supervisor_syncs_the_run_before_starting_the_engine(self):
        launched, engine = self.root / "launched", self.root / "marking-engine"
        engine.write_text(f"#!/bin/sh\n: > '{launched}'\n")
        engine.chmod(0o755)

        def supervise(name, unsyncable=None):
            root = self.root / name
            directory = root / "runs" / "run"
            directory.mkdir(parents=True)
            stopped = directory / "stopped"
            # The supervisor creates an empty file, so this tells them apart.
            stopped.write_text("published")
            if unsyncable is not None:
                self.make_unsyncable(root / unsyncable)
            result = subprocess.run(
                [args.server, "--supervise-run", str(os.getpid()), str(stopped), str(engine)],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            return result, stopped.read_text()

        for name, unsyncable, marker in (
            # The publication is synced before the marker is removed.
            ("source", ".", "published"),
            ("destination", "runs", "published"),
            # The removal is synced before the engine starts, or else undone.
            ("removal", "runs/run", ""),
        ):
            with self.subTest(name):
                result, stopped = supervise(name, unsyncable)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("PermissionDenied", result.stderr)
                self.assertFalse(launched.exists())
                self.assertEqual(stopped, marker)
        result, stopped = supervise("durable")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(launched.exists())
        self.assertEqual(stopped, "")

    @unittest.skipIf(os.geteuid() == 0, "root ignores folder permissions")
    def test_run_that_cannot_be_made_durable_fails_without_launching(self):
        graph, _ = self.log_launches()
        self.make_unsyncable(self.root / "state" / "runs")
        run = str(uuid.uuid4())
        body = {"id": run, "inputs": {"generator.value": 2}}
        reply = self.request("POST", f"/graphs/{graph}/runs", body)
        self.assertEqual(reply, (200, {"id": run, "link": f"/runs/{run}/view"}))
        record = self.wait_run(run)
        self.assertEqual(record["status"], "failed")
        self.assertIn("PermissionDenied", record["error"])
        self.assertEqual(self.request("POST", f"/graphs/{graph}/runs", body), reply)
        self.assertFalse((self.root / "launches").exists())

    @unittest.skipIf(os.geteuid() == 0, "root ignores folder permissions")
    def test_state_folder_that_cannot_be_made_durable_is_refused(self):
        parent = self.root / "unsyncable"
        parent.mkdir()
        self.make_unsyncable(parent)
        state = parent / "new" / "state"
        # The second start must not accept what the first one could not sync.
        for _ in range(2):
            result = subprocess.run(
                [args.server, "--catalog", args.catalog, "--shell", args.shell,
                 "--listen", "127.0.0.1:0", "--state-dir", str(state)],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(f"cannot create {state}", result.stderr)
            self.assertFalse((parent / "new").exists())

    @unittest.skipUnless(sys.platform == "linux", "requires Linux child subreaper")
    def test_service_wide_term_preserves_cleanup(self):
        run, pids = self.long_run()
        supervisor = self.supervisor(pids)
        os.kill(supervisor, signal.SIGTERM)
        os.kill(pids[0], signal.SIGTERM)
        self.stop()
        self.check_recovery(supervisor, run, pids)

    def check_recovery(self, supervisor, run, pids):
        for _ in range(500):
            if not Path(f"/proc/{supervisor}/fd/0").exists():
                break
            time.sleep(0.01)
        self.restart_with_catalog(json.loads(Path(args.catalog).read_text()))
        self.assertEqual(self.wait_run(run)["status"], "failed")
        self.assert_stopped(pids)
        self.assert_next_run_is_clean(run)

    @unittest.skipUnless(sys.platform == "linux", "requires Linux child subreaper")
    def test_engine_death_stops_node_and_detached_child_before_failure(self):
        run, pids = self.long_run()
        os.kill(pids[0], signal.SIGKILL)
        record = self.wait_run(run)
        self.assertEqual(record["status"], "failed")
        self.assertIn(f"exit status: {128 + signal.SIGKILL}", record["error"])
        self.assert_stopped(pids)
        self.assert_next_run_is_clean(run)

    def lose_supervisor(self):
        """Start a run and kill its supervisor, so that its processes survive."""
        run, pids = self.long_run()
        for pid in pids:
            self.addCleanup(self.kill_if_alive, pid)
        supervisor = self.supervisor(pids)
        os.kill(supervisor, signal.SIGKILL)
        for _ in range(500):
            if not Path(f"/proc/{supervisor}").exists():
                return run, pids
            time.sleep(0.01)
        self.fail("server never reaped the supervisor")

    @unittest.skipUnless(sys.platform == "linux", "requires Linux child subreaper")
    def test_supervisor_death_leaves_the_run_unresolved(self):
        run, pids = self.lose_supervisor()
        record = self.root / "state" / "runs" / run / "run.json"
        # The engine is still alive, so nothing may report an end from here on.
        for _ in range(50):
            _, response = self.request("GET", "/runs/" + run)
            self.assertNotIn(response["status"], ("ok", "failed"))
            time.sleep(0.02)
        os.kill(pids[0], 0)
        self.stop()
        # The run is bound to this very boot, which the detached child survives in.
        evidence = json.loads((record.parent / "boot.json").read_text())
        self.assertEqual(evidence["boot"], BOOT_ID.read_text().strip())
        os.kill(pids[2], 0)
        self.assert_refused(f"{record}: cannot confirm termination")
        os.kill(pids[2], 0)
        self.assertNotIn(json.loads(record.read_text())["status"], ("ok", "failed"))

    @unittest.skipUnless(
        sys.platform == "linux" and len(MACHINE) == 32, "requires a Linux machine ID"
    )
    def test_reboot_recovers_the_run_without_starting_it_again(self):
        run, pids = self.lose_supervisor()
        directory = self.root / "state" / "runs" / run
        self.stop()
        # A reboot ends every process and changes the boot ID. Do the first and
        # rewrite the run's evidence, as the kernel's ID cannot be changed.
        for pid in pids:
            self.kill_if_alive(pid)
        self.assertFalse((directory / "stopped").exists())
        evidence = json.loads((directory / "boot.json").read_text())
        self.assertEqual(
            evidence,
            {
                "boot": BOOT_ID.read_text().strip(),
                "machine": MACHINE,
            },
        )
        self.assert_refused("cannot confirm termination")
        evidence["boot"] = str(uuid.uuid4())
        (directory / "boot.json").write_text(json.dumps(evidence))
        events = (directory / "events.jsonl").read_bytes()

        self.restart_with_catalog(json.loads(Path(args.catalog).read_text()))
        _, record = self.request("GET", "/runs/" + run)
        self.assertEqual(record["status"], "failed")
        self.assertIn("machine restarted", record["error"])
        self.assertIn("External effects", record["error"])
        # Repeating the request finds the failed run instead of launching it.
        reply = self.request(
            "POST",
            f"/graphs/{record['graph']}/runs",
            {"id": run, "inputs": record["inputs"]},
        )
        self.assertEqual(reply, (200, {"id": run, "link": record["link"]}))
        self.assertEqual(self.request("GET", "/runs/" + run), (200, record))
        self.assertEqual((directory / "events.jsonl").read_bytes(), events)
        self.assertEqual([p.name for p in directory.parent.iterdir()], [run])

    @unittest.skipUnless(sys.platform == "linux", "requires Linux boot IDs")
    def test_same_or_invalid_boot_evidence_is_refused(self):
        self.stop()
        directory = self.root / "state" / "runs" / "interrupted"
        directory.mkdir()
        record = directory / "run.json"
        record.write_text('{"status":"running"}')
        now, prior = BOOT_ID.read_text().strip(), "0b5c1d9e-6a3f-4c82-9d17-2f4e8a6b0c31"
        machine = MACHINE or "a" * 32
        other = ("b" if machine[0] == "a" else "a") + machine[1:]
        for evidence in (
            "",
            "{",
            "null",
            prior,
            json.dumps({"machine": machine}),
            json.dumps({"boot": prior}),
            json.dumps({"boot": prior, "machine": None}),
            json.dumps({"boot": prior, "machine": other}),
            json.dumps({"boot": prior, "machine": machine, "extra": 1}),
            json.dumps({"boot": now, "machine": machine}),
            json.dumps({"boot": now.upper(), "machine": machine}),
            json.dumps({"boot": prior.upper(), "machine": machine}),
            json.dumps({"boot": prior.replace("-", ""), "machine": machine}),
            json.dumps({"boot": str(uuid.UUID(int=0)), "machine": machine}),
        ):
            with self.subTest(evidence=evidence):
                (directory / "boot.json").write_text(evidence)
                self.assert_refused(f"{record}: cannot confirm termination")
                self.assertEqual(record.read_text(), '{"status":"running"}')

    def test_restart_removes_only_the_files_of_a_cut_off_check(self):
        self.stop()
        state, cut_off = self.root / "state", uuid.uuid4()
        kept = {state / "inputs-for-demo.json", state / "check-list.txt"}
        for prefix in ("inputs", "check"):
            stem = f"{prefix}-{cut_off}"
            (state / f"{stem}.json").touch()
            (state / f"{stem}.{uuid.uuid4()}.tmp").touch()
            kept.update(state / name for name in (
                stem, f"{stem}.json.bak", f"{stem}.notes.tmp", f"{stem}.{uuid.uuid4()}.tmp.old",
                f"{prefix}-{cut_off.hex}.json", f"{prefix}-{uuid.UUID(int=0)}.json",
            ))
        for path in kept:
            path.touch()
        self.start()
        self.assertEqual({*state.glob("inputs-*"), *state.glob("check-*")}, kept)
        self.stop()
        folder = state / f"inputs-{cut_off}.json"
        folder.mkdir()
        self.assert_refused(f"cannot remove {folder}")

    def test_restart_requires_termination_evidence(self):
        self.stop()
        directory = self.root / "state" / "runs" / "interrupted"
        directory.mkdir()
        record = directory / "run.json"
        record.write_text('{"status":"running"}')
        self.assert_refused("cannot confirm termination")
        self.assertEqual(json.loads(record.read_text())["status"], "running")

    def test_restart_stops_at_an_unreadable_run_record(self):
        self.stop()
        directory = self.root / "state" / "runs" / "cut-off"
        directory.mkdir()
        record = directory / "run.json"
        record.touch()
        self.assert_refused(f"{record}: cannot read run record")
        self.assert_refused("Keep its folder, or a retry starts the run again")
        self.assertEqual(record.read_bytes(), b"")

    def test_server_runs_are_top_level_and_parent_their_nested_runs(self):
        catalog = json.loads(Path(args.catalog).read_text())
        nested, log = self.root/'nested.json', self.root/'nested.jsonl'
        nested.write_text(json.dumps({'version': 1, 'nodes': {'source': {'package': 'generator'}}, 'edges': []}))
        command = [args.engine, 'run', str(nested), '--catalog', args.catalog, '--events', str(log)]
        source = self.root/'nested-source'
        source.write_text(f'#!{sys.executable}\nimport subprocess, sys\nsys.stdin.read()\n'
                          f'subprocess.run({command!r}, check=True, stdout=subprocess.DEVNULL)\n')
        source.chmod(0o755)
        catalog['generator']['executable'] = str(source)
        # As if a node of some other run had started the server.
        stale = {'RHYSIS_PARENT_RUN': 'stale', 'RHYSIS_PARENT_NODE': 'stale'}
        with unittest.mock.patch.dict(os.environ, stale):
            self.restart_with_catalog(catalog)
        graph = self.push()
        _, run = self.request('POST', f'/graphs/{graph}/runs', {'inputs': {'generator.value': 2}})
        record = self.wait_run(run['id'])
        self.assertEqual(record['status'], 'ok', record)
        _, text = self.request('GET', f'/runs/{run["id"]}/events')
        started = json.loads(next(line[6:] for line in text.splitlines() if line.startswith('data: ')))
        self.assertEqual(started['type'], 'run.started')
        self.assertFalse({'parent_run', 'parent_node'} & started.keys(), started)
        child = json.loads(log.read_text().splitlines()[0])
        self.assertEqual((child.get('parent_run'), child.get('parent_node')), (run['id'], 'generator'))

    def test_outputs_too_deep_for_the_record_fail_the_run(self):
        schema = self.root / 'any.json'
        schema.write_text('{"$schema":"https://json-schema.org/draft/2020-12/schema"}')
        interface = self.root / 'interface.json'
        ports = {'value': {'schema': str(schema)}}
        interface.write_text(json.dumps(
            {'protocol': 1, 'execution': 'one-shot', 'inputs': ports, 'outputs': ports}))
        source = self.root / 'deep-source'
        source.write_text(f"#!{sys.executable}\nimport sys\nsys.stdin.readline()\n"
                          """print('{"port":"value","data":' + '[' * 125 + ']' * 125 + '}')\n""")
        source.chmod(0o755)
        catalog = json.loads(Path(args.catalog).read_text())
        catalog['generator'].update(executable=str(source), interface=str(interface), schemas=[str(schema)])
        self.restart_with_catalog(catalog)
        self.graph = {'version': 1, 'nodes': {'generator': {'package': 'generator'}}, 'edges': []}
        graph = self.push()
        _, reply = self.request('POST', f'/graphs/{graph}/runs', {'inputs': {'generator.value': 1}})
        record = self.wait_run(reply['id'])
        self.assertEqual((record['status'], record['outputs']), ('failed', []))
        self.assertIn('cannot record outputs: recursion limit exceeded', record['error'])
        self.restart_with_catalog(catalog)
        self.assertEqual(self.request('GET', '/runs/' + reply['id']), (200, record))

    def test_large_inputs_use_files_and_required_inputs_rejected(self):
        schema=self.root/'schema.json'
        schema.write_text('{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string"}')
        interface=self.root/'interface.json'
        interface.write_text(json.dumps({'protocol':1,'execution':'one-shot','inputs':{'blob':{'schema':str(schema)}},'outputs':{}}))
        source=self.root/'source'
        source.write_text(f'#!{sys.executable}\nimport json,sys\nrecords=[json.loads(line) for line in sys.stdin]\nassert len(records[0]["data"])==200000\n')
        source.chmod(0o755)
        catalog=json.loads(Path(args.catalog).read_text())
        catalog['generator'].update(executable=str(source),interface=str(interface),schemas=[str(schema)])
        self.restart_with_catalog(catalog)
        self.graph={'version':1,'nodes':{'source':{'package':'generator'}},'edges':[]}
        graph=self.push()
        status,error=self.request('POST',f'/graphs/{graph}/runs',{'inputs':{}})
        self.assertEqual(status,422)
        self.assertEqual(error['errors'][0]['error'],'unwired-required-input')
        status,run=self.request('POST',f'/graphs/{graph}/runs',{'inputs':{'source.blob':'x'*200000}})
        self.assertEqual(status,200,run)
        self.assertEqual(self.wait_run(run['id'])['status'],'ok')

    def pins(self, graph=None):
        catalog = json.loads(Path(args.catalog).read_text())
        used = {node['package'] for node in (graph or self.graph)['nodes'].values()}
        return {name: {'storePath': '/'.join(catalog[name]['executable'].split('/')[:4])}
                for name in used}

    def test_direct_run_pins_catalog_packages_and_replays(self):
        _, catalog = self.request('GET', '/catalog')
        body = {'graph': self.graph, 'inputs': {'generator.value': 2}, 'packages': self.pins()}
        status, run = self.request('POST', '/runs', body)
        self.assertEqual(status, 200, run)
        self.assertEqual(set(run), {'id', 'link'})
        self.assertEqual(run['link'], f'/runs/{run["id"]}/view')
        record = self.wait_run(run['id'])
        self.assertEqual(record['status'], 'ok', record)
        self.assertEqual(record['outputs'][0]['port'], 'cowsay.text')
        status, bundle = self.request('GET', '/graphs/' + record['graph'])
        self.assertEqual(status, 200, bundle)
        for node in bundle['graph']['nodes'].values():
            name = node['package']['name']
            self.assertEqual(node['package'], {'name': name, 'hash': catalog[name]['hash']})
        _, text = self.request('GET', f'/runs/{run["id"]}/events')
        events = [json.loads(line[6:]) for line in text.splitlines() if line.startswith('data: ')]
        self.assertEqual(events[0]['type'], 'run.started')
        self.assertEqual(events[-1]['type'], 'run.finished')
        self.assertEqual(events[-1]['outputs'], record['outputs'])
        self.assertEqual(self.request('GET', run['link'])[0], 200)
        body['graph'] = bundle['graph']
        status, again = self.request('POST', '/runs', body)
        self.assertEqual(status, 200, again)
        self.assertNotEqual(again['id'], run['id'])
        self.assertEqual(self.wait_run(again['id'])['graph'], record['graph'])
        self.assertEqual(len(list((self.root/'state/graphs').glob('*.json'))), 1)

    def test_a_graph_that_requires_a_vm_never_runs_on_the_host(self):
        commands, engine = self.root / 'commands', self.root / 'logging-engine'
        engine.write_text(f'#!/bin/sh\necho "$1" >> {commands}\nexec {args.engine} "$@"\n')
        engine.chmod(0o755)
        self.restart_with_catalog(json.loads(Path(args.catalog).read_text()), str(engine))
        self.graph['vm'] = {
            'version': 1, 'kind': 'worker',
            'entrypoint': {'path': '/nix/store/' + '0' * 32 + '-x/bin/x', 'args': []},
            'packages': [], 'vcpu': 1, 'memMiB': 512, 'diskMiB': 0, 'deadlineS': 600,
            'network': 'none', 'roles': [], 'workspace': False,
        }
        graph, run = self.push(), str(uuid.uuid4())
        stored = f'/graphs/{graph}/runs', {'id': run, 'inputs': {'generator.value': 2}}
        inline = '/runs', {'graph': self.graph, 'inputs': {'generator.value': 2}, 'packages': self.pins()}
        for uses, (path, body) in enumerate((stored, inline), 1):
            with self.subTest(path=path):
                status, reply = self.request('POST', path, body)
                self.assertEqual(status, 200, reply)
                record = self.wait_run(reply['id'])
                self.assertEqual((record['status'], record['outputs']), ('failed', []))
                self.assertIn('exit status: 120', record['error'])
                self.assertIn('[rhysis-shell] error: unsupported runtime "vm"', record['error'])
                _, events = self.request('GET', f'/runs/{reply["id"]}/events')
                self.assertNotIn('data: ', events)
                self.assertEqual([use[1:] for use in self.shell_uses()], [('vm', 'run')] * uses)
        # Repeating the request finds the refused run instead of trying again.
        before = self.request('GET', '/runs/' + run)
        self.assertEqual(self.request('POST', *stored), (200, {'id': run, 'link': f'/runs/{run}/view'}))
        status, reply = self.request('POST', stored[0], {'id': run, 'inputs': {'generator.value': 3}})
        self.assertEqual((status, reply['errors'][0]['error']), (409, 'run-id-conflict'))
        self.assertEqual(self.request('GET', '/runs/' + run), before)
        self.assertEqual(len(self.shell_uses()), 2)
        self.assertEqual(set(commands.read_text().split()), {'check'})

    def test_a_missing_shell_is_named_in_the_failed_run(self):
        self.shell.unlink()
        _, reply = self.request('POST', f'/graphs/{self.push()}/runs', {'inputs': {'generator.value': 2}})
        record = self.wait_run(reply['id'])
        self.assertEqual(record['status'], 'failed')
        self.assertIn(f'cannot start \\"{self.shell}\\"', record['error'])

    def test_direct_run_rejects_bad_pins_before_persistence(self):
        pins = self.pins()
        exe = json.loads(Path(args.catalog).read_text())['square']['executable']
        def with_square(path):
            return {**pins, 'square': {'storePath': path}}
        extra = {**pins, 'missing': {'storePath': '/nix/store/' + 'a' * 32 + '-missing'}}
        missing = dict(pins); del missing['square']
        pinned = copy.deepcopy(self.graph)
        pinned['nodes']['square']['package'] = {'name': 'square', 'hash': 'x'}
        cases = [
            ({'packages': missing}, 'invalid-package-pin'),
            ({'packages': extra}, 'invalid-package-pin'),
            ({'packages': with_square('/nix/store/' + 'a' * 32 + '-square')}, 'invalid-package-pin'),
            ({'packages': with_square(exe)}, 'invalid-package-pin'),
            ({'packages': with_square(pins['square']['storePath'] + '/')}, 'invalid-package-pin'),
            ({'packages': with_square(str(self.root / 'square'))}, 'invalid-package-pin'),
            ({'packages': with_square('/nix/store/../../etc')}, 'invalid-package-pin'),
            ({'graph': pinned}, 'package-hash-mismatch'),
            ({'graph': {'nodes': []}}, 'invalid-document'),
            ({'inputs': {'no.port': 1}}, 'unknown-port'),
            ({'inputs': {'generator.value': 'bad'}}, 'invalid-input'),
        ]
        for change, kind in cases:
            body = {'graph': self.graph, 'inputs': {'generator.value': 2}, 'packages': pins, **change}
            status, response = self.request('POST', '/runs', body)
            self.assertEqual(status, 422, (change, response))
            self.assertEqual(response['errors'][0]['error'], kind, change)
        for body in ({'graph': self.graph, 'packages': pins, 'executable': '/bin/sh'},
                     {'graph': self.graph, 'packages': {k: {**v, 'source': '.'} for k, v in pins.items()}},
                     {'graph': self.graph}):
            self.assertEqual(self.request('POST', '/runs', body)[0], 422, body)
        self.assertEqual(list((self.root/'state/graphs').iterdir()), [])
        self.assertEqual(list((self.root/'state/runs').iterdir()), [])
        self.assertEqual(list((self.root/'state').glob('check-*')), [])

    def test_direct_run_keeps_the_approved_catalog(self):
        catalog = json.loads(Path(args.catalog).read_text())
        self.restart_with_catalog(catalog)
        catalog['generator']['executable'] = '/nonexistent'
        (self.root / 'catalog.json').write_text(json.dumps(catalog))
        status, run = self.request('POST', '/runs', {
            'graph': self.graph, 'inputs': {'generator.value': 2}, 'packages': self.pins()})
        self.assertEqual(status, 200, run)
        self.assertEqual(self.wait_run(run['id'])['status'], 'ok')

    def test_direct_run_rejects_local_catalog_executable(self):
        pins = self.pins()
        catalog = json.loads(Path(args.catalog).read_text())
        source = self.root / 'local-source'
        source.write_text(f'#!{sys.executable}\nimport sys\nsys.stdin.read()\n')
        source.chmod(0o755)
        catalog['generator']['executable'] = str(source)
        self.restart_with_catalog(catalog)
        for path in (pins['generator']['storePath'], str(source), str(self.root)):
            status, response = self.request('POST', '/runs', {
                'graph': self.graph, 'inputs': {'generator.value': 2},
                'packages': {**pins, 'generator': {'storePath': path}}})
            self.assertEqual(status, 422, response)
            self.assertEqual(response['errors'][0]['error'], 'invalid-package-pin')
        self.assertEqual(list((self.root/'state/runs').iterdir()), [])

    def test_failed_engine_has_failed_metadata_and_terminal_event(self):
        catalog=json.loads(Path(args.catalog).read_text())
        source=self.root/'fail-source'
        source.write_text(f'#!{sys.executable}\nimport sys\nsys.stdin.read()\nprint("failed source",file=sys.stderr)\nsys.exit(7)\n')
        source.chmod(0o755)
        catalog['generator']['executable']=str(source)
        self.restart_with_catalog(catalog)
        graph=self.push()
        status,run=self.request('POST',f'/graphs/{graph}/runs',{'inputs':{'generator.value':2}})
        self.assertEqual(status,200,run)
        record=self.wait_run(run['id'])
        self.assertEqual(record['status'],'failed')
        self.assertTrue(record['error'])
        _,text=self.request('GET',f'/runs/{run["id"]}/events')
        events=[json.loads(line[6:]) for line in text.splitlines() if line.startswith('data: ')]
        self.assertEqual(events[-1]['status'],'failed')
        node=next(e for e in events if e['type']=='node.finished')
        self.assertEqual(node['exit_code'],7)
        self.assertTrue(node['error'])


    def test_repeated_keys_are_refused_before_anything_is_stored(self):
        # Written as text, because a dict cannot hold the repeats.
        stored = self.push()
        catalog = json.loads(Path(args.catalog).read_text())
        packages = json.dumps({node['package']: {'storePath': '/'.join(
            catalog[node['package']]['executable'].split('/')[:4])} for node in self.graph['nodes'].values()})
        files = lambda: sorted(p for p in (self.root / 'state').rglob('*'))
        before = files()
        graph, square = json.dumps(self.graph), '"square": {"package": "square"}'
        self.assertIn(square, graph)
        node = graph.replace(square, f'{square}, {square}')
        # serde_json would parse this string as the document.
        raw = '$serde_json::private::RawValue'
        hidden = json.dumps({raw: node})
        good, twice = '{"generator.value": 2}', '{"generator.value": 1, "generator.value": 2}'
        run = '/graphs/' + stored + '/runs'
        name = str(uuid.uuid4())
        for route, body, message in (
            ('/graphs', node, '$.nodes.square: duplicate key'),
            ('/graphs', f'{{"graph": {node}}}', '$.graph.nodes.square: duplicate key'),
            ('/graphs', f'{{"graph": {graph}, "graph": {graph}}}', '$.graph: duplicate key'),
            ('/graphs', hidden, f'$["{raw}"]: reserved key'),
            ('/runs', f'{{"graph": {node}, "inputs": {good}, "packages": {packages}}}',
             '$.graph.nodes.square: duplicate key'),
            ('/runs', f'{{"graph": {graph}, "inputs": {twice}, "packages": {packages}}}',
             '$.inputs["generator.value"]: duplicate key'),
            (run, f'{{"id": "{name}", "inputs": {twice}}}', '$.inputs["generator.value"]: duplicate key'),
            (run, f'{{"inputs": {{"generator.record": {{"a": [{{"b": 1, "b": 2}}]}}}}}}',
             '$.inputs["generator.record"].a[0].b: duplicate key'),
        ):
            with self.subTest(route=route, message=message):
                self.assertEqual(self.request('POST', route, body),
                                 (422, {'errors': [{'error': 'invalid-document', 'message': message}]}))
        self.assertEqual(files(), before)
        self.assertFalse(self.shell_uses())


@unittest.skipUnless(args.fixtures, 'requires Nix fixture graphs')
class RestrictedClient(ServerClient):
    def rotate(self):
        self.password = secrets.token_hex(32)
        pair = ('operator:' + self.password).encode()
        self.headers = {'Authorization': 'Basic ' + base64.b64encode(pair).decode(),
                        'Content-Type': 'application/json', 'X-Rhysis-Client': '1'}
        self.verifier.write_text(hashlib.sha256(pair).hexdigest())

    def request(self, method, path, body=None, headers=None):
        return super().request(method, path, body, self.headers if headers is None else headers)

    def approval(self, ref, fixture):
        path = args.fixtures / fixture
        encoded = json.dumps(json.loads(path.read_text()), sort_keys=True, separators=(',', ':'))
        return {'ref': ref, 'id': hashlib.sha256(encoded.encode()).hexdigest(), 'path': str(path)}

    def approve(self, fixture):
        approval = self.approval('demo', fixture)
        self.deployment['graphs'] = [approval]
        self.config.write_text(json.dumps(self.deployment))
        return f'/graphs/{approval["id"]}/runs'

    def start(self):
        if '--restricted' not in self.command:
            self.config = self.root / 'deployment.json'
            self.command += ['--restricted', str(self.config)]
            self.env['CREDENTIALS_DIRECTORY'] = str(self.root / 'credentials')
            self.verifier = Path(self.env['CREDENTIALS_DIRECTORY']) / 'rhysis-verifier'
            self.verifier.parent.mkdir()
            self.rotate()
            policy = self.root / 'policy.json'
            policy.write_text(json.dumps({'version': 1, 'roles': {}, 'triggers': {'local': {
                'kind': 'api', 'senders': ['operator'], 'graphs': ['demo'], 'roles': [],
                'limits': {'vcpu': 1, 'memMiB': 512, 'diskMiB': 64, 'deadlineS': 1, 'maxVms': 0}
            }}}))
            self.deployment = {'operator': 'operator', 'trigger': 'local', 'policy': str(policy)}
            self.route = self.approve('a')
            script = self.shell.read_text().replace('with open(', """assert 'CREDENTIALS_DIRECTORY' not in os.environ
assert 'RHYSIS_ROOT' not in os.environ
with open(""")
            self.shell.write_text(script)
        super().start()


class Restricted(RestrictedClient):
    def test_route_boundary(self):
        for path in ['/', '/assets/test.js', '/catalog', '/catalog/x', '/graphs/x/view',
                     '/runs/x/view', '/runs/x', '/runs/x/events', self.route[:-5]]:
            self.assertEqual(self.request('GET', path, headers={})[0], 401, path)
        self.assertEqual(self.request('GET', '/')[0], 200)
        for auth in ['Basic !!!', 'Bearer invalid', 'Basic ' + self.verifier.read_text()]:
            self.assertEqual(self.request('GET', '/', headers={'Authorization': auth})[0], 401)
        for path in ['/graphs', '/runs', self.route]:
            self.assertEqual(self.request('POST', path, {}, {})[0], 401)
        for path in ['/graphs', '/runs']:
            self.assertEqual(self.request('POST', path, {})[0], 403)
        browser = self.headers.copy()
        del browser['X-Rhysis-Client']
        for origin in [None, 'null', 'https://other.invalid']:
            headers = dict(browser, Origin=origin) if origin else browser
            self.assertEqual(self.request('POST', self.route, {}, headers)[0], 403)
        self.assertEqual(self.request('GET', '/', headers=dict(browser, Host='wrong'))[0], 421)
        self.assertFalse(self.shell_uses())
        browser['Origin'] = f'http://127.0.0.1:{self.port}'
        status, reply = self.request('POST', self.route, {}, browser)
        self.assertEqual(status, 200, reply)
        self.assertEqual(self.wait_run(reply['id'])['status'], 'ok')
        for file in [self.root / 'server.log', self.shell_log, *(self.root / 'state').rglob('*')]:
            if file.is_file():
                for value in (self.password, self.headers['Authorization'], self.verifier.read_text()):
                    self.assertNotIn(value.encode(), file.read_bytes())

    def test_launch_uses_store_artifact_even_if_history_changes_after_check(self):
        # The shell runs after the check. Replace the writable copy at that boundary.
        entry = self.deployment['graphs'][0]
        artifact = args.fixtures / 'a'
        self.assertFalse(artifact.stat().st_mode & 0o222)
        history = self.root / 'state/graphs' / (entry['id'] + '.json')
        script = self.shell.read_text().replace('os.execv(', f"""import pathlib
assert sys.argv[7] == {str(artifact)!r}
pathlib.Path({str(history)!r}).write_bytes(pathlib.Path({str(args.fixtures / 'b')!r}).read_bytes())
os.execv(""")
        self.shell.write_text(script)
        status, reply = self.request('POST', self.route, {'inputs': {'a.value': 3}})
        self.assertEqual(status, 200, reply)
        result = self.wait_run(reply['id'])
        self.assertEqual(result['status'], 'ok', result)
        self.assertEqual(history.read_bytes(), (args.fixtures / 'b').read_bytes())

    def test_restart_closes_live_events(self):
        self.shell.write_text(f'#!{sys.executable}\nimport time\ntime.sleep(30)\n')
        status, reply = self.request('POST', self.route, {})
        self.assertEqual(status, 200, reply)
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        self.addCleanup(conn.close)
        conn.request('GET', '/runs/' + reply['id'] + '/events', headers=self.headers)
        response = conn.getresponse()
        self.assertEqual(response.status, 200)
        self.stop()
        with self.assertRaises((http.client.IncompleteRead, ConnectionResetError)):
            response.read()
        deadline = time.monotonic() + 5
        while not (self.root / 'state/runs' / reply['id'] / 'stopped').exists():
            self.assertLess(time.monotonic(), deadline)
            time.sleep(.02)

    def test_lost_reply_rotation_and_follow_up(self):
        run = str(uuid.uuid4())
        body = {'id': run, 'inputs': {'a.value': 3}}
        old = self.headers
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=10)
        conn.request('POST', self.route, json.dumps(body), old)
        # Discard the response once the durable run is observable.
        try:
            deadline = time.monotonic() + 10
            while not (self.root / 'state/runs' / run).exists():
                self.assertLess(time.monotonic(), deadline)
                time.sleep(.02)
        finally:
            conn.close()
        record = self.wait_run(run)
        self.assertEqual(record['status'], 'ok', record)
        self.stop()
        self.rotate()
        new = self.approve('b')
        self.start()
        self.assertEqual(self.request('POST', self.route, body, old)[0], 401)
        for suffix in ['', '/events', '/view']:
            path = '/runs/' + run + suffix
            self.assertEqual(self.request('GET', path, headers=old)[0], 401)
            self.assertEqual(self.request('GET', path)[0], 200)
        self.assertEqual(self.request('POST', self.route, body)[1]['id'], run)
        self.assertEqual(self.request('POST', new, body)[0], 409)
        self.assertEqual(self.request('POST', self.route, {'id': run})[0], 409)
        self.assertEqual(self.request('POST', self.route, {})[0], 403)
        self.assertEqual(len(self.shell_uses()), 1)
        status, reply = self.request('POST', new, {})
        self.assertEqual(status, 200, reply)
        self.assertEqual(self.wait_run(reply['id'])['status'], 'ok')

    def test_policy_is_independent_of_version_approval(self):
        self.stop()
        policy = Path(self.deployment['policy'])
        original = json.loads(policy.read_text())
        for field, value in [('kind', 'matrix'), ('graphs', ['other']), ('senders', ['other'])]:
            changed = copy.deepcopy(original)
            changed['triggers']['local'][field] = value
            policy.write_text(json.dumps(changed))
            self.start()
            self.assertEqual(self.request('POST', self.route, {})[0], 403)
            self.stop()
        self.assertFalse(self.shell_uses())

    def test_withdrawn_policy_allows_only_history(self):
        body = {'id': str(uuid.uuid4())}
        status, original = self.request('POST', self.route, body)
        self.assertEqual(status, 200, original)
        self.assertEqual(self.wait_run(body['id'])['status'], 'ok')
        self.stop()
        Path(self.deployment['policy']).write_text('{"version":1,"roles":{},"triggers":{}}')
        self.start()
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            replies = list(pool.map(lambda data: self.request('POST', self.route, data),
                                    [body, {}, body, {}]))
        self.assertEqual(replies[::2], [(200, original)] * 2)
        self.assertEqual([status for status, _ in replies[1::2]], [403, 403])
        self.assertEqual(len(self.shell_uses()), 1)

    def test_startup_refusals(self):
        self.stop()

        def refused(command):
            result = subprocess.run(command, env=self.env, capture_output=True, timeout=5)
            self.assertNotEqual(result.returncode, 0)
            self.assertNotIn(self.password.encode(), result.stderr)

        refused(self.command[:-2])
        refused(self.command + ['--listen', '0.0.0.0:3000'])
        overlay = self.root / 'catalog.json'
        overlay.write_bytes(Path(args.catalog).read_bytes())
        refused(self.command + ['--catalog', str(overlay)])
        for fixture in ['vm', 'node-vm', 'unpinned', 'repeated-node']:
            self.approve(fixture)
            refused(self.command)
        self.approve('a')
        self.deployment['graphs'][0]['path'] = str(args.fixtures / 'b')
        self.config.write_text(json.dumps(self.deployment))
        refused(self.command)
        self.deployment['operator'] = 'another'
        self.approve('a')
        refused(self.command)
        self.deployment['operator'] = 'operator'
        self.approve('a')
        refused(self.command + ['--state-dir', str(self.root / 'ui')])
        self.verifier.write_text('broken')
        refused(self.command)
        self.verifier.unlink()
        refused(self.command)
        self.assertFalse(self.shell_uses())


@unittest.skipUnless(sys.platform == 'linux', 'requires Linux child subreaper')
class ManagedChildren(RestrictedClient):
    DENIED = (401, 403, 404)
    REFUSED = (400, 403, 404, 409, 422)
    BUSY = (409, 429, 503)

    def setUp(self):
        super().setUp()
        self.stop()
        self.command[self.command.index('--catalog') + 1] = str(args.fixtures / 'catalog.json')
        names = ['parent', 'child', 'other']
        graphs = [self.approval(name, name) for name in names]
        self.parent, self.child, self.other = [graph['id'] for graph in graphs]
        self.deployment.update(graphs=graphs, children={self.parent: [self.child]})
        self.config.write_text(json.dumps(self.deployment))
        path = Path(self.deployment['policy'])
        policy = json.loads(path.read_text())
        policy['triggers']['local']['graphs'] = names
        policy['triggers']['local']['limits']['deadlineS'] = 60
        path.write_text(json.dumps(policy))
        self.start()

    def launch(self, graph, body, token=None):
        return self.request('POST', f'/graphs/{graph}/runs', body, token and self.bearer(token))

    def bearer(self, token):
        return {**self.headers, 'Authorization': 'Bearer ' + token}

    def job(self, name='job'):
        """Start a parent that waits for the file `start` before it does anything."""
        folder = self.root / name
        folder.mkdir()
        child = {'id': str(uuid.uuid4()),
                 'inputs': {'child.value': {'folder': str(folder), 'answer': name}}}
        body = {'id': str(uuid.uuid4()), 'inputs': {'parent.value': {
            'folder': str(folder), 'graph': self.child, 'run': child['id'], 'inputs': child['inputs']}}}
        status, reply = self.launch(self.parent, body)
        self.assertEqual(status, 200, reply)
        return folder, body, child

    def evidence(self, path, count=1):
        """What each launch of a fixture node logged, once there are `count`."""
        deadline = time.monotonic() + 10
        while True:
            text = path.read_text() if path.exists() else ''
            if text.count('\n') >= count:
                launches = [json.loads(line) for line in text.splitlines()]
                self.assertEqual(len(launches), count)
                return launches
            self.assertLess(time.monotonic(), deadline, f'{path} never had {count} launches')
            time.sleep(.01)

    def attempt(self, folder, body, count=1):
        """The newest parent attempt and its token."""
        attempt = self.evidence(folder / 'parent.jsonl', count)[-1]
        self.assertEqual(attempt['env']['RHYSIS_JOB_ID'], body['id'])
        self.assertEqual(attempt['env']['RHYSIS_SERVER'], f'http://127.0.0.1:{self.port}')
        path = Path(attempt['env']['RHYSIS_TOKEN_FILE'])
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        token = path.read_text().strip()
        self.assertTrue(token)
        self.assertNotIn(token, json.dumps(attempt))
        return attempt, token

    def kill_parent(self, attempt, body):
        os.kill(attempt['engine'], signal.SIGKILL)
        self.assertEqual(self.wait_run(body['id'])['status'], 'failed')

    def resume(self, body):
        return {'id': str(uuid.uuid4()), 'inputs': body['inputs'], 'resume': body['id']}

    def assert_denied(self, token, child):
        run = '/runs/' + child['id']
        self.assertIn(self.launch(self.child, child, token)[0], self.DENIED)
        for path in (run, run + '/events'):
            self.assertIn(self.request('GET', path, headers=self.bearer(token))[0], self.DENIED)

    def assert_token_gone(self, attempt, token, child):
        """Call this once every run ended, as it reads all files of the test."""
        self.assert_denied(token, child)
        path = Path(attempt['env']['RHYSIS_TOKEN_FILE'])
        deadline = time.monotonic() + 5
        while path.exists():
            self.assertLess(time.monotonic(), deadline, 'the token file outlived its attempt')
            time.sleep(.01)
        for file in self.root.rglob('*'):
            if file.is_file():
                self.assertNotIn(token.encode(), file.read_bytes(), file)

    def assert_returned(self, parent, child):
        """The parent ended with the output of its child as its own output."""
        record, result = self.wait_run(parent['id']), self.wait_run(child['id'])
        self.assertEqual((record['status'], result['status']), ('ok', 'ok'), record)
        self.assertEqual(record['outputs'][0]['port'], 'parent.value')
        self.assertIn(result['outputs'], record['outputs'][0].values())
        self.assertIn(child['inputs']['child.value']['answer'], json.dumps(result['outputs']))

    def wait_until(self, ready, message):
        deadline = time.monotonic() + 10
        while not ready():
            self.assertLess(time.monotonic(), deadline, message)
            time.sleep(.01)

    def gate_checks(self, fixture):
        """Hold the launches of a fixture in their check while the returned file exists."""
        self.stop()
        gate, hold = self.root / 'check-gate', self.root / 'hold'
        gate.write_text(f"""#!{sys.executable}
import os, sys, time
from pathlib import Path
hold = Path({str(hold)!r})
if (sys.argv[1] == 'check' and sys.argv[2] == {str(args.fixtures / fixture)!r}
        and '--inputs' in sys.argv and hold.exists()):
    hold.with_name('checking').touch()
    for _ in range(1000):
        if not hold.exists():
            break
        time.sleep(.01)
    else:
        sys.exit(1)
os.execv({args.engine!r}, [{args.engine!r}, *sys.argv[1:]])
""")
        gate.chmod(0o700)
        self.command[self.command.index('--engine') + 1] = str(gate)
        self.start()
        return hold

    def running_job(self, name='job'):
        """A job whose child waits for `release`, what both launches logged, and the token."""
        folder, body, child = self.job(name)
        attempt, token = self.attempt(folder, body)
        (folder / 'start').touch()
        [launch] = self.evidence(folder / 'child.jsonl')
        for run in (attempt, launch):
            self.addCleanup(self.kill_if_alive, run['engine'])
            self.addCleanup(self.kill_if_alive, run['pid'])
        return folder, body, child, attempt, launch, token

    def cancellation(self, body, method='GET'):
        """Ask for the cancellation of a job, or request it with POST."""
        path = f'/jobs/{body["id"]}' + ('/cancel' if method == 'POST' else '')
        status, reply = self.request(method, path)
        self.assertIsInstance(reply, dict, (status, reply))
        self.assertEqual(reply, {'job': body['id'], 'status': reply.get('status')}, status)
        return status, reply['status']

    def assert_cancelled(self, body, stopped, launches):
        """The job settles with no process left, `stopped` runs failed and no way to go on."""
        uses = self.shell_uses()
        self.wait_until(lambda: self.cancellation(body)[1] != 'stopping', 'the job never settled')
        for launch in launches:
            for pid in (launch['engine'], launch['pid']):
                with self.assertRaises(ProcessLookupError):
                    os.kill(pid, 0)
        self.assertEqual(self.cancellation(body), (200, 'cancelled'))
        for run in stopped:
            _, record = self.request('GET', '/runs/' + run['id'])
            self.assertEqual((record['status'], record['outputs']), ('failed', []), record)
            self.assertTrue(record['error'].startswith('operator requested job cancellation'), record)
        for _ in range(2):
            self.assertEqual(self.cancellation(body, 'POST'), (200, 'cancelled'))
        again = self.resume(body)
        status, reply = self.launch(self.parent, again)
        self.assertEqual((status, reply['errors'][0]['error']), (409, 'job-cancelled'))
        self.assertEqual(self.request('GET', '/runs/' + again['id'])[0], 404)
        status, reply = self.launch(self.parent, body)
        self.assertEqual((status, reply['id']), (200, body['id']))
        self.assertEqual(self.shell_uses(), uses)

    def test_lost_replies_start_one_child_and_return_its_output(self):
        folder, body, child = self.job()
        attempt, token = self.attempt(folder, body)
        (folder / 'start').touch()
        [launch] = self.evidence(folder / 'child.jsonl')
        self.assertFalse({'RHYSIS_TOKEN_FILE', 'RHYSIS_JOB_ID', 'RHYSIS_SERVER'} & launch['env'].keys())
        self.assertNotIn(token, json.dumps(launch))
        # The waiting parent leaves room for its child.
        for run in (body, child):
            self.assertEqual(self.request('GET', '/runs/' + run['id'])[1]['status'], 'running')
        (folder / 'release').touch()
        self.assert_returned(body, child)
        _, events = self.request('GET', f'/runs/{body["id"]}/events')
        for kind in ('run.started', 'run.finished'):
            self.assertIn('child-event ' + kind, events)
        self.assertEqual(self.launch(self.parent, body)[1]['id'], body['id'])
        self.evidence(folder / 'child.jsonl')
        self.assertEqual(len(self.shell_uses()), 2)
        self.assert_token_gone(attempt, token, child)

    def test_token_reaches_only_the_children_of_its_job(self):
        folder, body, child = self.job()
        folder2, body2, child2 = self.job('job2')
        attempt, token = self.attempt(folder, body)
        attempt2, token2 = self.attempt(folder2, body2)
        self.assertNotEqual(token, token2)

        for graph in (self.other, self.parent):
            self.assertIn(self.launch(graph, child, token)[0], self.DENIED)
        self.assertIn(self.launch(self.child, {'inputs': child['inputs']}, token)[0], self.REFUSED)
        self.assertIn(self.launch(self.child, {**child, 'resume': body['id']}, token)[0], self.REFUSED)
        # Naming a real parent is no authority.
        self.assert_denied('0' * len(token), {**child, 'parent': body['id']})
        headers = self.bearer(token)
        for path in ('/', '/catalog', '/graphs/' + self.child, '/runs/' + body['id'],
                     f'/runs/{body["id"]}/events', f'/runs/{child["id"]}/view', '/runs/' + child['id']):
            self.assertIn(self.request('GET', path, headers=headers)[0], self.DENIED, path)
        for path in ('/graphs', '/runs'):
            self.assertIn(self.request('POST', path, {}, headers)[0], self.DENIED, path)
        del headers['X-Rhysis-Client']
        route = f'/graphs/{self.child}/runs'
        self.assertIn(self.request('POST', route, child, headers)[0], self.DENIED)
        self.assertEqual(len(self.shell_uses()), 2)

        status, reply = self.launch(self.child, child, token)
        self.assertEqual((status, reply['id']), (200, child['id']))
        self.assertEqual(self.launch(self.child, child, token), (200, reply))
        changed = copy.deepcopy(child)
        changed['inputs']['child.value']['answer'] = 'changed'
        self.assertEqual(self.launch(self.child, changed, token)[0], 409)
        fresh = {**child, 'id': str(uuid.uuid4())}
        self.assertIn(self.launch(self.child, fresh, token)[0], self.BUSY)
        self.assertEqual(self.request('GET', '/runs/' + fresh['id'])[0], 404)
        # The other job can neither see nor adopt this child.
        run = '/runs/' + child['id']
        for path in (run, run + '/events'):
            self.assertIn(self.request('GET', path, headers=self.bearer(token2))[0], self.DENIED)
        foreign = self.launch(self.child, child, token2)
        self.assertIn(foreign[0], (*self.DENIED, 409))
        self.assertEqual(self.launch(self.child, changed, token2), foreign)

        for path in (folder, folder2):
            (path / 'start').touch()
            (path / 'release').touch()
        self.assert_returned(body, child)
        self.assert_returned(body2, child2)
        self.assertEqual(len(self.shell_uses()), 4)
        self.assert_token_gone(attempt, token, child)
        self.assert_token_gone(attempt2, token2, child2)

    def test_replacement_parent_reattaches_to_a_running_child(self):
        folder, body, child = self.job()
        attempt, token = self.attempt(folder, body)
        (folder / 'start').touch()
        [launch] = self.evidence(folder / 'child.jsonl')
        again = self.resume(body)
        self.assertIn(self.launch(self.parent, again)[0], self.REFUSED, 'the parent is still active')
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        self.addCleanup(conn.close)
        conn.request('GET', f'/runs/{child["id"]}/events', headers=self.bearer(token))
        stream = conn.getresponse()
        self.assertEqual(stream.status, 200)
        self.kill_parent(attempt, body)
        stream.read()  # The old stream must end even though the child is still alive.
        os.kill(launch['pid'], 0)
        self.assertEqual(self.request('GET', '/runs/' + child['id'])[1]['status'], 'running')
        self.assert_denied(token, child)

        changed = copy.deepcopy(again)
        changed['inputs']['parent.value']['run'] = str(uuid.uuid4())
        for graph, refused in ((self.parent, {**again, 'resume': str(uuid.uuid4())}),
                               (self.parent, {**again, 'resume': child['id']}),
                               (self.parent, changed),
                               (self.child, {**child, 'id': again['id'], 'resume': body['id']})):
            self.assertIn(self.launch(graph, refused)[0], self.REFUSED, refused)
        self.assertEqual(len(self.shell_uses()), 2)

        status, reply = self.launch(self.parent, again)
        self.assertEqual((status, reply['id']), (200, again['id']))
        attempt2, token2 = self.attempt(folder, body, 2)
        self.assertNotEqual(token, token2)
        self.assertEqual(self.launch(self.parent, again), (200, reply))
        self.assertEqual(self.launch(self.parent, body)[1]['id'], body['id'])
        self.assert_denied(token, child)
        (folder / 'release').touch()
        self.assert_returned(again, child)
        self.assertEqual(self.evidence(folder / 'child.jsonl'), [launch])
        self.assertEqual(len(self.shell_uses()), 3)
        self.assert_token_gone(attempt, token, child)
        self.assert_token_gone(attempt2, token2, child)

    def test_replacement_parent_reads_a_completed_child_after_restart(self):
        folder, body, child = self.job()
        attempt, token = self.attempt(folder, body)
        (folder / 'start').touch()
        self.evidence(folder / 'child.jsonl')
        self.kill_parent(attempt, body)
        (folder / 'release').touch()
        result = self.wait_run(child['id'])
        self.assertEqual(result['status'], 'ok', result)
        self.stop()
        self.start()
        self.assert_denied(token, child)
        again = self.resume(body)
        self.assertEqual(self.launch(self.parent, again)[0], 200)
        self.assert_returned(again, child)
        self.assertEqual(self.wait_run(child['id']), result)
        self.evidence(folder / 'child.jsonl')
        self.assertEqual(len(self.shell_uses()), 3)

    def test_child_lost_with_the_server_is_not_started_again(self):
        folder, body, child = self.job()
        attempt, token = self.attempt(folder, body)
        (folder / 'start').touch()
        [launch] = self.evidence(folder / 'child.jsonl')
        supervisors = [self.supervisor([run['engine']]) for run in (attempt, launch)]
        self.process.kill()
        self.process.wait(timeout=5)
        deadline = time.monotonic() + 10
        while any(Path(f'/proc/{pid}/fd/0').exists() for pid in supervisors):
            self.assertLess(time.monotonic(), deadline, 'cleanup never finished')
            time.sleep(.01)
        self.start()
        for run in (body, child):
            record = self.wait_run(run['id'])
            self.assertEqual(record['status'], 'failed')
            self.assertIn('External effects are unknown', record['error'])
        self.assertEqual(len(self.shell_uses()), 2, 'a restart must not resume by itself')
        self.assert_denied(token, child)
        again = self.resume(body)
        self.assertEqual(self.launch(self.parent, again)[0], 200)
        record = self.wait_run(again['id'])
        self.assertEqual((record['status'], record['outputs']), ('failed', []))
        self.assertEqual(self.evidence(folder / 'child.jsonl'), [launch])
        self.assertEqual(len(self.shell_uses()), 3)

    def test_only_one_concurrent_child_claim_wins(self):
        folder, body, child = self.job()
        attempt, token = self.attempt(folder, body)
        other = {**child, 'id': str(uuid.uuid4())}
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            replies = list(pool.map(lambda req: self.launch(self.child, req, token), (child, other)))
        self.assertEqual(sorted(status for status, _ in replies), [200, 409])
        self.evidence(folder / 'child.jsonl')
        (folder / 'release').touch()
        winner = next(reply['id'] for status, reply in replies if status == 200)
        self.assertEqual(self.wait_run(winner)['status'], 'ok')
        self.kill_parent(attempt, body)
        self.assertEqual(len(self.shell_uses()), 2)

    def test_failed_child_record_write_reports_uncertainty(self):
        folder, body, child = self.job()
        attempt, token = self.attempt(folder, body)
        self.assertEqual(self.launch(self.child, child, token)[0], 200)
        self.evidence(folder / 'child.jsonl')
        run = '/runs/' + child['id']
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        self.addCleanup(conn.close)
        conn.request('GET', run + '/events', headers=self.bearer(token))
        stream = conn.getresponse()
        self.assertEqual(stream.status, 200)
        # Keep the engine's open descriptors but force the final rename to fail.
        record = self.root / 'state/runs' / child['id'] / 'run.json'
        record.rename(record.with_suffix('.saved'))
        self.assertNotEqual(self.launch(self.child, child, token)[0], 200)
        record.mkdir()
        (folder / 'release').touch()
        stream.read()
        record.rmdir()
        record.with_suffix('.saved').rename(record)
        self.assertEqual(self.request('GET', run, headers=self.bearer(token))[0], 503)
        self.assertEqual(self.launch(self.child, child, token)[0], 503)
        status, events = self.request('GET', run + '/events')
        self.assertEqual(status, 200)
        self.assertIn('run.started', events)
        self.assertEqual(len(self.shell_uses()), 2)
        self.assertIn(self.launch(self.child, {**child, 'id': str(uuid.uuid4())}, token)[0], self.BUSY)
        self.kill_parent(attempt, body)

    def test_uncertain_cleanup_blocks_a_replacement(self):
        folder, body, _ = self.job()
        attempt, _ = self.attempt(folder, body)
        for pid in (attempt['engine'], attempt['pid']):
            self.addCleanup(self.kill_if_alive, pid)
        supervisor = self.supervisor([attempt['engine']])
        os.kill(supervisor, signal.SIGKILL)
        deadline = time.monotonic() + 10
        while Path(f'/proc/{supervisor}').exists():
            self.assertLess(time.monotonic(), deadline, 'server never reaped the supervisor')
            time.sleep(.01)
        for _ in range(20):
            self.assertIn(self.launch(self.parent, self.resume(body))[0], (409, 503))
            time.sleep(.01)
        _, record = self.request('GET', '/runs/' + body['id'])
        self.assertNotIn(record['status'], ('ok', 'failed'))
        self.assertEqual(len(self.shell_uses()), 1)

    def test_a_delayed_request_cannot_outlive_its_attempt(self):
        # Pause after authentication and the initial decision, before commit.
        hold = self.gate_checks('child')
        folder, body, child = self.job()
        attempt, token = self.attempt(folder, body)
        late = {**child, 'id': str(uuid.uuid4())}
        hold.touch()
        with concurrent.futures.ThreadPoolExecutor(1) as pool:
            delayed = pool.submit(self.launch, self.child, late, token)
            self.wait_until((self.root / 'checking').exists, 'child validation never started')
            self.kill_parent(attempt, body)
            again = self.resume(body)
            self.assertEqual(self.launch(self.parent, again)[0], 200)
            self.attempt(folder, body, 2)
            hold.unlink()
            self.assertEqual(delayed.result()[0], 401)
        self.assertEqual(self.request('GET', '/runs/' + late['id'])[0], 404)
        (folder / 'start').touch()
        (folder / 'release').touch()
        self.assert_returned(again, child)
        self.evidence(folder / 'child.jsonl')

    def test_cancel_stops_every_process_of_a_job(self):
        # Each engine also gets a descendant that left its group and ignores signals.
        log, stubborn = self.root / 'stubborn.jsonl', self.root / 'stubborn.py'
        stubborn.write_text(f"""import json, os, signal, time
for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(number, signal.SIG_IGN)
with open({str(log)!r}, 'a') as log:
    log.write(json.dumps({{'engine': os.getppid(), 'pid': os.getpid()}}) + '\\n')
time.sleep(60)
""")
        self.shell.write_text(self.shell.read_text().replace('os.execv(', f"""import subprocess
subprocess.Popen([{sys.executable!r}, {str(stubborn)!r}], start_new_session=True,
                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
os.execv("""))
        _, body, child, attempt, launch, _ = self.running_job()
        extra = self.evidence(log, 2)
        for run in extra:
            self.addCleanup(self.kill_if_alive, run['pid'])
        self.assertEqual({run['engine'] for run in extra}, {attempt['engine'], launch['engine']})
        self.assertEqual(self.cancellation(body), (200, 'not-requested'))
        self.assertEqual(self.cancellation(body, 'POST'), (202, 'stopping'))
        self.assert_cancelled(body, [body, child], [attempt, launch, *extra])
        self.assertEqual((self.root / 'state/runs' / body['id'] / 'cancel').read_bytes(), b'')
        self.assertEqual(len(self.shell_uses()), 2)

    def test_cancel_leaves_other_jobs_alone(self):
        _, body, child, attempt, launch, _ = self.running_job()
        folder2, body2, child2, attempt2, launch2, _ = self.running_job('job2')
        self.assertEqual(self.cancellation(body, 'POST'), (202, 'stopping'))
        self.assert_cancelled(body, [body, child], [attempt, launch])
        self.assertEqual(self.cancellation(body2), (200, 'not-requested'))
        for run in (attempt2, launch2):
            os.kill(run['pid'], 0)
        (folder2 / 'release').touch()
        self.assert_returned(body2, child2)
        folder3, body3, child3, *_ = self.running_job('job3')
        (folder3 / 'release').touch()
        self.assert_returned(body3, child3)
        self.assertEqual(len(self.shell_uses()), 6)

    def test_cancel_refuses_a_child_launch_already_in_its_check(self):
        hold = self.gate_checks('child')
        folder, body, child = self.job()
        attempt, token = self.attempt(folder, body)
        hold.touch()
        with concurrent.futures.ThreadPoolExecutor(1) as pool:
            delayed = pool.submit(self.launch, self.child, child, token)
            self.wait_until((self.root / 'checking').exists, 'child validation never started')
            # Keep the attempt live so token revocation cannot mask a missing
            # cancellation check at commit.
            supervisor = self.supervisor([attempt['engine']])
            os.kill(supervisor, signal.SIGSTOP)
            try:
                self.wait_until(lambda: 'T (stopped)' in Path(f'/proc/{supervisor}/status').read_text(),
                                'supervisor still running')
                self.assertEqual(self.cancellation(body, 'POST'), (202, 'stopping'))
                hold.unlink()
                status, reply = delayed.result()
                self.assertEqual((status, reply['errors'][0]['error']), (409, 'job-cancelled'))
            finally:
                os.kill(supervisor, signal.SIGCONT)
            self.assert_cancelled(body, [body], [attempt])
        self.assertEqual(self.request('GET', '/runs/' + child['id'])[0], 404)
        self.assertEqual(len(self.shell_uses()), 1)

    def test_cancel_refuses_a_resume_already_in_its_check(self):
        hold = self.gate_checks('parent')
        folder, body, _ = self.job()
        attempt, _ = self.attempt(folder, body)
        self.kill_parent(attempt, body)
        late = self.resume(body)
        hold.touch()
        with concurrent.futures.ThreadPoolExecutor(1) as pool:
            delayed = pool.submit(self.launch, self.parent, late)
            self.wait_until((self.root / 'checking').exists, 'parent validation never started')
            self.assertEqual(self.cancellation(body, 'POST'), (200, 'cancelled'))
            hold.unlink()
            status, reply = delayed.result()
        self.assertEqual((status, reply['errors'][0]['error']), (409, 'job-cancelled'))
        self.assertEqual(self.request('GET', '/runs/' + late['id'])[0], 404)
        self.assert_cancelled(body, [], [attempt])
        self.assertEqual(len(self.shell_uses()), 1)

    def test_cancel_overrides_a_success_that_was_not_recorded_yet(self):
        folder, body, child, attempt, launch, _ = self.running_job()
        supervisor = self.supervisor([launch['engine']])
        os.kill(supervisor, signal.SIGSTOP)
        try:
            def state(pid):
                return Path(f'/proc/{pid}/status').read_text().split('State:\t')[1][0]
            self.wait_until(lambda: state(supervisor) == 'T', 'the supervisor never stopped')
            (folder / 'release').touch()
            self.wait_until(lambda: state(launch['engine']) == 'Z', 'the child never finished')
            self.assertEqual(self.cancellation(body, 'POST'), (202, 'stopping'))
        finally:
            os.kill(supervisor, signal.SIGCONT)
        self.assert_cancelled(body, [body, child], [attempt, launch])
        for name in ('outputs.jsonl', 'events.jsonl'):
            self.assertTrue((self.root / 'state/runs' / child['id'] / name).read_text(), name)

    def test_cancel_stops_a_child_that_outlived_its_parent(self):
        _, body, child, attempt, launch, _ = self.running_job()
        self.kill_parent(attempt, body)
        os.kill(launch['pid'], 0)
        ended = self.request('GET', '/runs/' + body['id'])
        self.assertEqual(self.cancellation(body, 'POST'), (202, 'stopping'))
        self.assert_cancelled(body, [child], [attempt, launch])
        self.assertEqual(self.request('GET', '/runs/' + body['id']), ended)

    def test_original_job_stops_the_replacement_parent(self):
        folder, body, child, attempt, launch, _ = self.running_job()
        self.kill_parent(attempt, body)
        again = self.resume(body)
        self.assertEqual(self.launch(self.parent, again)[0], 200)
        replacement, _ = self.attempt(folder, body, 2)
        self.assertEqual(self.cancellation(body, 'POST'), (202, 'stopping'))
        self.assert_cancelled(body, [again, child], [replacement, launch])
        self.assertEqual(len(self.shell_uses()), 3)

    def test_cancel_without_a_supervisor_stays_uncertain(self):
        folder, body, _ = self.job()
        attempt, _ = self.attempt(folder, body)
        for pid in (attempt['engine'], attempt['pid']):
            self.addCleanup(self.kill_if_alive, pid)
        supervisor = self.supervisor([attempt['engine']])
        os.kill(supervisor, signal.SIGKILL)
        self.wait_until(lambda: not Path(f'/proc/{supervisor}').exists(), 'server never reaped the supervisor')
        # The server may or may not have noticed the loss by now.
        self.assertIn(self.cancellation(body, 'POST'), ((202, 'stopping'), (503, 'uncertain')))
        self.wait_until(lambda: self.cancellation(body)[1] != 'stopping', 'the job never settled')
        for _ in range(20):
            self.assertEqual(self.cancellation(body), (200, 'uncertain'))
            self.assertEqual(self.cancellation(body, 'POST'), (503, 'uncertain'))
            self.assertIn(self.launch(self.parent, self.resume(body))[0], (409, 503))
        self.assertEqual(len(self.shell_uses()), 1)

    def test_cancel_survives_the_death_of_the_server(self):
        _, body, child, attempt, launch, _ = self.running_job()
        supervisors = [self.supervisor([run['engine']]) for run in (attempt, launch)]
        # Force the crash between a durable request and any cleanup.
        for pid in supervisors:
            os.kill(pid, signal.SIGSTOP)
        try:
            self.wait_until(lambda: all('T (stopped)' in Path(f'/proc/{pid}/status').read_text()
                                        for pid in supervisors), 'supervisors still running')
            self.assertEqual(self.cancellation(body, 'POST'), (202, 'stopping'))
            self.process.kill()
            self.process.wait(timeout=5)
        finally:
            for pid in supervisors:
                os.kill(pid, signal.SIGCONT)
        self.wait_until(lambda: not any(Path(f'/proc/{pid}/fd/0').exists() for pid in supervisors),
                        'cleanup never finished')
        self.start()
        self.assert_cancelled(body, [body, child], [attempt, launch])
        self.assertEqual(len(self.shell_uses()), 2)

    @unittest.skipUnless(sys.platform == 'linux' and len(MACHINE) == 32, 'requires a Linux machine ID')
    def test_cancel_survives_a_change_of_boot(self):
        _, body, child, attempt, launch, _ = self.running_job()
        self.assertEqual(self.cancellation(body, 'POST'), (202, 'stopping'))
        self.assert_cancelled(body, [body, child], [attempt, launch])
        self.stop()
        # Reconstruct a power loss before either run recorded its end.
        for run in (body, child):
            directory = self.root / 'state/runs' / run['id']
            (directory / 'stopped').unlink()
            path = directory / 'run.json'
            record = json.loads(path.read_text())
            record.update(status='running', error=None)
            path.write_text(json.dumps(record))
            (directory / 'boot.json').write_text(json.dumps({'machine': MACHINE, 'boot': str(uuid.uuid4())}))
        self.start()
        self.assert_cancelled(body, [body, child], [attempt, launch])
        self.assertEqual(len(self.shell_uses()), 2)

    def test_invalid_marker_cannot_acknowledge_cancellation(self):
        folder, body, _ = self.job()
        attempt, _ = self.attempt(folder, body)
        self.kill_parent(attempt, body)
        (self.root / 'state/runs' / body['id'] / 'cancel').symlink_to('missing')
        job = '/jobs/' + body['id']
        self.assertEqual(self.request('POST', job + '/cancel')[0], 500)
        self.assertEqual(self.request('GET', job)[0], 500)
        self.assertEqual(self.launch(self.parent, self.resume(body))[0], 500)
        self.assertEqual(len(self.shell_uses()), 1)

    def test_only_the_operator_cancels_and_only_whole_jobs(self):
        # Without a parent, a run of the child graph is an ordinary run.
        plain = self.root / 'plain'
        plain.mkdir()
        (plain / 'release').touch()
        ordinary = {'id': str(uuid.uuid4()),
                    'inputs': {'child.value': {'folder': str(plain), 'answer': 'plain'}}}
        self.assertEqual(self.launch(self.child, ordinary)[0], 200)
        self.assertEqual(self.wait_run(ordinary['id'])['status'], 'ok')
        folder, body, child, attempt, _, _ = self.running_job()
        self.kill_parent(attempt, body)
        again = self.resume(body)
        self.assertEqual(self.launch(self.parent, again)[0], 200)
        _, token = self.attempt(folder, body, 2)

        for run in (child['id'], again['id'], ordinary['id'], str(uuid.uuid4()), 'malformed'):
            self.assertEqual(self.request('GET', f'/jobs/{run}')[0], 404, run)
            self.assertEqual(self.request('POST', f'/jobs/{run}/cancel')[0], 404, run)
        job = f'/jobs/{body["id"]}'
        for method, path in (('GET', job), ('POST', job + '/cancel')):
            self.assertEqual(self.request(method, path, headers=self.bearer(token))[0], 403, path)
            self.assertEqual(self.request(method, path, headers={})[0], 401, path)
        headers = self.headers.copy()
        del headers['X-Rhysis-Client']
        self.assertEqual(self.request('POST', job + '/cancel', headers=headers)[0], 403)

        self.assertEqual(self.cancellation(body), (200, 'not-requested'))
        self.assertEqual(list((self.root / 'state').rglob('cancel')), [])
        (folder / 'release').touch()
        self.assert_returned(again, child)

    @unittest.skipIf(os.geteuid() == 0, 'root ignores the mode of a folder')
    def test_cancel_that_cannot_be_stored_changes_nothing(self):
        _, body, child, attempt, launch, _ = self.running_job()
        directory = self.root / 'state/runs' / body['id']
        mode = directory.stat().st_mode & 0o777
        directory.chmod(0o500)
        try:
            self.assertEqual(self.request('POST', f'/jobs/{body["id"]}/cancel')[0], 500)
            self.assertEqual(self.cancellation(body), (200, 'not-requested'))
            for run in (attempt, launch):
                os.kill(run['engine'], 0)
                os.kill(run['pid'], 0)
            for run in (body, child):
                self.assertEqual(self.request('GET', '/runs/' + run['id'])[1]['status'], 'running')
        finally:
            directory.chmod(mode)
        self.assertEqual(self.cancellation(body, 'POST'), (202, 'stopping'))
        self.assert_cancelled(body, [body, child], [attempt, launch])

    def test_duplicate_parent_is_refused_at_startup(self):
        self.stop()
        # Both entries are valid alone. Keeping the last would silently grant access.
        children = f'{{"{self.parent}": [], "{self.parent}": ["{self.child}"]}}'
        config = json.dumps(self.deployment)
        self.config.write_text(config.replace(json.dumps(self.deployment["children"]), children))
        result = subprocess.run(self.command, env=self.env, capture_output=True, text=True, timeout=5)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"$.children.{self.parent}: duplicate key", result.stderr)

    def test_invalid_children_are_refused_at_startup(self):
        self.stop()
        for children in ({'0' * 64: [self.child]}, {self.parent: ['0' * 64]},
                         {self.parent: [self.parent]},
                         {self.parent: [self.child], self.child: [self.other]}):
            with self.subTest(children=children):
                self.deployment['children'] = children
                self.config.write_text(json.dumps(self.deployment))
                result = subprocess.run(self.command, env=self.env, capture_output=True, timeout=5)
                self.assertNotEqual(result.returncode, 0)


if __name__ == '__main__':
    unittest.main()
