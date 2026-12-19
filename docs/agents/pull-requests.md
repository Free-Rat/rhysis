# Pull requests

`main` is **locked**. It accepts no direct pushes, from a human or an agent.
Every change — engine code, nodes, UI, docs, flake bumps, a typo fix — reaches
`main` through a pull request that someone reviews and merges.

An agent's job therefore ends at **a pushed branch and an open pull request**,
never at a merge.

## Branch names

| Work | Branch |
| --- | --- |
| A Forgejo issue | `issue/<n>` — what `nodes/implement` already creates |
| Anything else | `<type>/<short-topic>`, e.g. `docs/pull-request-workflow` |

Never commit on `main`. If work has already landed there locally, replant it
before pushing:

```sh
git switch -c <branch>            # takes the commits with you
git switch main && git reset --hard origin/main
```

## Opening one

```sh
git push -u origin <branch>
scripts/tea.sh pulls create --base main --head <branch> \
  --title "..." --description-file pr-body.md
```

`tea` reads owner and repo from the git remote, so both commands run from
anywhere in the repo. Write the body with the `pr` skill, to a scratch file,
and pass it with `--description-file` — a long `--description` does not survive
the shell intact. `--draft` prefixes `WIP:`, which Forgejo treats as a draft.

Opening a PR through `tea` needs a stored login (see the Auth section of
[issue-tracker.md](./issue-tracker.md)). Without one, push the branch and hand
the human the compare link instead; the PR is then one click:

```text
https://git.free-rat.dev/Free-Rat/rhysis/compare/main...<branch>
```

## Reviewing and merging

| Task | Command |
| --- | --- |
| List open PRs | `scripts/tea.sh pulls list` |
| Show one, with comments | `scripts/tea.sh pulls 12 --comments` |
| Check out locally | `scripts/tea.sh pulls checkout 12` |
| Approve / request changes | `scripts/tea.sh pulls approve 12` / `pulls reject 12` |
| Merge | `scripts/tea.sh pulls merge 12` |

Merging is a human decision. An agent runs `pulls merge` only when a human asks
for that merge in that session.

Link the PR to its issue with `Closes #<n>` in the body, so Forgejo closes the
issue on merge. The `wayfinder` and `triage` conventions in
[issue-tracker.md](./issue-tracker.md) are unaffected: the issue remains the
unit of work, and the PR is how its branch lands.

## Before asking for review

```sh
nix flake check path:.
cargo fmt --manifest-path engine/Cargo.toml --all
cargo clippy --manifest-path engine/Cargo.toml --workspace -- -D warnings
```

`nix flake check path:.` covers the engine demos, server API/SSE integration,
Rust unit tests and viewer tests. A change under `ui/` also wants
`nix run path:.#ui-typecheck` and `nix run path:.#ui-browser-check`.
