import json
import sys

inputs = {message["port"]: message["data"] for message in map(json.loads, sys.stdin)}
record = inputs["value"]
value = record["value"]
record["value"] = value ** 2
record["history"].append({"operation": "square", "inputs": [value]})
print(json.dumps({"port": "value", "data": record}), flush=True)
