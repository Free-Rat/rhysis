# Issue tracker

Issues live in **Forgejo**, self-hosted at `https://git.free-rat.dev`, repo
`Free-Rat/rhysis` (remote: `ssh://forgejo@git.free-rat.dev:2223/Free-Rat/rhysis.git`).
Every call needs an authenticated login.

Forgejo is API-compatible with Gitea, so the official CLI [`tea`](https://gitea.com/gitea/tea)
drives it. The skills were written for `gh`; read every "run `gh issue ...`"
instruction as the `tea` equivalent below.

`tea` resolves owner and repo from the **git remote of the current directory**
and picks the login whose URL matches it. Run it from anywhere in the repo.

## The command

Always call `scripts/tea.sh` rather than `tea` directly. It uses a `tea` on
PATH when there is one (the dev shell puts it there), and falls back to the
flake app `nix run .#tea` otherwise. `nix run .#issues -- list` is the same
thing for issues specifically.

## Common operations

| Task | Command |
| --- | --- |
| List open issues | `scripts/tea.sh issues list` |
| List with labels | `scripts/tea.sh issues list --labels needs-triage` |
| Show one issue | `scripts/tea.sh issues 12` |
| Show with comments | `scripts/tea.sh issues 12 --comments` |
| Create | `scripts/tea.sh issues create --title "..." --description "..." --labels "..."` |
| Edit | `scripts/tea.sh issues edit 12 --title "..."` |
| Close / reopen | `scripts/tea.sh issues close 12` / `scripts/tea.sh issues reopen 12` |
| Labels | `scripts/tea.sh labels list` / `scripts/tea.sh labels create --name "..." --color "..."` |
| Pull requests | `scripts/tea.sh pulls list`, `scripts/tea.sh pulls create` |

Long issue bodies: write the markdown to a scratch file first and pass it with
`--description "$(cat file.md)"`, so formatting survives the shell.

## Raw API calls

`tea` covers issues, labels and PRs, but not dependencies. For those, use
`scripts/forgejo-api.sh`, which reuses the same stored login:

```bash
scripts/forgejo-api.sh GET  issues/12/dependencies
scripts/forgejo-api.sh POST issues/12/dependencies '{"index":7,"owner":"Free-Rat","repo":"rhysis"}'
```

Paths are relative to `/api/v1/repos/Free-Rat/rhysis/`; a leading `/` means
an absolute API path.

## Blocking edges between tickets

Forgejo has **native issue dependencies**, and `Free-Rat/rhysis` has them enabled
(`enable_issue_dependencies: true`, confirmed 2026-10-07), so use them rather than a
body convention: they render in the Forgejo UI, which is what makes a frontier
readable without opening every issue.

| Edge | Call |
| --- | --- |
| Make #12 blocked by #7 | `scripts/forgejo-api.sh POST issues/12/dependencies '{"index":7,"owner":"Free-Rat","repo":"rhysis"}'` |
| List #12's blockers | `scripts/forgejo-api.sh GET issues/12/dependencies` |
| List what #12 blocks | `scripts/forgejo-api.sh GET issues/12/blocks` |
| Drop the edge | `scripts/forgejo-api.sh DELETE issues/12/dependencies '{"index":7,"owner":"Free-Rat","repo":"rhysis"}'` |

The body is a full `IssueMeta`: `index` **plus** `owner` and `repo`. Sending
`{"index":7}` alone fails with `IsErrRepoNotExist` (it resolves repo id 0). The
script exits non-zero on an HTTP error and prints the server's message; still
verify a batch of edges with a follow-up `GET`.

The path issue is the **dependent**: `POST issues/12/dependencies {"index":7,...}`
reads "12 depends on 7", i.e. **7 blocks 12**. Getting this backwards inverts
the whole map, so state the direction in words before wiring a batch.

A ticket is **unblocked** when every issue in its `dependencies` list is closed.
`GET` returns the full issue objects, so check `.state`:

```bash
scripts/forgejo-api.sh GET issues/12/dependencies | jq -r '.[] | "\(.number) \(.state)"'
```

## Wayfinding operations

Used by `/wayfinder`. Forgejo has no GitHub-style sub-issues, so "child of the
map" is a convention here, while blocking is native.

- **Map**: one issue labelled `wayfinder:map`, holding the Destination / Notes /
  Decisions-so-far / Not-yet-specified / Out-of-scope body.
  `scripts/tea.sh issues create --title "..." --labels wayfinder:map`.
- **Child ticket**: a normal issue labelled `wayfinder:<type>`
  (`research` / `prototype` / `grilling` / `task`), with `Part of #<map>` as the
  first line of its body, and listed in a task list in the map body. Those two
  links are what stands in for a sub-issue relationship; keep both.
- **Blocking**: native dependencies, per the table above.
- **Frontier query**: the map's open children that have no open blocker and no
  assignee, first in map order:

  ```bash
  scripts/tea.sh issues list --labels wayfinder:grilling,wayfinder:research,wayfinder:prototype,wayfinder:task --state open
  ```

  then, per candidate, drop it if it has an assignee or any blocker whose state
  is `open`.
- **Claim**: `scripts/tea.sh issues edit <n> --add-assignees <user>`, the
  session's first write, before any work.
- **Resolve**: post the answer as a comment
  (`scripts/forgejo-api.sh POST issues/<n>/comments '{"body":"..."}'`), then
  `scripts/tea.sh issues close <n>`, then append a one-line gist plus link to the
  map's Decisions-so-far.

All ten labels exist on the repo (created 2026-10-07): the five triage labels
in `triage-labels.md` and the five `wayfinder:*` labels above. Create any new
label before first applying it:
`scripts/tea.sh labels create --name <name> --color "#rrggbb"`.

## PRs as a request surface

Off. External pull requests are not part of the triage queue.

This flag is only about triage input. Our own changes always go through a pull
request: `main` is locked, and [pull-requests.md](./pull-requests.md) has that
workflow.

## Auth

One-time, done by a human, not by an agent:

1. Create a token at `https://git.free-rat.dev/user/settings/applications`
   with read/write scope on `issue` and `repository`.
2. `nix run .#login`, then paste the token at the prompt (it does not echo).
   It also reads the token from a pipe, e.g. from a password manager. Never put
   the token on a command line (`nix run .#login -- <token>`,
   `tea login add --token ...`): argv is visible to other users in
   `/proc/<pid>/cmdline` and lands in shell history.

The login is stored in `~/.config/tea/config.yml`, outside this repo. Never
commit a token. This machine already has a login named `free-rat` for
`git.free-rat.dev` (alongside `piaseczny` for `git.piaseczny.dev`), so step 2
is only needed on a new machine.

`scripts/forgejo-api.sh` selects its token by **matching the host**, not by
taking the first login in the file, so the other instance's token cannot be
used here by accident. It honours `FORGEJO_HOST`, `FORGEJO_REPO` and
`TEA_CONFIG`; `scripts/tea.sh` honours none of them. Token handling, exit
status and read-only callers are described in the script's header.
