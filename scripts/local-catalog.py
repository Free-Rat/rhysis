#!/usr/bin/env python3
"""Merge directory nodes into a catalog, for local use only (no Nix build per edit).

usage: local-catalog.py BASE_CATALOG OUT_DIR SCHEMAS_DIR NODE_DIR...

Each NODE_DIR holds an executable `node` and an `interface.json` whose port
schemas are names (`text`) that SCHEMAS_DIR resolves to `<name>.schema.json`.
The directory name is the package name. The hash is the SHA-256 of the
executable and the interface, so a graph version still pins what it ran.
"""
import hashlib
import json
import sys
from pathlib import Path

base, out_dir, schemas_dir, *node_dirs = sys.argv[1:]
catalog = json.load(open(base)) if base != "-" else {}
out = Path(out_dir)
out.mkdir(parents=True, exist_ok=True)

for directory in map(Path, node_dirs):
    name = directory.name
    executable = (directory / "node").resolve()
    raw = (directory / "interface.json").read_bytes()
    interface = json.loads(raw)
    schemas = set()
    for side in ("inputs", "outputs"):
        for port in interface[side].values():
            path = Path(schemas_dir) / f"{port['schema']}.schema.json"
            if not path.exists():
                sys.exit(f"{name}: no schema {port['schema']!r} in {schemas_dir}")
            port["schema"] = str(path)
            schemas.add(str(path))
    resolved = out / f"{name}.interface.json"
    resolved.write_text(json.dumps(interface, sort_keys=True))
    digest = hashlib.sha256(executable.read_bytes() + raw).hexdigest()
    catalog[name] = {
        "executable": str(executable),
        "interface": str(resolved),
        "schemas": sorted(schemas),
        "hash": f"local-{digest[:32]}",
    }

json.dump(catalog, sys.stdout, indent=2, sort_keys=True)
