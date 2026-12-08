#!/usr/bin/env bash
# Run the while-loop example: start -> A -> (B -> C -> A | end).
# usage: run.sh [--stall] [rhysis run flags...]   (needs jq on PATH)
# --stall swaps B for a node that undoes C (v - 7), so A never breaks.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
rhysis=${RHYSIS:-$here/../../engine/target/debug/rhysis}
# Generated interfaces and catalog need absolute paths; they are small and left in place.
work=$(mktemp -d -t rhysis-while-loop.XXXXXX)
grow=grow
if [ "${1:-}" = --stall ]; then grow=stall; shift; fi
schema=$here/integer.schema.json
port() { jq -nc --arg s "$schema" '{schema: $s}'; }
interface() { # NAME OUTPUT_PORTS...
  local name=$1; shift
  jq -n --argjson p "$(port)" '{protocol: 1, execution: "one-shot",
    inputs: {value: $p}, outputs: ($ARGS.positional | map({key: ., value: $p}) | from_entries)}' \
    --args "$@" > "$work/$name.json"
}
interface pass value; interface grow value; interface nudge value; interface check continue done
entry() { jq -n --arg e "$here/nodes/$2" --arg i "$work/$1.json" --arg s "$schema" \
  '{executable: $e, interface: $i, schemas: [$s], hash: "example"}'; }
jq -n --argjson pass "$(entry pass pass)" --argjson check "$(entry check check)" \
  --argjson grow "$(entry grow "$grow")" --argjson nudge "$(entry nudge nudge)" \
  '{pass: $pass, check: $check, grow: $grow, nudge: $nudge}' > "$work/catalog.json"
exec "$rhysis" run "$here/graph.json" --catalog "$work/catalog.json" "$@"
