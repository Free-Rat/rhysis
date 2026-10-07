#!/usr/bin/env bash
# Raw Forgejo REST calls for the things `tea` does not cover (issue
# dependencies above all). Reuses the token `nix run .#login` stored in
# ~/.config/tea/config.yml, so there is no second credential to manage.
#
#   scripts/forgejo-api.sh GET  issues/12/dependencies
#   scripts/forgejo-api.sh POST issues/12/dependencies '{"index":7,"owner":"Free-Rat","repo":"paipes"}'
#
# Paths are relative to /api/v1/repos/<owner>/<repo>/ unless they start with '/'.
#
# Override the target with FORGEJO_HOST / FORGEJO_REPO, and the credential file
# with TEA_CONFIG. The token is picked by matching HOST against each login's
# `url:`, not by position, so a login for another Forgejo instance in the same
# config cannot be used against this one by accident.
set -euo pipefail

CFG="${TEA_CONFIG:-$HOME/.config/tea/config.yml}"
HOST="${FORGEJO_HOST:-https://git.free-rat.dev}"
SLUG="${FORGEJO_REPO:-Free-Rat/paipes}"

[ -f "$CFG" ] || { echo "no tea config at $CFG; run: nix run .#login -- <token>" >&2; exit 1; }

# Walk the logins; inside the block whose url is HOST, take the token.
TOKEN=$(awk -v host="$HOST" '
  /^[[:space:]]*-[[:space:]]*name:[[:space:]]*/ { match_block = 0 }
  /^[[:space:]]*url:[[:space:]]*/              { match_block = ($2 == host) }
  /^[[:space:]]*token:[[:space:]]*/            { if (match_block) { print $2; exit } }
' "$CFG")

[ -n "$TOKEN" ] || {
  echo "no token for $HOST in $CFG" >&2
  echo "logins present: $(awk '/^[[:space:]]*url:[[:space:]]*/ { printf "%s ", $2 }' "$CFG")" >&2
  echo "run: nix run .#login -- <token>" >&2
  exit 1
}

METHOD=${1:?usage: forgejo-api.sh <METHOD> <path> [json-body]}
PATH_ARG=${2:?usage: forgejo-api.sh <METHOD> <path> [json-body]}
BODY=${3:-}

case "$PATH_ARG" in
  /*) URL="$HOST/api/v1${PATH_ARG}" ;;
  *)  URL="$HOST/api/v1/repos/$SLUG/$PATH_ARG" ;;
esac

set -- -sS -X "$METHOD" -H "Authorization: token $TOKEN" -H "Accept: application/json"
[ -n "$BODY" ] && set -- "$@" -H "Content-Type: application/json" -d "$BODY"
curl "$@" "$URL"
