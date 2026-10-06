{ pkgs, schemas }:
import ../package.nix { inherit pkgs; } {
  name = "square";
  directory = ./.;
  inputs.value.schema = "${schemas.number-record}";
  outputs.value.schema = "${schemas.number-record}";
}
