"""Exercise the server's real engine subprocess, storage and SSE resume path."""
import argparse
import concurrent.futures
import copy
import http.client
import json
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest

parser = argparse.ArgumentParser()
parser.add_argument('--server', required=True)
parser.add_argument('--engine', required=True)
parser.add_argument('--catalog', required=True)
parser.add_argument('--parallel', required=True)
args, rest = parser.parse_known_args()
sys.argv = [sys.argv[0], *rest]

class Server(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='rhysis-server-test-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'ui').mkdir()
        (self.root / 'ui/index.html').write_text('<html>viewer</html>')
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            self.port = sock.getsockname()[1]
        self.log = (self.root / 'server.log').open('w')
        self.addCleanup(self.log.close)
        self.process = subprocess.Popen([
            args.server, '--catalog', args.catalog, '--engine', args.engine,
            '--state-dir', str(self.root / 'state'), '--listen', f'127.0.0.1:{self.port}',
            '--ui', str(self.root / 'ui'), *getattr(self, 'extra', []),
        ], stdout=self.log, stderr=self.log)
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
            connection.request(method, path, None if body is None else json.dumps(body),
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

    def test_invalid_graph_not_stored(self):
        self.graph['nodes']['square']['package'] = 'missing'
        status, response = self.request('POST', '/graphs', self.graph)
        self.assertEqual(status, 422)
        self.assertEqual(response['errors'][0]['error'], 'unknown-package')
        self.assertEqual(response['errors'][0]['node'], 'square')
        self.assertEqual(list((self.root/'state/graphs').iterdir()), [])
        self.assertEqual(list((self.root/'state').glob('check-*')), [])
        self.assertEqual(self.request('GET', '/graphs/unknown')[0], 404)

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

    def restart_with_catalog(self, catalog):
        self.stop()
        path=self.root/'catalog.json';path.write_text(json.dumps(catalog))
        self.process=subprocess.Popen([args.server,'--catalog',str(path),'--engine',args.engine,
            '--state-dir',str(self.root/'state'),'--listen',f'127.0.0.1:{self.port}',
            '--ui',str(self.root/'ui')],stdout=self.log,stderr=self.log)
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

    def test_without_policy_a_vm_graph_is_stored_not_runnable(self):
        self.graph['nodes']['square']['vm'] = dict(SPEC, network='none')
        status, pushed = self.request('POST', '/graphs', self.graph)
        self.assertEqual(status, 200, pushed)
        self.assertEqual(pushed['policy'], {'runnable': False, 'reasons': [], 'triggers': {}})
        status, refused = self.request('POST', f'/graphs/{pushed["id"]}/runs', {'inputs': {'generator.value': 2}})
        self.assertEqual(status, 403, refused)


# The example policy of ADR 0011, as builtins.toJSON writes it.
POLICY = {
    'version': 1,
    'roles': {'majtek': {'networks': ['forgejo']}, 'deployer': {'networks': ['forgejo', 'internet']}},
    'triggers': {
        'matrix-ops': {'kind': 'matrix', 'senders': ['@tomasz:matrix.example'],
                       'graphs': ['agent-task', 'deploy-site'], 'roles': ['majtek'],
                       'limits': {'vcpu': 4, 'memMiB': 4096, 'diskMiB': 20480, 'deadlineS': 3600, 'maxVms': 3}},
        'forgejo-push': {'kind': 'webhook', 'senders': ['forgejo-push'], 'graphs': ['agent-task'],
                         'roles': ['majtek'],
                         'limits': {'vcpu': 2, 'memMiB': 2048, 'diskMiB': 10240, 'deadlineS': 1800, 'maxVms': 1}},
    },
}
SPEC = {
    'version': 1, 'kind': 'worker',
    'entrypoint': {'path': '/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-agent-1.0/bin/agent', 'args': []},
    'packages': [], 'vcpu': 2, 'memMiB': 1024, 'diskMiB': 4096, 'deadlineS': 600,
    'network': 'forgejo', 'roles': ['majtek'], 'workspace': True,
}

class Policy(unittest.TestCase):
    """rhysis-server --policy and `rhysis-server policy check` (ADR 0011)."""
    start = Server.setUp
    stop = Server.stop
    request = Server.request
    wait_run = Server.wait_run

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='rhysis-policy-')
        self.addCleanup(temp.cleanup)
        self.policy = Path(temp.name) / 'policy.json'
        self.policy.write_text(json.dumps(POLICY))
        self.extra = ['--policy', str(self.policy)]
        self.start()

    def write_broken(self):
        broken = copy.deepcopy(POLICY)
        broken['triggers']['matrix-ops']['limits']['vcpu'] = 0
        path = self.policy.with_name('broken.json')
        path.write_text(json.dumps(broken))
        return path

    def test_policy_check(self):
        ok = subprocess.run([args.server, 'policy', 'check', str(self.policy)], capture_output=True, text=True)
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertIn('OK', ok.stdout)
        bad = subprocess.run([args.server, 'policy', 'check', str(self.write_broken())], capture_output=True, text=True)
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn('$.triggers.matrix-ops.limits.vcpu', bad.stderr)

    def test_invalid_policy_refuses_to_start(self):
        result = subprocess.run([args.server, '--catalog', args.catalog, '--engine', args.engine,
                                 '--state-dir', str(self.root / 'other'), '--listen', '127.0.0.1:0',
                                 '--policy', str(self.write_broken())],
                                capture_output=True, text=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('$.triggers.matrix-ops.limits.vcpu', result.stderr)

    def test_vm_graph_outside_policy_is_stored_but_not_runnable(self):
        self.graph['nodes']['square']['vm'] = dict(SPEC, network='internet')
        status, pushed = self.request('POST', '/graphs', self.graph)
        self.assertEqual(status, 200, pushed)
        self.assertFalse(pushed['policy']['runnable'])
        self.assertEqual(pushed['policy']['reasons'],
                         [{'field': 'network', 'node': 'square', 'asked': 'internet', 'limit': None}])
        self.assertEqual(set(pushed['policy']['triggers']), {'matrix-ops', 'forgejo-push'})
        status, bundle = self.request('GET', '/graphs/' + pushed['id'])
        self.assertEqual(status, 200)
        self.assertEqual(bundle['policy'], pushed['policy'])

    def test_vm_graph_within_policy_reports_triggers_but_local_run_is_refused(self):
        self.graph['nodes']['square']['vm'] = dict(SPEC, memMiB=4096)
        status, pushed = self.request('POST', '/graphs', self.graph)
        self.assertEqual(status, 200, pushed)
        self.assertTrue(pushed['policy']['runnable'])
        self.assertEqual(pushed['policy']['triggers']['matrix-ops'], [])
        self.assertEqual(pushed['policy']['triggers']['forgejo-push'],
                         [{'field': 'memMiB', 'node': 'square', 'asked': 4096, 'limit': 2048}])
        status, refused = self.request('POST', f'/graphs/{pushed["id"]}/runs', {'inputs': {'generator.value': 2}})
        self.assertEqual(status, 403, refused)
        self.assertEqual(refused['errors'][0]['error'], 'policy-denied')
        self.assertEqual(list((self.root/'state/runs').iterdir()), [])
        self.assertIn('policy-denied', (self.root/'server.log').read_text())

    def test_graph_without_vm_is_runnable_and_runs(self):
        status, pushed = self.request('POST', '/graphs', self.graph)
        self.assertEqual(status, 200, pushed)
        self.assertEqual(pushed['policy'], {'runnable': True, 'reasons': [],
                                            'triggers': {'matrix-ops': [], 'forgejo-push': []}})
        status, run = self.request('POST', f'/graphs/{pushed["id"]}/runs', {'inputs': {'generator.value': 2}})
        self.assertEqual(status, 200, run)
        self.assertEqual(self.wait_run(run['id'])['status'], 'ok')

    def test_runnable_graph_vm_is_still_refused_on_the_local_api(self):
        self.graph['vm'] = dict(SPEC, network='none')
        status, pushed = self.request('POST', '/graphs', self.graph)
        self.assertEqual(status, 200, pushed)
        self.assertTrue(pushed['policy']['runnable'])
        status, refused = self.request('POST', f'/graphs/{pushed["id"]}/runs', {'inputs': {'generator.value': 2}})
        self.assertEqual(status, 403, refused)
        self.assertEqual(refused['errors'][0]['error'], 'policy-denied')

if __name__ == '__main__':
    unittest.main()
