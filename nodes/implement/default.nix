{ pkgs, schemas }:
# One node per issue: an input port per blocking issue, so the runner's join
# semantics make an issue wait until every blocker has been implemented.
{ issue, after }:
import ../package.nix { inherit pkgs; } {
  name = "implement-issue-${toString issue}";
  directory = ./.;
  label = "Implement issue #${toString issue}";
  description = "Implements Forgejo issue #${toString issue} with Claude on branch issue/${toString issue}, stacked on the work of every blocking issue.";
  category = "agent";
  inputs = builtins.listToAttrs (map
    (blocker: {
      name = "issue-${toString blocker}";
      value = {
        schema = "${schemas.issue-result}";
        description = "The result of blocking issue #${toString blocker}, whose commit this issue builds on.";
      };
    })
    after);
  outputs.done = {
    schema = "${schemas.issue-result}";
    description = "The branch and commit implementing this issue.";
  };
  replacements = {
    issue = toString issue;
    git = pkgs.lib.getExe pkgs.git;
  };
}
