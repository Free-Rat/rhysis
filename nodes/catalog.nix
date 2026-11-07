{ pkgs }:
# Maps each package name to its executable, interface, schemas and store hash.
# Schemas are read from the built interface, so they need no second declaration.
nodes:
pkgs.runCommand "rhysis-catalog.json" {
  packages = builtins.toJSON (pkgs.lib.mapAttrs
    (name: package: { inherit package; executable = pkgs.lib.getExe package; })
    nodes);
  passAsFile = [ "packages" ];
} ''
  ${pkgs.python3}/bin/python3 - "$packagesPath" > "$out" <<'PY'
  import json, os, sys
  catalog = {}
  for name, entry in json.load(open(sys.argv[1])).items():
      interface = f"{entry['package']}/share/rhysis/interface.json"
      ports = json.load(open(interface))
      catalog[name] = {
          "executable": entry["executable"],
          "interface": interface,
          "schemas": sorted({p["schema"] for d in ("inputs", "outputs") for p in ports[d].values()}),
          "hash": os.path.basename(entry["package"]).split("-", 1)[0],
      }
  json.dump(catalog, sys.stdout, indent=2, sort_keys=True)
  PY
''
