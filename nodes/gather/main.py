import json
import sys

inputs = {message["port"]: message["data"] for message in map(json.loads, sys.stdin)}
square, double = inputs["square"], inputs["double"]
if square["metadata"] != double["metadata"]:
    raise ValueError("join inputs must describe the same metadata")
record = {
    "value": square["value"] + double["value"],
    "metadata": square["metadata"],
    "history": square["history"] + double["history"] + [
        {"operation": "gather", "inputs": [square["value"], double["value"]]}
    ],
}
print(json.dumps({"port": "value", "data": record}), flush=True)
