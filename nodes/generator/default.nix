{ pkgs, schemas }:
import ../package.nix { inherit pkgs; } {
  name = "generator";
  directory = ./.;
  inputs = {
    value = { schema = "${schemas.integer}"; required = false; };
    record = { schema = "${schemas.number-record}"; required = false; };
  };
  outputs.value.schema = "${schemas.number-record}";
}
