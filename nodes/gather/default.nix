{ pkgs, schemas }:
import ../package.nix { inherit pkgs; } {
  name = "gather";
  directory = ./.;
  inputs = {
    square.schema = "${schemas.number-record}";
    double.schema = "${schemas.number-record}";
  };
  outputs.value.schema = "${schemas.number-record}";
}
