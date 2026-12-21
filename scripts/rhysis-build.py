#!/usr/bin/env python3
"""Trusted local build and run of a graph with explicitly given nodes.

usage: rhysis-build.py ENGINE build GRAPH --node NAME=INSTALLABLE|STORE_PATH ... [--out-link PATH]
       rhysis-build.py ENGINE built ARTIFACT [ENGINE RUN ARGS...]

build: `nix build` each INSTALLABLE (a store path is used as already built),
read each node like nodes/catalog.nix does (one executable in bin/;
share/rhysis/interface.json; the store basename hash), pin GRAPH against that
catalog and write both into one store path whose references keep every node
alive. Prints the path; --out-link makes it a GC root.

built: runs ARTIFACT/graph.json with ARTIFACT/catalog.json, no rebuild.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

STORE = "/nix/store"
# Engine options and how many values each takes (engine/crates/engine/src/main.rs).
ENGINE_VALUES = {"--catalog": 1, "--events": 1, "--run-id": 1, "--inputs": 1, "--input": 2}
# The references are inputs of the derivation and appear in catalog.json, so
# Nix's reference scan keeps them as runtime dependencies of the artifact.
ARTIFACT = """{ source, refs, python }:
derivation {
  name = "rhysis-graph";
  system = builtins.currentSystem;
  builder = "${builtins.storePath python}/bin/python3";
  args = [ "-c" "import os, shutil; shutil.copytree(os.environ['src'], os.environ['out'])" ];
  src = builtins.path { path = builtins.toPath source; name = "rhysis-input"; };
  refs = map builtins.storePath (builtins.fromJSON refs);
}"""


def fail(message):
    sys.exit(f"rhysis-build: {message}")


def store_root(path):
    """The top-level store path holding PATH."""
    parts = Path(path).parts
    if Path(*parts[:3]) != Path(STORE) or len(parts) < 4:
        fail(f"{path} is not in {STORE}")
    if ".." in parts or not re.fullmatch(r"[a-z0-9]{32}-[A-Za-z0-9+._?=-]+", parts[3]):
        fail(f"{path} is not a valid store path")
    return str(Path(*parts[:4]))


def realise(name, target):
    if target.startswith("/") and "#" not in target:
        if store_root(target) != target.rstrip("/"):
            fail(f"{name}: {target} is not a top-level store path")
        return target.rstrip("/")
    result = subprocess.run(["nix", "build", "--no-link", "--print-out-paths", "--", target],
                            stdout=subprocess.PIPE, text=True)
    paths = result.stdout.split()
    if result.returncode != 0 or len(paths) != 1:
        fail(f"{name}: nix build {target} needs a single output (select one with ^out)")
    return store_root(paths[0])


def entry(name, package):
    """A catalog entry, as nodes/catalog.nix writes one."""
    bin_dir = Path(package, "bin")
    found = sorted(bin_dir.iterdir()) if bin_dir.is_dir() else []
    executable = found[0] if len(found) == 1 else None
    if executable is None or not executable.is_file() or not os.access(executable, os.X_OK):
        fail(f"{name}: {package} needs a single executable in bin/")
    interface = Path(package, "share/rhysis/interface.json")
    try:
        ports = json.loads(interface.read_text())
        schemas = sorted({p["schema"] for d in ("inputs", "outputs") for p in ports[d].values()})
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        fail(f"{name}: cannot read {interface}: {error}")
    return {"executable": str(executable), "interface": str(interface), "schemas": schemas,
            "hash": os.path.basename(package).split("-", 1)[0]}


def prepare(engine, graph, packages):
    """The artifact files for GRAPH and PACKAGES ({name: realised store path}).

    Runs only `ENGINE pin`, no Nix, so a Nix sandbox can assemble the same files.
    Returns ({filename: text}, the store paths the artifact must reference).
    """
    catalog = {name: entry(name, package) for name, package in packages.items()}
    catalog_text = json.dumps(catalog, indent=2, sort_keys=True)
    with tempfile.NamedTemporaryFile("w", suffix=".json") as file:
        file.write(catalog_text)
        file.flush()
        pinned = subprocess.run([engine, "pin", graph, "--catalog", file.name],
                                stdout=subprocess.PIPE, text=True)
    if pinned.returncode != 0:
        fail("rhysis pin failed")
    refs = sorted({store_root(path) for e in catalog.values()
                   for path in (e["executable"], e["interface"], *e["schemas"])})
    return {"graph.json": pinned.stdout, "catalog.json": catalog_text}, refs


def build(engine, argv):
    parser = argparse.ArgumentParser(prog="rhysis-build")
    parser.add_argument("graph")
    parser.add_argument("--node", action="append", default=[], metavar="NAME=INSTALLABLE")
    parser.add_argument("--out-link")
    args = parser.parse_args(argv)
    packages = {}
    for node in args.node:
        name, sep, target = node.partition("=")
        if not sep or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", name) or not target:
            fail(f"--node {node!r}: expected NAME=INSTALLABLE or NAME=/nix/store/...")
        if name in packages:
            fail(f"--node {name} given twice")
        packages[name] = realise(name, target)
    files, refs = prepare(engine, args.graph, packages)
    link = ["--out-link", args.out_link] if args.out_link else ["--no-link"]
    with tempfile.TemporaryDirectory() as source:
        for filename, text in files.items():
            Path(source, filename).write_text(text)
        result = subprocess.run(
            ["nix", "build", "--impure", "--print-out-paths", *link, "--expr", ARTIFACT,
             "--argstr", "source", source, "--argstr", "refs", json.dumps(refs),
             "--argstr", "python", store_root(Path(sys.executable).resolve())],
            stdout=subprocess.PIPE, text=True)
    if result.returncode != 0:
        fail("nix build of the graph artifact failed")
    print(result.stdout.strip())


def built(engine, argv):
    if not argv:
        fail("usage: built ARTIFACT [--input NODE.PORT JSON ...]")
    artifact, rest = Path(argv[0]).resolve(), argv[1:]
    i = 0
    while i < len(rest):
        if rest[i] == "--catalog":
            fail("the artifact carries its catalog; drop --catalog")
        i += 1 + ENGINE_VALUES.get(rest[i], 0)
    graph, catalog = artifact / "graph.json", artifact / "catalog.json"
    if not graph.is_file() or not catalog.is_file():
        fail(f"{artifact} is not a graph artifact (graph.json and catalog.json)")
    os.execv(engine, [engine, "run", str(graph), *rest, "--catalog", str(catalog)])


def main():
    if len(sys.argv) < 3 or sys.argv[2] not in ("build", "built"):
        sys.exit(__doc__)
    engine, command, argv = sys.argv[1], sys.argv[2], sys.argv[3:]
    (build if command == "build" else built)(engine, argv)


if __name__ == "__main__":
    main()
