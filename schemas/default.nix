{ pkgs }:
pkgs.lib.mapAttrs
  (name: schema: pkgs.writeText "${name}.schema.json" (builtins.toJSON schema))
  (import ./types.nix)
