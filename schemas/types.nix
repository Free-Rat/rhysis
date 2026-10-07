let
  draft = "https://json-schema.org/draft/2020-12/schema";
  integer = { type = "integer"; minimum = -1000000; maximum = 1000000; };
in
{
  integer = integer // {
    "$schema" = draft;
    "$id" = "urn:paipes:integer:v1";
  };

  text = {
    "$schema" = draft;
    "$id" = "urn:paipes:text:v1";
    type = "string";
  };

  # A Forgejo issue implemented on its own branch; commit hashes are full SHA-1.
  issue-result = {
    "$schema" = draft;
    "$id" = "urn:paipes:issue-result:v1";
    type = "object";
    required = [ "issue" "branch" "base" "commit" ];
    additionalProperties = false;
    properties = {
      issue = { type = "integer"; minimum = 1; };
      branch = { type = "string"; minLength = 1; };
      base = { type = "string"; pattern = "^[0-9a-f]{40}$"; };
      commit = { type = "string"; pattern = "^[0-9a-f]{40}$"; };
    };
  };

  number-record = {
    "$schema" = draft;
    "$id" = "urn:paipes:number-record:v1";
    type = "object";
    required = [ "value" "metadata" "history" ];
    additionalProperties = false;
    properties = {
      value = integer;
      metadata."$ref" = "#/$defs/metadata";
      history = {
        type = "array";
        minItems = 1;
        maxItems = 128;
        items."$ref" = "#/$defs/step";
      };
    };
    "$defs" = {
      metadata = {
        type = "object";
        required = [ "label" "tags" ];
        additionalProperties = false;
        properties = {
          label = { type = "string"; minLength = 1; maxLength = 64; };
          tags = {
            type = "array";
            uniqueItems = true;
            items = { type = "string"; minLength = 1; };
          };
        };
      };
      step = {
        type = "object";
        required = [ "operation" "inputs" ];
        additionalProperties = false;
        properties = {
          operation.enum = [ "seed" "random" "square" "double" "gather" ];
          inputs = { type = "array"; minItems = 1; items = integer; };
        };
      };
    };
  };
}
