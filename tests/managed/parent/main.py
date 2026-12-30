"""Trusted fixture node: lose every reply to a child start, then follow that child."""
import http.client
import json
import os
import socket
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

record = json.loads(sys.stdin.readline())
spec = record['data']
folder = Path(spec['folder'])
server = urlsplit(os.environ['RHYSIS_SERVER'])
token = Path(os.environ['RHYSIS_TOKEN_FILE']).read_text().strip()


def send(method, path, body=None):
    connection = http.client.HTTPConnection(server.hostname, server.port, timeout=30)
    connection.request(method, path, None if body is None else json.dumps(body), {
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json',
        'X-Rhysis-Client': '1',
    })
    return connection


def get(path):
    response = send('GET', path).getresponse()
    if response.status != 200:
        sys.exit(f'child is not confirmed: GET {path} returned {response.status}')
    return response


# The test learns where the token file is, never the token itself.
with (folder / 'parent.jsonl').open('a') as log:
    log.write(json.dumps({'pid': os.getpid(), 'engine': os.getppid(),
                          'argv': sys.argv, 'env': dict(os.environ)}) + '\n')
deadline = time.monotonic() + 30
while not (folder / 'start').exists():
    if time.monotonic() > deadline:
        sys.exit('the test never let the parent start')
    time.sleep(.01)

for _ in range(3):
    connection = send('POST', f'/graphs/{spec["graph"]}/runs',
                      {'id': spec['run'], 'inputs': spec['inputs']})
    # Wait until the server has answered, but leave the answer unread.
    connection.sock.recv(1, socket.MSG_PEEK)
    connection.close()

# Only the stable ID can tell what became of the starts.
run = '/runs/' + spec['run']
get(run).read()
for line in get(run + '/events'):
    if line.startswith(b'data: '):
        event = line[6:].decode().strip()
        print('child-event', json.loads(event)['type'], event, file=sys.stderr, flush=True)
while True:
    child = json.loads(get(run).read())
    if child['status'] != 'running':
        break
    time.sleep(.05)
if child['status'] != 'ok':
    sys.exit(f'child ended as {child["status"]}')
# Input and output share a port name, so the record needs only new data.
record['data'] = child['outputs']
print(json.dumps(record), flush=True)
