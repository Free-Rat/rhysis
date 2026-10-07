{ lib, implement }:
# issues.json maps each issue to the issues blocking it; regenerate it with
# scripts/issue_graph.py. The dependency DAG becomes the graph unchanged.
let
  issues = builtins.fromJSON (builtins.readFile ./issues.json);
  name = issue: "issue-${toString issue}";
  node = issue: after:
    let package = implement { issue = lib.toInt issue; inherit after; }; in {
      executable = lib.getExe package;
      interface = "${package}/share/paipes/interface.json";
    };
in
{
  version = 1;
  nodes = lib.mapAttrs' (issue: after: lib.nameValuePair (name issue) (node issue after)) issues;
  edges = lib.concatLists (lib.mapAttrsToList
    (issue: after: map
      (blocker: {
        from = { node = name blocker; port = "done"; };
        to = { node = name issue; port = name blocker; };
      })
      after)
    issues);
  outputs = lib.mapAttrsToList (issue: _: { node = name issue; port = "done"; }) issues;
}
