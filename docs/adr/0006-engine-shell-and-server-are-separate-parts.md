---
status: proposed
---

# Engine, shell and server are separate parts; a graph runs on an execution host

rhysis is "pipes for graphs". A **node** is a CLI command and stays one: everything about how it executes (spawning a microVM, calling an agent harness, sending a Matrix message) lives inside the node, which also works outside rhysis. rhysis itself is split into three parts:

- **rhysis-engine** runs one graph as if locally: graph document + catalog + inputs → outputs + event stream. Stateless, no persistent process. The CLI that exists today.
- **rhysis-shell** prepares an **execution host** (local, container, or microVM through an orchestrator), runs a command inside it, pipes stdout/stderr back, and tears the host down when killed. Running a graph in isolation is `rhysis-shell --runtime worker-vm -- rhysis run graph.json`. It is also a standalone CLI for any command, e.g. as the only tool a local AI agent may call.
- **rhysis-server** keeps graph versions and runs, receives triggers and webhooks, serves the API and UI, and applies policy. Per run it starts `rhysis-shell` and reads the same event stream it reads from the engine today (ADR 0005).

The engine never learns where it runs. Nodes may spawn further hosts, commands or graphs; a subgraph is a node that runs `rhysis run <graph>`, with no special node type.

## Considered Options

- **An execution mode in the engine (`execution: microvm`).** Rejected: couples the engine to one isolation technology and breaks "a node is a command".
- **The server talks to the orchestrator directly.** Rejected: the server would need VM-specific code for status and cancellation; through rhysis-shell it only reads a stream and kills a process.

## Consequences

- Cancelling a run is killing its rhysis-shell process; rhysis-shell must then destroy the host.
- If the server restarts mid-run it loses the pipe. rhysis-shell should also write events to the run's directory (e.g. a share with the VM) so the server can resume reading.
- In the factory's MVP graph this means four VMs: one host for the graph, and one per agent node (planner, worker, reviewer), each spawned by its node.
