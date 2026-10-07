{ pkgs, schemas }:
# One node per issue: an input port per blocking issue, so the runner's join
# semantics make an issue wait until every blocker has been implemented.
{ issue, after }:
import ../package.nix { inherit pkgs; } {
  name = "implement-issue-${toString issue}";
  directory = ./.;
  inputs = builtins.listToAttrs (map
    (blocker: {
      name = "issue-${toString blocker}";
      value.schema = "${schemas.issue-result}";
    })
    after);
  outputs.done.schema = "${schemas.issue-result}";
  replacements = {
    issue = toString issue;
    git = pkgs.lib.getExe pkgs.git;
  };
}
