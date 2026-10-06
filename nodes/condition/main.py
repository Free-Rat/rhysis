import json
import sys

inputs = {message["port"]: message["data"] for message in map(json.loads, sys.stdin)}
record = inputs["value"]
print(json.dumps({"port": "odd" if record["value"] % 2 else "even", "data": record}), flush=True)
