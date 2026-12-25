"""Exercise the server's real engine subprocess, storage and SSE resume path."""
import argparse
import concurrent.futures
import copy
import http.client
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--server', required=True)
parser.add_argument('--engine', required=True)
parser.add_argument('--catalog', required=True)
parser.add_argument('--parallel', required=True)
args, rest = parser.parse_known_args()
sys.argv = [sys.argv[0], *rest]

VM_SPEC = {'version': 1, 'kind': 'worker', 'packages': [], 'roles': [], 'network': 'none',
           'entrypoint': {'path': f'/nix/store/{"0" * 32}-x/bin/x', 'args': []},
           'vcpu': 1, 'memMiB': 512, 'diskMiB': 0, 'deadlineS': 60, 'workspace': False}
# serde_json reads an object with this key as the JSON text in its value.
RAW = '$serde_json::private::RawValue'
LIMITS = {'vcpu': 1, 'memMiB': 512, 'diskMiB': 64, 'deadlineS': 60, 'maxVms': 2}
# `wide` allows two VMs like VM_SPEC; `narrow` has too little memory for one.
POLICY = {'version': 1, 'roles': {}, 'triggers': {
    name: {'kind': 'api', 'senders': ['token'], 'graphs': ['demo'], 'roles': [], 'limits': limits}
    for name, limits in (('wide', LIMITS), ('narrow', {**LIMITS, 'memMiB': 256}))}}


