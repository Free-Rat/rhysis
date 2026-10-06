import json
import random
import sys

inputs = {message["port"]: message["data"] for message in map(json.loads, sys.stdin)}
if "record" in inputs:
    if "value" in inputs:
        raise ValueError("supply either value or record, not both")
    record = inputs["record"]
else:
    value = inputs["value"] if "value" in inputs else random.randint(0, 999)
    record = {
        "value": value,
        "metadata": {"label": "demo", "tags": ["number"]},
        "history": [{"operation": "seed" if "value" in inputs else "random", "inputs": [value]}],
    }
print(json.dumps({"port": "value", "data": record}), flush=True)
