import json
import subprocess
import sys

inputs = {message["port"]: message["data"] for message in map(json.loads, sys.stdin)}
text = subprocess.run(
    ["@figlet@"], input=f'{inputs["value"]["value"]}\n', text=True,
    stdout=subprocess.PIPE, check=True,
).stdout
print(json.dumps({"port": "text", "data": text}), flush=True)
