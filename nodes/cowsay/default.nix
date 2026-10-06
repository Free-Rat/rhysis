{ pkgs, schemas }:
import ../package.nix { inherit pkgs; } {
  name = "cowsay-node";
  directory = ./.;
  inputs.value.schema = "${schemas.number-record}";
  outputs.text.schema = "${schemas.text}";
  replacements.cowsay = "${pkgs.cowsay}/bin/cowsay";
}