class Server(unittest.TestCase):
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
        self.log = (self.root / 'server.log').open('w')
        self.addCleanup(self.log.close)
        self.process = subprocess.Popen([
            args.server, '--catalog', args.catalog, '--engine', args.engine,
            '--state-dir', str(self.root / 'state'), '--listen', f'127.0.0.1:{self.port}',
            '--ui', str(self.root / 'ui'),
        ], stdout=self.log, stderr=self.log, env={**os.environ, 'RHYSIS_ROOT': str(self.root / 'repo')})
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
        self.graph = json.loads(Path(args.parallel).read_text())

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

    def test_live_sse_starts_before_run_finishes(self):
        # Use a source that waits, so the test observes a live line before outputs exist.
        catalog = json.loads(Path(args.catalog).read_text())
        source = self.root/'slow-source'
        source.write_text(f'#!{sys.executable}\nimport sys,time\nsys.stdin.read()\ntime.sleep(1)\n')
        source.chmod(0o755)
        catalog['generator']['executable']=str(source)
        path=self.root/'catalog.json'; path.write_text(json.dumps(catalog))
        self.stop()
        self.process=subprocess.Popen([args.server,'--catalog',str(path),'--engine',args.engine,'--state-dir',str(self.root/'state'),'--listen',f'127.0.0.1:{self.port}','--ui',str(self.root/'ui')],stdout=self.log,stderr=self.log)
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

    def restart_with_catalog(self, catalog, *options):
        self.stop()
        path=self.root/'catalog.json';path.write_text(json.dumps(catalog))
        self.process=subprocess.Popen([args.server,'--catalog',str(path),'--engine',args.engine,
            '--state-dir',str(self.root/'state'),'--listen',f'127.0.0.1:{self.port}',
            '--ui',str(self.root/'ui'),*options],stdout=self.log,stderr=self.log)
        for _ in range(200):
            try:
                if self.request('GET','/catalog')[0]==200: return
            except OSError: pass
            time.sleep(.02)
        self.fail('server failed to restart')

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

    def write_policy(self, policy):
        path = self.root / 'policy.json'
        path.write_text(json.dumps(policy))
        return str(path)

    def with_vm(self, *asking):
        """The graph with a VM spec on each of ASKING: node names, or None for the graph."""
        graph = copy.deepcopy(self.graph)
        for node in asking:
            (graph if node is None else graph['nodes'][node])['vm'] = VM_SPEC
        return graph

    def test_policy_check_and_start_refuse_the_same_files(self):
        def server(*argv):
            result = subprocess.run([args.server, *argv], capture_output=True, text=True, timeout=10)
            return result.returncode, result.stdout, result.stderr
        path = self.write_policy(POLICY)
        self.assertEqual(server('policy', 'check', path), (0, f'{path}: policy OK\n', ''))
        for argv in ((), ('check',), ('check', path, path), ('test', path)):
            self.assertEqual(server('policy', *argv),
                             (1, '', 'usage: rhysis-server policy check FILE\n'))
        bad = copy.deepcopy(POLICY)
        bad['triggers']['wide']['limits']['vcpu'] = 33
        bad['triggers']['narrow']['roles'] = ['ghost']
        path = self.write_policy(bad)
        errors = (f'{path}: $.triggers.wide.limits.vcpu: 33 is out of range 1..=32\n'
                  f'{path}: $.triggers.narrow.roles[0]: role "ghost" is not defined in $.roles\n')
        missing = str(self.root / 'missing.json')
        state = self.root / 'refused'
        for file, expected in ((path, errors), (missing, f'{missing}: No such file')):
            for argv in (('policy', 'check', file),
                         ('--catalog', args.catalog, '--state-dir', str(state),
                          '--listen', '127.0.0.1:0', '--policy', file)):
                with self.subTest(argv=argv):
                    status, stdout, stderr = server(*argv)
                    self.assertEqual((status, stdout), (1, ''))
                    self.assertTrue(stderr.startswith(expected), stderr)
                    self.assertNotIn('listening', stderr)
        self.assertFalse(state.exists())

    def readiness(self, graph):
        """Push GRAPH; the readiness it gets then, and again when retrieved."""
        status, pushed = self.request('POST', '/graphs', graph)
        self.assertEqual(status, 200, pushed)
        status, bundle = self.request('GET', '/graphs/' + pushed['id'])
        self.assertEqual(status, 200, bundle)
        self.assertEqual(bundle['readiness'], pushed['readiness'])
        return pushed['id'], pushed['readiness']

    def test_readiness_follows_the_policy_loaded_at_start(self):
        nothing = {'eligible': False, 'reasons': [], 'triggers': {}}
        graph, readiness = self.readiness(self.with_vm(None, 'square'))
        self.assertEqual(readiness, {'policy': nothing, 'runners': 'unknown'})
        self.assertEqual(self.readiness(self.graph)[1],
                         {'policy': {**nothing, 'eligible': True}, 'runners': 'not-required'})
        catalog = json.loads(Path(args.catalog).read_text())
        self.restart_with_catalog(catalog, '--policy', self.write_policy(POLICY))
        excess = [{'field': 'memMiB', 'node': node, 'asked': 512, 'limit': 256}
                  for node in (None, 'square')]
        # The stored version is assessed again, not read back with its old result.
        status, bundle = self.request('GET', '/graphs/' + graph)
        self.assertEqual(status, 200, bundle)
        self.assertEqual(bundle['readiness'], {'runners': 'unknown', 'policy': {
            'eligible': True, 'reasons': [], 'triggers': {'wide': [], 'narrow': excess}}})
        _, readiness = self.readiness(self.with_vm(None, 'square', 'double'))
        self.assertFalse(readiness['policy']['eligible'])
        self.assertEqual(readiness['policy']['triggers']['wide'],
                         [{'field': 'maxVms', 'node': None, 'asked': 3, 'limit': 2}])
        networked = self.with_vm('square')
        networked['nodes']['square']['vm'] = {**VM_SPEC, 'network': 'internet'}
        _, readiness = self.readiness(networked)
        self.assertFalse(readiness['policy']['eligible'])
        self.assertEqual(readiness['policy']['reasons'],
                         [{'field': 'network', 'node': 'square', 'asked': 'internet', 'limit': None}])

    def test_unauthenticated_routes_never_run_a_graph_that_asks_for_a_vm(self):
        # The engine is wrapped to log every graph it is told to run, so a run
        # that leaves no record would still show.
        launches, engine = self.root / 'launches', self.root / 'engine'
        launches.touch()
        engine.write_text(f'#!/bin/sh\n[ "$1" != run ] || echo x >> {launches}\nexec {args.engine} "$@"\n')
        engine.chmod(0o755)
        catalog = json.loads(Path(args.catalog).read_text())
        inputs = {'generator.value': 2}

        def direct(graph, inputs):
            return self.request('POST', '/runs', {'graph': graph, 'inputs': inputs, 'packages': self.pins()})

        def registered(graph, inputs):
            _, pushed = self.request('POST', '/graphs', graph)
            return self.request('POST', f'/graphs/{pushed["id"]}/runs', {'inputs': inputs})

        def files(kind):
            return sorted(p.name for p in (self.root / 'state' / kind).iterdir())

        denials = 0
        for policy in (None, POLICY):
            self.restart_with_catalog(catalog, '--engine', str(engine),
                                      *(['--policy', self.write_policy(policy)] if policy else []))
            for asking, who in (((None,), 'the graph'), (('square',), 'node square'),
                                ((None, 'double'), 'the graph, node double')):
                graph = self.with_vm(*asking)
                _, pushed = self.request('POST', '/graphs', graph)
                self.assertEqual(pushed['readiness']['policy']['eligible'], policy is not None)
                graphs = files('graphs')
                for route in (direct, registered, direct, registered):
                    with self.subTest(policy=policy is not None, asking=asking, route=route.__name__):
                        status, response = route(graph, inputs)
                        self.assertEqual(status, 403, response)
                        self.assertEqual([e['error'] for e in response['errors']], ['policy-denied'])
                        self.assertTrue(response['errors'][0]['message'].endswith('asked for by ' + who))
                        denials += 1
                        # Input validation still comes first.
                        status, response = route(graph, {'generator.value': 'bad'})
                        self.assertEqual((status, response['errors'][0]['error']), (422, 'invalid-input'))
                self.assertEqual(files('graphs'), graphs)
        self.assertEqual((files('runs'), launches.read_text()), ([], ''))
        log = (self.root / 'server.log').read_text().splitlines()
        self.assertEqual(len([line for line in log if line.startswith('policy-denied: graph ')]), denials)
        # The same requests without a VM spec run under the same policy.
        for route in (direct, registered):
            status, run = route(self.graph, inputs)
            self.assertEqual(status, 200, run)
            self.assertEqual(self.wait_run(run['id'])['status'], 'ok')
        self.assertEqual((len(files('runs')), launches.read_text()), (2, 'x\nx\n'))

    def test_repeated_and_misplaced_keys_are_refused_before_anything_is_stored(self):
        # Written as text: a dict cannot hold the repeats, which is the point.
        graph, vm = json.dumps(self.graph), json.dumps(VM_SPEC)
        square = '"square": {"package": "square"}'
        self.assertIn(square, graph)
        stored = self.push()
        before = sorted(p.name for p in (self.root / 'state/graphs').iterdir())
        documents = {
            '.vm: duplicate key': f'{{"vm": {vm}, "vm": null, {graph[1:]}',
            '.nodes.square: duplicate key': graph.replace(square, f'"square": {{"package": "square", "vm": {vm}}}, {square}'),
            '.nodes.square.vm: duplicate key': graph.replace(square, f'"square": {{"package": "square", "vm": {vm}, "vm": null}}'),
            '.vm.network: duplicate key': f'{{"vm": {vm[:-1]}, "network": "none"}}, {graph[1:]}',
        }
        # The same repeats inside a string, and a `vm` that reads as null.
        raw, hidden = f'["{RAW}"]: reserved key', lambda text: json.dumps({RAW: text})
        documents |= {
            raw: hidden(documents['.vm: duplicate key']),
            '.nodes.square' + raw: graph.replace(
                square, '"square": ' + hidden(f'{{"package": "square", "vm": {vm}, "vm": null}}')),
            '.vm' + raw: f'{{"vm": {hidden("null")}, {graph[1:]}',
        }
        inputs, pins = '{"generator.value": 2}', json.dumps(self.pins())
        twice = '{"generator.value": 2, "generator.value": 3}'
        cases = [case for error, document in documents.items() for case in (
            ('/graphs', document, f'${error}'),
            ('/graphs', f'{{"graph": {document}}}', f'$.graph{error}'),
            ('/runs', f'{{"graph": {document}, "inputs": {inputs}, "packages": {pins}}}',
             f'$.graph{error}'))]
        cases += [
            ('/graphs', f'{{"graph": {graph}, "graph": {graph}}}', '$.graph: duplicate key'),
            ('/graphs', f'{{"vm": {vm}, "graph": {graph}}}', 'unknown field `vm`, expected `graph` or `parent`'),
            ('/runs', f'{{"graph": {graph}, "inputs": {twice}, "packages": {pins}}}',
             '$.inputs["generator.value"]: duplicate key'),
            ('/runs', f'{{"graph": {graph}, "inputs": {inputs}, "packages": {{"square": {{}}, {pins[1:]}}}',
             '$.packages.square: duplicate key'),
            (f'/graphs/{stored}/runs', f'{{"inputs": {twice}}}', '$.inputs["generator.value"]: duplicate key'),
            (f'/graphs/{stored}/runs', f'{{"inputs": {{"generator.value": {hidden("2")}}}}}',
             '$.inputs["generator.value"]' + raw),
        ]
        for route, body, message in cases:
            with self.subTest(route=route, message=message):
                json.loads(body)  # well-formed JSON, so only the key is wrong
                status, response = self.request('POST', route, body)
                self.assertEqual(status, 422, response)
                self.assertEqual([(e['error'], e['message']) for e in response['errors']],
                                 [('invalid-document', message)])
        self.assertEqual(sorted(p.name for p in (self.root / 'state/graphs').iterdir()), before)
        self.assertEqual(list((self.root / 'state/runs').iterdir()), [])

if __name__ == '__main__':
    unittest.main()
