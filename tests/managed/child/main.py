"""Trusted fixture node: log each launch, then answer once the test releases it."""
import json
import os
import sys
import time
from pathlib import Path

record = json.loads(sys.stdin.readline())
spec = record['data']
folder = Path(spec['folder'])
with (folder / 'child.jsonl').open('a') as log:
    log.write(json.dumps({'pid': os.getpid(), 'engine': os.getppid(),
                          'argv': sys.argv, 'env': dict(os.environ)}) + '\n')
deadline = time.monotonic() + 30
while not (folder / 'release').exists():
    if time.monotonic() > deadline:
        sys.exit('the test never released the child')
    time.sleep(.01)
# Input and output share a port name, so the record needs only new data.
record['data'] = {'answer': spec['answer']}
print(json.dumps(record), flush=True)
