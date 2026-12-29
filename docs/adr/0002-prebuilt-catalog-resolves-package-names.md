---
status: accepted
depends-on: [rhysis ADR 0001]
---

# A pre-built catalog resolves package names; the engine never evaluates Nix

> See [proposed ADR 0014](0014-catalog-history-and-retention.md) for durable catalog history and retention.

Nodes are published through a dedicated flake output, `rhysisNodes.<system>.<name>`, which holds only protocol-speaking node packages. `nix build .#catalog` turns it into one **catalog** file mapping each name to its executable, interface and schema store paths (and its store hash). The engine resolves a graph document with a lookup: `rhysis run graph.json --catalog catalog.json`. The resolved-graph JSON becomes an internal detail of the engine.

This keeps Nix evaluation off the request path of the server and preserves the existing invariant that the engine never evaluates Nix or searches `PATH`. Adding a node means rebuilding the catalog.

## Considered Options

- **Resolve per request via `nix build`/`nix eval`.** Rejected for now: evaluation latency on every push, and the server would need a Nix toolchain and the flake source.
- **Any flake package with `share/rhysis/interface.json`.** Rejected: no single list for the UI palette and agent discovery; legacy packages leak in.
- **Arbitrary flake refs (`github:x/y#node`).** Later extension; it means running code from anywhere and needs the remote-deployment security story first.

## Local exception (issue #31)

Trusted local nodes run with the caller's environment. The local launcher
creates a private snapshot from explicit directories or the checkout.
Only the supervised loopback server accepts the checkout overlay.
See `scripts/rhysis-local.py` and `scripts/local-catalog.py`.

## Consequences

Bare package names resolve against the current catalog. A graph may also require the catalog hash of each named package. See `PackageRef` in `engine/crates/core/src/lib.rs`.
