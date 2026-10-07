{ pkgs, schemas }:
import ../package.nix { inherit pkgs; } {
  name = "figlet-node";
  directory = ./.;
  label = "Figlet";
  description = "Renders a number record's value as large figlet ASCII-art lettering.";
  category = "render";
  inputs.value = {
    schema = "${schemas.number-record}";
    description = "The record whose value is rendered.";
  };
  outputs.text = {
    schema = "${schemas.text}";
    description = "The figlet lettering as plain text.";
  };
  replacements.figlet = "${pkgs.figlet}/bin/figlet";
}
