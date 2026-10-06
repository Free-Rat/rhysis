{ lib, packages }:
let
  parity = import ./parity.nix { inherit lib packages; };
  node = package: {
    executable = lib.getExe package;
    interface = "${package}/share/paipes/interface.json";
  };
in
parity // {
  nodes = parity.nodes // {
    square = node packages.square;
    double = node packages.double;
    gather = node packages.gather;
  };
  edges = [
    { from = { node = "generator"; port = "value"; }; to = { node = "square"; port = "value"; }; }
    { from = { node = "generator"; port = "value"; }; to = { node = "double"; port = "value"; }; }
    { from = { node = "square"; port = "value"; }; to = { node = "gather"; port = "square"; }; }
    { from = { node = "double"; port = "value"; }; to = { node = "gather"; port = "double"; }; }
    { from = { node = "gather"; port = "value"; }; to = { node = "condition"; port = "value"; }; }
  ] ++ builtins.tail parity.edges;
}
