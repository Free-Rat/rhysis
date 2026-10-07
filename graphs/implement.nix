{ lib }:
# issues.json maps each issue to the issues blocking it; regenerate it with
# scripts/issue_graph.py. The dependency DAG becomes a graph document unchanged,
# with one catalog package per issue (see implement-catalog in flake.nix).
let
  issues = builtins.fromJSON (builtins.readFile ./issues.json);
  name = issue: "issue-${toString issue}";
in
{
  version = 1;
  nodes = lib.mapAttrs' (issue: _: lib.nameValuePair (name issue) {
    package = "implement-${name issue}";
  }) issues;
  edges = lib.concatLists (lib.mapAttrsToList
    (issue: after: map
      (blocker: {
        from = [ (name blocker) "done" ];
        to = [ (name issue) (name blocker) ];
      })
      after)
    issues);
}
