{ pkgs, schemas }:
import ../package.nix { inherit pkgs; } {
  name = "square";
  directory = ./.;
  label = "Square";
  description = "Squares a number record's value and records the step in its history.";
  category = "arithmetic";
  inputs.value = {
    schema = "${schemas.number-record}";
    description = "The record to square.";
  };
  outputs.value = {
    schema = "${schemas.number-record}";
    description = "The record with its value squared.";
  };
}
