---
status: accepted
depends-on: [rhysis ADR 0006]
---

# The server validates runs and decides the execution host

Most graphs will be written by agents. A graph declares the runtime it wants (e.g. a microVM or a container), and that runtime configuration travels with the graph. **rhysis-server** is the single place where runs are validated and policy is applied: it checks the declared runtime against its configured policy (an allowlist per trigger or author) before it starts the run. A caller may override the declared runtime only with a stricter one.

rhysis-shell enforces nothing. It is stateless and runs what it is told on the runtime it is told (ADR 0006). Calling rhysis-shell directly bypasses policy by design; that is the user's own choice on their own machine.

## Considered Options

- **The graph picks its runtime unchecked.** Rejected: an agent-written graph could ask to run on the host.
- **rhysis-shell enforces policy too.** Rejected for now: it keeps rhysis-shell a simple, stateless tool. Restricting agents that call rhysis-shell directly is a separate problem, to be solved later.

## Consequences

- An orchestrator token given to a graph's execution host (so its nodes can spawn agent VMs) is scoped by the server to the runtimes policy allows, and counts against the host's VM limit.
