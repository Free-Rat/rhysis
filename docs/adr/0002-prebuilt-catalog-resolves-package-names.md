---
status: accepted
---

# A pre-built catalog resolves package names; the engine never evaluates Nix

Nodes are published through a dedicated flake output, `paipesNodes.<system>.<name>`, which holds only protocol-speaking node packages. `nix build .#catalog` turns it into one **catalog** file mapping each name to its executable, interface and schema store paths (and its store hash). The engine resolves a graph document with a lookup: `paipes run graph.json --catalog catalog.json`. The resolved-graph JSON becomes an internal detail of the engine.

This keeps Nix evaluation off the request path of the server and preserves the existing invariant that the engine never evaluates Nix or searches `PATH`. Adding a node means rebuilding the catalog.

## Considered Options

- **Resolve per request via `nix build`/`nix eval`.** Rejected for now: evaluation latency on every push, and the server would need a Nix toolchain and the flake source.
- **Any flake package with `share/paipes/interface.json`.** Rejected: no single list for the UI palette and agent discovery; legacy packages leak in.
- **Arbitrary flake refs (`github:x/y#node`).** Later extension; it means running code from anywhere and needs the remote-deployment security story first.

## Consequences

Name-based lookup is a stopgap. The intended next step is referencing packages by their Nix store hash, so a graph pins the exact build it was designed against.
