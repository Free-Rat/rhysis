{ pkgs, schemas }:
import ../package.nix { inherit pkgs; } {
  name = "gather";
  directory = ./.;
  label = "Gather";
  description = "Joins two number records with the same metadata into one whose value is their sum and whose history combines both.";
  category = "arithmetic";
  inputs = {
    square = {
      schema = "${schemas.number-record}";
      description = "The first addend, typically the squared branch.";
    };
    double = {
      schema = "${schemas.number-record}";
      description = "The second addend, typically the doubled branch.";
    };
  };
  outputs.value = {
    schema = "${schemas.number-record}";
    description = "The record holding the sum of both inputs.";
  };
}
