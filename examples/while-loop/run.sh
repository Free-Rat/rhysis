#!/usr/bin/env bash
# Run the while-loop example: start -> A -> (B -> A | end).
# A counts its rounds and stops after MAX_ROUNDS (default 10); B doubles the
# value and leaves the loop once it exceeds the sticky threshold.
# usage: run.sh --input start.value 3 --input B.threshold 100 [rhysis run flags...]
# (needs jq on PATH)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
rhysis=${RHYSIS:-$here/../../engine/target/debug/rhysis}
# Generated interfaces and catalog need absolute paths; they live in a temporary
# directory that is removed on exit.
work=$(mktemp -d -t rhysis-while-loop.XXXXXX)
trap 'rm -rf "$work"' EXIT
schema=$here/integer.schema.json
interface() { # NAME INPUTS_JSON OUTPUT_PORTS...
  local name=$1 inputs=$2; shift 2
  jq -n --arg s "$schema" --argjson in "$inputs" '{protocol: 1, execution: "one-shot",
    inputs: ($in | map_values(. + {schema: $s})),
    outputs: ($ARGS.positional | map({key: ., value: {schema: $s}}) | from_entries)}' \
    --args "$@" > "$work/$name.json"
}
interface pass '{"value": {}}' value
interface count '{"value": {}, "round": {"required": false, "sticky": true}}' continue done round
interface grow '{"value": {}, "threshold": {"sticky": true}}' value done
entry() { jq -n --arg e "$here/nodes/$1" --arg i "$work/$1.json" --arg s "$schema" \
  '{executable: $e, interface: $i, schemas: [$s], hash: "example"}'; }
jq -n --argjson pass "$(entry pass)" --argjson count "$(entry count)" --argjson grow "$(entry grow)" \
  '{pass: $pass, count: $count, grow: $grow}' > "$work/catalog.json"
"$rhysis" run "$here/graph.json" --catalog "$work/catalog.json" "$@"
