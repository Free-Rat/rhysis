---
status: accepted
depends-on: [rhysis ADR 0003, rhysis ADR 0004]
---

# Visual tooling: static viewer, then a separate server; observability before editing

> See [proposed ADR 0014](0014-catalog-history-and-retention.md) for durable catalog history and retention.

Visual tooling is built observability-first; editing on the canvas is the goal but comes later. The intended loop is an agent pushing a graph through an HTTP API and handing a human a link to watch it.

- **Phase 1** is a static page with no backend. It opens a **bundle**: one JSON file with the graph, its inlined interfaces and schemas, and optionally an event log for replay. Browsers cannot read `/nix/store`, so the bundle (`rhysis bundle`) is the unit of exchange.
- **Phase 2** adds `rhysis-server`, a separate Rust binary (not a subcommand of the engine) that serves the UI and the API and runs the engine as a subprocess, so the CLI, tests and server share one execution path. Graphs and runs are separate resources (`POST /graphs`, `POST /graphs/{id}/runs`); `GET /graphs/{id}` returns the phase 1 bundle shape. Invalid graphs are rejected with `rhysis check`'s structured errors and not stored. Live events reach the browser over Server-Sent Events, using the line offset in `events.jsonl` as `Last-Event-ID`, so reconnect and replay are one code path.
- **Storage** is plain files under `--state-dir` (default `$XDG_STATE_HOME/rhysis`): `graphs/<hash>.json`, `runs/<id>/{run.json,events.jsonl}`; no GC yet.
- **Deployment** is localhost without auth first, kept stateless-on-disk so a reverse proxy plus token can make it remote later.
- **Frontend** is TypeScript + React Flow + ELK auto-layout, built by Nix into static assets (Node at build time only).
- **Agents** learn the workflow from a checked-in skill that points at the server's live `GET /catalog`. No MCP server.
- **Code layout** becomes a Cargo workspace: `crates/core` (graph document, catalog, bundle, event types), `crates/engine`, `crates/server`; `ui/` for the frontend.

## Considered Options

- **`rhysis serve` inside the engine binary.** Rejected: mixes a long-running server into a batch runner.
- **WebSockets.** Rejected: traffic is one-way and events are already ordered lines.
- **MCP server for agents.** Rejected: HTTP plus a skill is enough and is what the UI needs anyway.
