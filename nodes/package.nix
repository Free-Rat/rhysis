{ pkgs }:
# label, description and category (and a port's description) are presentation
# metadata for agents and the UI palette; the engine ignores them. An input port
# may set `sticky = true;` (ADR 0013); `inputs` is serialised into interface.json
# unchanged.
{ name, directory, inputs, outputs, replacements ? {}
, label ? null, description ? null, category ? null }:
let
  interface = pkgs.writeText "${name}-interface.json" (builtins.toJSON ({
    protocol = 1;
    execution = "one-shot";
    inherit inputs outputs;
  } // pkgs.lib.filterAttrs (_: value: value != null) { inherit label description category; }));
in
pkgs.runCommand name { meta.mainProgram = name; } ''
  mkdir -p "$out/bin" "$out/share/rhysis"
  printf '%s\n' '#!${pkgs.python3}/bin/python3' > "$out/bin/${name}"
  cat ${pkgs.replaceVars (directory + /main.py) replacements} >> "$out/bin/${name}"
  chmod +x "$out/bin/${name}"
  cp ${interface} "$out/share/rhysis/interface.json"
''
