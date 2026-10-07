{ pkgs, schemas }:
import ../package.nix { inherit pkgs; } {
  name = "double";
  directory = ./.;
  label = "Double";
  description = "Multiplies a number record's value by two and records the step in its history.";
  category = "arithmetic";
  inputs.value = {
    schema = "${schemas.number-record}";
    description = "The record to double.";
  };
  outputs.value = {
    schema = "${schemas.number-record}";
    description = "The record with its value doubled.";
  };
}
