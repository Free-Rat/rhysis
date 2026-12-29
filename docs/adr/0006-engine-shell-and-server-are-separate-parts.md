---
status: accepted
depends-on: [rhysis ADR 0003, rhysis ADR 0005]
---

# Engine, shell and server are separate parts; a graph runs on an execution host

> See [proposed ADR 0013](0013-restricted-local-service.md) for restricted local admission and restart semantics.

rhysis is "pipes for graphs". A **node** is a CLI command packaged with Nix, and it is executed as a package (by its store path): everything about how it executes (spawning a microVM, calling an agent harness, sending a Matrix message) lives inside the node, which also works outside rhysis. rhysis itself is split into three parts:

- **rhysis-engine** runs one graph as if locally: graph document + catalog + inputs → outputs + event stream. Stateless, no persistent process. The CLI that exists today.
- **rhysis-shell** is a stateless CLI that spawns an **execution host** (local, container, or microVM through an orchestrator) and executes a Nix package in it: a node, or a graph. The runtime configuration is given alongside the graph. It pipes stdout/stderr back and tears the host down when killed. Its CLI follows Docker's patterns (to be designed).
- **rhysis-server** keeps graph versions and runs, receives triggers and webhooks, serves the API and UI, and is the only place that validates runs and applies policy (ADR 0007). Per run it starts `rhysis-shell` and reads the same event stream it reads from the engine today (ADR 0005).

The engine never learns where it runs. Nodes may spawn further hosts, commands or graphs; a subgraph is a node that runs `rhysis run <graph>`, with no special node type.

## Considered Options

- **An execution mode in the engine (`execution: microvm`).** Rejected: couples the engine to one isolation technology and breaks "a node is a command".
- **The server talks to the orchestrator directly.** Rejected: the server would need VM-specific code for status and cancellation; through rhysis-shell it only reads a stream and kills a process.

## Consequences

- Cancelling a run is killing its rhysis-shell process; rhysis-shell must then destroy the host.
- If the server restarts mid-run it loses the pipe. rhysis-shell should also write events to the run's directory (e.g. a share with the VM) so the server can resume reading. For local runs this is replaced by fr-factory ADR 0004: they end with the server.
- In the factory's MVP graph this means four VMs: one host for the graph, and one per agent node (planner, worker, reviewer), each spawned by its node.
