"""Run the login app against a local stub Forgejo, with the token on stdin."""
import argparse
import http.server
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest

parser = argparse.ArgumentParser()
parser.add_argument('--login', required=True)
parser.add_argument('--forgejo-api', required=True)
args, rest = parser.parse_known_args()
sys.argv = [sys.argv[0], *rest]

TOKEN = 'stub-token-0123456789abcdef'


def argv_holding(secret):
    """Pids whose argv contains secret."""
    found = []
    for entry in Path('/proc').iterdir():
        if not entry.name.isdigit():
            continue
        try:
            if secret.encode() in (entry / 'cmdline').read_bytes():
                found.append(int(entry.name))
        except OSError:
            pass
    return found


class Stub(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        server = self.server
        server.requests.append((self.path, self.headers.get('Authorization')))
        server.leaks.extend(argv_holding(TOKEN))
        time.sleep(0.2)
        if self.path.startswith('/api/v1/version'):
            reply = {'version': '11.0.0+gitea-1.22.0'}
        elif self.path.startswith('/api/v1/user'):
            reply = {'id': 1, 'login': 'stub'}
        else:
            reply = []
        body = json.dumps(reply).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class Login(unittest.TestCase):
    def setUp(self):
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Stub)
        self.server.requests, self.server.leaks = [], []
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.host = f'http://127.0.0.1:{self.server.server_port}'

        temp = tempfile.TemporaryDirectory(prefix='login-test-')
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.config = self.home / '.config' / 'tea' / 'config.yml'
        self.env = {'PATH': os.environ['PATH'], 'HOME': str(self.home),
                    'FORGEJO_HOST': self.host}

    def login(self, *argv, stdin=f'{TOKEN}\n'):
        return subprocess.run([args.login, *argv], env=self.env, input=stdin.encode(),
                              capture_output=True, timeout=60)

    def test_token_on_stdin_never_reaches_argv(self):
        result = self.login()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.server.requests, 'tea never contacted the stub')
        self.assertIn(('/api/v1/user', f'token {TOKEN}'), self.server.requests)
        self.assertEqual(self.server.leaks, [])
        self.assertNotIn(TOKEN.encode(), result.stdout + result.stderr)

    def test_stored_login_is_found_by_forgejo_api(self):
        self.assertEqual(self.login().returncode, 0)
        self.assertEqual(self.config.stat().st_mode & 0o077, 0)
        self.server.requests.clear()
        result = subprocess.run(['bash', args.forgejo_api, 'GET', '/user'], env=self.env,
                                capture_output=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.server.requests, [('/api/v1/user', f'token {TOKEN}')])

    def test_inherited_xtrace_does_not_print_token(self):
        self.env['SHELLOPTS'] = 'xtrace'
        result = self.login()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(TOKEN.encode(), result.stdout + result.stderr)

    def test_loose_existing_config_is_tightened(self):
        self.config.parent.mkdir(parents=True, mode=0o755)
        self.config.parent.chmod(0o755)
        self.config.write_text('logins: []\n')
        self.config.chmod(0o644)
        self.assertEqual(self.login().returncode, 0)
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.config.parent.stat().st_mode & 0o777, 0o700)

    def test_pasted_cr_and_spaces_are_stripped(self):
        self.assertEqual(self.login(stdin=f'  {TOKEN}\r\n').returncode, 0)
        self.assertIn(('/api/v1/user', f'token {TOKEN}'), self.server.requests)
        self.server.requests.clear()
        result = subprocess.run(['bash', args.forgejo_api, 'GET', '/user'], env=self.env,
                                capture_output=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.server.requests, [('/api/v1/user', f'token {TOKEN}')])

    def test_token_as_argument_is_refused(self):
        result = self.login(TOKEN)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.config.exists())
        self.assertEqual(self.server.requests, [])

    def test_empty_stdin_is_refused(self):
        result = self.login(stdin='')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.config.exists())


if __name__ == '__main__':
    unittest.main()
