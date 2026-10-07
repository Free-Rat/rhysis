{ pkgs, schemas }:
import ../package.nix { inherit pkgs; } {
  name = "condition";
  directory = ./.;
  label = "Condition";
  description = "Routes a number record to the odd or even output by the parity of its value.";
  category = "control";
  inputs.value = {
    schema = "${schemas.number-record}";
    description = "The record to route.";
  };
  outputs = {
    odd = {
      schema = "${schemas.number-record}";
      description = "The unchanged record, when its value is odd.";
    };
    even = {
      schema = "${schemas.number-record}";
      description = "The unchanged record, when its value is even (including zero).";
    };
  };
}
