#!/usr/bin/env python3
"""Merge directory nodes into a catalog, for local use only (no Nix build per edit).

usage: local-catalog.py BASE_CATALOG|- OUT_DIR SCHEMAS_DIR [NAME=NODE_DIR...]

`-` is an empty base catalog. Each NODE_DIR holds an executable `node` and an
`interface.json` whose port schemas are names (`text`) that SCHEMAS_DIR resolves
to `<name>.schema.json`. NAME is the package name; it must not shadow a package
of the base catalog.

OUT_DIR becomes a snapshot: each node's executable and resolved interface are
copied into it, so later edits in the node directory do not change what an
already running engine or server executes. The hash is the SHA-256 of the
copied executable and the interface. Graph documents still name packages, so
the hash describes the catalog, not the graph version.
"""
import hashlib
import json
import os
import re
import shutil
import stat
import sys
from pathlib import Path

INTERFACE_KEYS = {"protocol", "execution", "inputs", "outputs", "label", "description", "category"}
PORT_KEYS = {"schema", "required", "description"}
# The engine's rules for names (validation.rs valid_name), ports and file size.
NAME = re.compile(r"[A-Za-z0-9_-]{1,128}\Z")
MAX_PORTS = 16
MAX_BYTES = 1024 * 1024


def fail(message):
    sys.exit(f"local-catalog: {message}")


def check_interface(name, interface):
    """Mirror the engine's interface contract so a bad file fails here, by name."""
    if not isinstance(interface, dict):
        fail(f"{name}: interface.json must be an object")
    unknown = set(interface) - INTERFACE_KEYS
    if unknown:
        fail(f"{name}: unknown interface fields {sorted(unknown)}")
    protocol = interface.get("protocol")
    if type(protocol) is not int or protocol != 1 or interface.get("execution") != "one-shot":
        fail(f"{name}: interface needs protocol 1 and execution \"one-shot\"")
    for key in ("label", "description", "category"):
        if not isinstance(interface.get(key, ""), (str, type(None))):
            fail(f"{name}: {key} must be a string")
    for side in ("inputs", "outputs"):
        ports = interface.get(side)
        if not isinstance(ports, dict):
            fail(f"{name}: {side} must be an object")
        if len(ports) > MAX_PORTS:
            fail(f"{name}: at most {MAX_PORTS} {side}")
        for port_name, port in ports.items():
            where = f"{name}: {side}.{port_name}"
            if not NAME.match(port_name):
                fail(f"{where}: port names are letters, digits, - and _")
            schema = port.get("schema") if isinstance(port, dict) else None
            if not isinstance(schema, str) or not NAME.match(schema):
                fail(f"{where} needs a schema name (letters, digits, - and _)")
            unknown = set(port) - PORT_KEYS
            if unknown:
                fail(f"{where}: unknown port fields {sorted(unknown)}")
            if not isinstance(port.get("required", True), bool):
                fail(f"{where}: required must be a boolean")
            if not isinstance(port.get("description", ""), (str, type(None))):
                fail(f"{where}: description must be a string")


def main():
    if len(sys.argv) < 4:
        sys.exit(__doc__)
    base, out_dir, schemas_dir, *nodes = sys.argv[1:]
    catalog = json.load(open(base)) if base != "-" else {}
    built = set(catalog)
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)

    for node in nodes:
        name, separator, directory = node.partition("=")
        if not separator or not directory:
            fail(f"{node}: expected NAME=DIR")
        directory = Path(directory)
        if not NAME.match(name):
            fail(f"{directory}: package names are letters, digits, - and _")
        if name in built:
            fail(f"{directory}: {name!r} is a built package; choose another name")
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
                if not path.resolve().is_file():
                    fail(f"{name}: no schema {port['schema']!r} in {schemas_dir}")
                # The canonical store path, so local and built ports compare equal.
                port["schema"] = str(path.resolve())
                schemas.add(port["schema"])

        target = out / name
        target.mkdir()
        executable = target / "node"
        shutil.copy2(source, executable)
        resolved = target / "interface.json"
        try:
            # Strict UTF-8, as the engine reads it (no lone surrogates).
            encoded = json.dumps(interface, sort_keys=True, ensure_ascii=False).encode()
        except UnicodeEncodeError:
            fail(f"{name}: interface.json has text that is not valid UTF-8")
        if len(encoded) > MAX_BYTES:
            fail(f"{name}: the resolved interface is over {MAX_BYTES} bytes")
        resolved.write_bytes(encoded)
        code = executable.read_bytes()
        # Length-prefixed, so no bytes can move between executable and interface.
        digest = hashlib.sha256(len(code).to_bytes(8, "big") + code + encoded).hexdigest()
        catalog[name] = {
            "executable": str(executable.resolve()),
            "interface": str(resolved.resolve()),
            "schemas": sorted(schemas),
            "hash": f"local-{digest}",
        }

    json.dump(catalog, sys.stdout, indent=2, sort_keys=True)


main()
