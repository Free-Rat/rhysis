---
status: accepted
---

# A pre-built catalog resolves package names; the engine never evaluates Nix

Nodes are published through a dedicated flake output, `rhysisNodes.<system>.<name>`, which holds only protocol-speaking node packages. `nix build .#catalog` turns it into one **catalog** file mapping each name to its executable, interface and schema store paths (and its store hash). The engine resolves a graph document with a lookup: `rhysis run graph.json --catalog catalog.json`. The resolved-graph JSON becomes an internal detail of the engine.

This keeps Nix evaluation off the request path of the server and preserves the existing invariant that the engine never evaluates Nix or searches `PATH`. Adding a node means rebuilding the catalog.

## Considered Options

- **Resolve per request via `nix build`/`nix eval`.** Rejected for now: evaluation latency on every push, and the server would need a Nix toolchain and the flake source.
- **Any flake package with `share/rhysis/interface.json`.** Rejected: no single list for the UI palette and agent discovery; legacy packages leak in.
- **Arbitrary flake refs (`github:x/y#node`).** Later extension; it means running code from anywhere and needs the remote-deployment security story first.

## Consequences

Name-based lookup is a stopgap. The intended next step is referencing packages by their Nix store hash, so a graph pins the exact build it was designed against.

## Local exception (issue #31)

For local, supervised use, `nix run .#local` merges directory nodes from `local-nodes/` into a private snapshot of the built catalog, so editing a node needs no Nix build. The engine and server are unchanged: they read the snapshot like any catalog. A local node may not shadow a built package, the snapshot lives only as long as the command that made it (a server picks up edits on restart), and the server it starts listens on loopback only. Local nodes run unsandboxed with the caller's environment, which is why this stays a dev path: the remote case keeps the rule above.
