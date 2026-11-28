#!/usr/bin/env python3
"""Merge directory nodes into a catalog, for local use only (no Nix build per edit).

usage: local-catalog.py BASE_CATALOG OUT_DIR SCHEMAS_DIR [NODE_DIR...]

Each NODE_DIR holds an executable `node` and an `interface.json` whose port
schemas are names (`text`) that SCHEMAS_DIR resolves to `<name>.schema.json`.
The directory name is the package name; it must not shadow a built package.

OUT_DIR becomes a snapshot: each node's executable and resolved interface are
copied into it, so later edits in the node directory do not change what an
already running engine or server executes. The hash is the SHA-256 of the
copied executable and the interface. Graph documents still name packages, so
the hash describes the catalog, not the graph version.
"""
import hashlib
import json
import os
import shutil
import stat
import sys
from pathlib import Path

INTERFACE_KEYS = {"protocol", "execution", "inputs", "outputs", "label", "description", "category"}
PORT_KEYS = {"schema", "required", "description"}


def fail(message):
    sys.exit(f"local-catalog: {message}")


def check_interface(name, interface):
    """Mirror the engine's interface contract so a bad file fails here, by name."""
    if not isinstance(interface, dict):
        fail(f"{name}: interface.json must be an object")
    unknown = set(interface) - INTERFACE_KEYS
    if unknown:
        fail(f"{name}: unknown interface fields {sorted(unknown)}")
    if not isinstance(interface.get("protocol"), int) or not isinstance(interface.get("execution"), str):
        fail(f"{name}: interface needs an integer protocol and a string execution")
    for key in ("label", "description", "category"):
        if key in interface and not isinstance(interface[key], str):
            fail(f"{name}: {key} must be a string")
    for side in ("inputs", "outputs"):
        ports = interface.get(side)
        if not isinstance(ports, dict):
            fail(f"{name}: {side} must be an object")
        for port_name, port in ports.items():
            where = f"{name}: {side}.{port_name}"
            if not isinstance(port, dict) or not isinstance(port.get("schema"), str):
                fail(f"{where} needs a schema name")
            unknown = set(port) - PORT_KEYS
            if unknown:
                fail(f"{where}: unknown port fields {sorted(unknown)}")
            if not isinstance(port.get("required", True), bool):
                fail(f"{where}: required must be a boolean")
            if not isinstance(port.get("description", ""), str):
                fail(f"{where}: description must be a string")


def main():
    if len(sys.argv) < 4:
        sys.exit(__doc__)
    base, out_dir, schemas_dir, *node_dirs = sys.argv[1:]
    catalog = json.load(open(base)) if base != "-" else {}
    built = set(catalog)
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)

    for directory in map(Path, node_dirs):
        name = directory.name
        if name in built:
            fail(f"{directory}: {name!r} is a built package; rename the directory")
        if name in catalog:
            fail(f"{directory}: package {name!r} appears twice")
        source = directory / "node"
        mode = source.stat().st_mode if source.exists() else 0
        if not stat.S_ISREG(mode) or not os.access(source, os.X_OK):
            fail(f"{directory}: needs an executable regular file `node`")
        try:
            raw = (directory / "interface.json").read_bytes()
            interface = json.loads(raw)
        except (OSError, ValueError) as error:
            fail(f"{directory}: cannot read interface.json: {error}")
        check_interface(name, interface)

        schemas = set()
        for side in ("inputs", "outputs"):
            for port in interface[side].values():
                path = Path(schemas_dir) / f"{port['schema']}.schema.json"
                if not path.exists():
                    fail(f"{name}: no schema {port['schema']!r} in {schemas_dir}")
                # The canonical store path, so local and built ports compare equal.
                port["schema"] = str(path.resolve())
                schemas.add(port["schema"])

        target = out / name
        target.mkdir()
        executable = target / "node"
        shutil.copy2(source, executable)
        resolved = target / "interface.json"
        resolved.write_text(json.dumps(interface, sort_keys=True))
        digest = hashlib.sha256(executable.read_bytes() + raw).hexdigest()
        catalog[name] = {
            "executable": str(executable.resolve()),
            "interface": str(resolved.resolve()),
            "schemas": sorted(schemas),
            "hash": f"local-{digest}",
        }

    json.dump(catalog, sys.stdout, indent=2, sort_keys=True)


main()
