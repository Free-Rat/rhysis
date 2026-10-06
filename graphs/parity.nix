{ lib, packages }:
let
  node = package: {
    executable = lib.getExe package;
    interface = "${package}/share/paipes/interface.json";
  };
in
{
  version = 1;
  nodes = {
    generator = node packages.generator;
    condition = node packages.condition;
    figlet = node packages.figlet-node;
    cowsay = node packages.cowsay-node;
  };
  edges = [
    { from = { node = "generator"; port = "value"; }; to = { node = "condition"; port = "value"; }; }
    { from = { node = "condition"; port = "odd"; }; to = { node = "figlet"; port = "value"; }; }
    { from = { node = "condition"; port = "even"; }; to = { node = "cowsay"; port = "value"; }; }
  ];
  outputs = [
    { node = "figlet"; port = "text"; }
    { node = "cowsay"; port = "text"; }
  ];
}
