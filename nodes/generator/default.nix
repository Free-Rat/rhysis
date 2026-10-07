{ pkgs, schemas }:
import ../package.nix { inherit pkgs; } {
  name = "generator";
  directory = ./.;
  label = "Generator";
  description = "Produces a number record from a given integer, a given record, or a random integer when neither is supplied.";
  category = "source";
  inputs = {
    value = {
      schema = "${schemas.integer}";
      required = false;
      description = "An integer to seed the record with; exclusive with record.";
    };
    record = {
      schema = "${schemas.number-record}";
      required = false;
      description = "A complete record to pass through unchanged; exclusive with value.";
    };
  };
  outputs.value = {
    schema = "${schemas.number-record}";
    description = "The generated or supplied record.";
  };
}
