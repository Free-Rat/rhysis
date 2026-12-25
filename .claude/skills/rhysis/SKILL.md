---
name: rhysis
description: Build, validate, push, and run rhysis process graphs through a local rhysis server and give a human a viewer link. Use for rhysis pipelines, not generic workflow systems.
---

Use the server URL supplied by the user, or `http://127.0.0.1:3000` for a local server. Start it with `nix run path:.#server` when requested. Refer to `GLOSSARY.md` and the accepted ADRs for graph and execution terminology.

Fetch `GET /catalog` before choosing packages. Its response maps package names to `interface`, `hash`, and inlined `schemas`. Never use a copied node list as discovery: the installed catalog is authoritative. Inspect input/output ports and their descriptions. Connected ports must use the identical schema identity, not merely similar JSON Schema documents.

Write a graph document:

```json
{"version":1,"nodes":{"source":{"package":"catalog-name"}},"edges":[]}
```

Nodes are addressed by graph-local names; edges have `from` and `to` arrays of `[node, port]`. Inputs and layout are separate from this document. Each destination input has one writer. Required unconnected ports are run parameters. A join starts when every required input arrives; a branch may omit an output. Unconnected output ports become the run's outputs.

Push the document to `POST /graphs` as JSON. For a derived version, send `{"graph":DOCUMENT,"parent":"existing-graph-hash"}`. A valid push returns `{"id":"hash","link":"/graphs/hash/view","readiness":{...}}`; `readiness` says whether the server's policy could allow the graph and is not permission to run it. Identical normalized content returns the same ID. A rejected push returns HTTP 422 and `{"errors":[...]}`. Use each error's `error`, `node`, `port`, `edge`, `from`, `to` and `message` to correct the document, then push again. `GET /graphs/{id}` returns its self-contained bundle.

When execution is requested and you know every approved output root, `POST /runs` accepts `{"graph":DOCUMENT,"packages":{"NAME":{"storePath":"OUTPUT_ROOT"}},"inputs":INPUTS}` in one request. Include each used package exactly once.

Start a run when the user's request includes execution: `POST /graphs/{id}/runs` with `{"inputs":{"node.port":VALUE}}`. Only supply unconnected input ports. Input payloads are JSON values validated against their declared schemas. The response contains a run ID and `/runs/{id}/view` link. Give the human the absolute link by resolving it against the server URL. `GET /runs/{id}` reports running/ok/failed and outputs; `GET /runs/{id}/events` streams or replays SSE. Resume with `Last-Event-ID` equal to the last received zero-based event line ID.

HTTP 403 `policy-denied` means the graph asks for a VM, which these routes never grant. Report it. Never remove a `vm` field to make a graph run: that drops the isolation it asks for.

## Worked example

Fetch the live catalog, then check that the packages and ports used by `graphs/parallel.json` exist and their schemas match. That checked-in document demonstrates fan-out, a join, and conditional outputs without duplicating a package catalog in this skill.

With the server running locally, push and run the example:

```sh
curl --fail-with-body -H 'Content-Type: application/json' \
  --data-binary @graphs/parallel.json http://127.0.0.1:3000/graphs
```

Use the returned graph ID in:

```sh
curl --fail-with-body -H 'Content-Type: application/json' \
  --data-binary '{"inputs":{"generator.value":2}}' \
  http://127.0.0.1:3000/graphs/GRAPH_ID/runs
```

For this example, the two arithmetic branches produce 4 and 4; the join produces 8, which is rendered on the selected even branch. Hand the human the returned run link and inspect its status if the request calls for verification. For inspection without execution, hand them the graph link instead.
