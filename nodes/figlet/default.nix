{ pkgs, schemas }:
import ../package.nix { inherit pkgs; } {
  name = "figlet-node";
  directory = ./.;
  inputs.value.schema = "${schemas.number-record}";
  outputs.text.schema = "${schemas.text}";
  replacements.figlet = "${pkgs.figlet}/bin/figlet";
}
