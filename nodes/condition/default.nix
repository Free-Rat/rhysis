{ pkgs, schemas }:
import ../package.nix { inherit pkgs; } {
  name = "condition";
  directory = ./.;
  inputs.value.schema = "${schemas.number-record}";
  outputs = {
    odd.schema = "${schemas.number-record}";
    even.schema = "${schemas.number-record}";
  };
}
