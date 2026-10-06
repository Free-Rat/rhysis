{ pkgs, schemas }:
import ../package.nix { inherit pkgs; } {
  name = "double";
  directory = ./.;
  inputs.value.schema = "${schemas.number-record}";
  outputs.value.schema = "${schemas.number-record}";
}
