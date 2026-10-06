{ pkgs }:
{ name, directory, inputs, outputs, replacements ? {} }:
let
  interface = pkgs.writeText "${name}-interface.json" (builtins.toJSON {
    protocol = 1;
    execution = "one-shot";
    inherit inputs outputs;
  });
in
pkgs.runCommand name { meta.mainProgram = name; } ''
  mkdir -p "$out/bin" "$out/share/paipes"
  printf '%s\n' '#!${pkgs.python3}/bin/python3' > "$out/bin/${name}"
  cat ${pkgs.replaceVars (directory + /main.py) replacements} >> "$out/bin/${name}"
  chmod +x "$out/bin/${name}"
  cp ${interface} "$out/share/paipes/interface.json"
''
