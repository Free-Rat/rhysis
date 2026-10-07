{ pkgs, schemas }:
import ../package.nix { inherit pkgs; } {
  name = "cowsay-node";
  directory = ./.;
  label = "Cowsay";
  description = "Renders a number record's value as a cowsay speech bubble.";
  category = "render";
  inputs.value = {
    schema = "${schemas.number-record}";
    description = "The record whose value is rendered.";
  };
  outputs.text = {
    schema = "${schemas.text}";
    description = "The cowsay drawing as plain text.";
  };
  replacements.cowsay = "${pkgs.cowsay}/bin/cowsay";
}
