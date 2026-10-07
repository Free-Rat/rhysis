#!/usr/bin/env bash
# One command for Forgejo issues, for humans and agent skills alike.
# Prefers a `tea` already on PATH (dev shell, or your system config);
# falls back to this project's flake app.
#
# `tea` itself reads the owner/repo from the git remote of the cwd, so this
# works anywhere inside this repo.
set -euo pipefail

if command -v tea >/dev/null 2>&1; then
  exec tea "$@"
fi

project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if command -v nix >/dev/null 2>&1; then
  # `path:` rather than a bare path: a bare path makes nix read the git tree,
  # where files that are not yet `git add`ed are invisible.
  exec nix run --quiet "path:$project_root#tea" -- "$@"
fi

echo "error: neither 'tea' nor 'nix' is available; install the Forgejo CLI (tea)." >&2
exit 1
