"""Run scripts/forgejo-api.sh against a local stub Forgejo and check token handling."""
import argparse
import http.server
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest

parser = argparse.ArgumentParser()
parser.add_argument('--script', required=True)
args, rest = parser.parse_known_args()
sys.argv = [sys.argv[0], *rest]

TOKEN = 'stub-token-0123456789abcdef'
OTHER_TOKEN = 'other-instance-token-fedcba'


def processes_holding(secret):
    """Pids whose argv or environment contains secret (only our own are readable)."""
    found = []
    for entry in Path('/proc').iterdir():
        if not entry.name.isdigit() or int(entry.name) == os.getpid():
            continue
        for name in ('cmdline', 'environ'):
            try:
                if secret.encode() in (entry / name).read_bytes():
                    found.append((int(entry.name), name))
            except OSError:
                pass
    return found


class Stub(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def handle_any(self):
        server = self.server
        length = int(self.headers.get('Content-Length') or 0)
        server.requests.append({
            'method': self.command, 'path': self.path,
            'auth': self.headers.get('Authorization'),
            'type': self.headers.get('Content-Type'),
            'body': self.rfile.read(length).decode(),
        })
        server.leaks.extend(processes_holding(TOKEN))
        if server.delay:
            time.sleep(server.delay)
        status, body = server.reply
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = do_DELETE = handle_any


class ForgejoApi(unittest.TestCase):
    def setUp(self):
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Stub)
        self.server.requests, self.server.leaks = [], []
        self.server.delay = 0
        self.server.reply = (200, b'[{"number": 7}]\n')
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.host = f'http://127.0.0.1:{self.server.server_port}'

        temp = tempfile.TemporaryDirectory(prefix='forgejo-api-test-')
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.home = self.root / 'home'
        self.home.mkdir()
        self.tmp = self.root / 'tmp'
        self.tmp.mkdir()
        self.config = self.root / 'tea.yml'
        self.config.write_text(
            'logins:\n'
            '    - name: other\n'
            '      url: https://other.example\n'
            f'      token: {OTHER_TOKEN}\n'
            '    - name: stub\n'
            f'      url: {self.host}\n'
            f'      token: {TOKEN}\n'
        )
        self.env = {
            'PATH': os.environ['PATH'], 'HOME': str(self.home), 'TMPDIR': str(self.tmp),
            'TEA_CONFIG': str(self.config), 'FORGEJO_HOST': self.host,
            'FORGEJO_REPO': 'Owner/repo',
        }

    def run_script(self, *argv):
        return subprocess.run(['bash', args.script, *argv], env=self.env,
                              capture_output=True, timeout=30)

    def test_get_prints_body_unchanged_and_sends_host_matched_token(self):
        result = self.run_script('GET', 'issues/12/dependencies')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, b'[{"number": 7}]\n')
        [request] = self.server.requests
        self.assertEqual(request['method'], 'GET')
        self.assertEqual(request['path'], '/api/v1/repos/Owner/repo/issues/12/dependencies')
        self.assertEqual(request['auth'], f'token {TOKEN}')

    def test_post_sends_json_body(self):
        body = '{"index":7,"owner":"Owner","repo":"repo"}'
        result = self.run_script('POST', 'issues/12/dependencies', body)
        self.assertEqual(result.returncode, 0, result.stderr)
        [request] = self.server.requests
        self.assertEqual((request['method'], request['body'], request['type']),
                         ('POST', body, 'application/json'))
        self.assertEqual(request['auth'], f'token {TOKEN}')

    def test_body_starting_with_at_is_sent_literally(self):
        # `-d @-` would read curl's stdin, which carries the Authorization header.
        for body in ('@-', f'@{self.config}'):
            self.server.requests.clear()
            result = self.run_script('POST', 'issues/1/comments', body)
            self.assertEqual(result.returncode, 0, result.stderr)
            [request] = self.server.requests
            self.assertEqual(request['body'], body)

    def test_absolute_path(self):
        result = self.run_script('GET', '/user')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.server.requests[0]['path'], '/api/v1/user')

    def test_http_error_exits_nonzero_and_prints_body(self):
        self.server.reply = (404, b'{"message":"not found"}')
        result = self.run_script('GET', 'issues/999')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b'{"message":"not found"}')

    def test_token_not_in_any_argv_or_environment(self):
        self.server.delay = 1
        # An exported TOKEN inherited from the caller must not carry the export
        # attribute over to the real token, nor must an inherited allexport.
        for extra in ({}, {'TOKEN': 'placeholder'}, {'SHELLOPTS': 'allexport'}):
            with self.subTest(env=extra):
                self.server.leaks.clear()
                self.env.update(extra)
                result = self.run_script('POST', 'issues/1/comments', '{"body":"x"}')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.server.leaks, [])

    def test_inherited_xtrace_does_not_print_token(self):
        self.env['SHELLOPTS'] = 'xtrace'
        result = self.run_script('GET', 'issues/1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(TOKEN.encode(), result.stderr)

    def test_curlrc_is_ignored(self):
        trace = self.root / 'trace'
        (self.home / '.curlrc').write_text(f'trace-ascii = "{trace}"\n')
        result = self.run_script('GET', 'issues/1')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(trace.exists())

    def test_url_globs_are_not_expanded(self):
        result = self.run_script('GET', 'issues/{7,8}')
        self.assertEqual(result.returncode, 0, result.stderr)
        [request] = self.server.requests
        self.assertEqual(request['path'], '/api/v1/repos/Owner/repo/issues/{7,8}')

    def test_no_matching_login_fails(self):
        # Reachable, so a request sent with any token would show up at the stub.
        self.env['FORGEJO_HOST'] = f'{self.host}/other'
        result = self.run_script('GET', 'issues/1')
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn(TOKEN.encode(), result.stderr)
        self.assertEqual(self.server.requests, [])


if __name__ == '__main__':
    unittest.main()
