---
status: accepted
depends-on: [rhysis ADR 0003, rhysis ADR 0006]
---

# Nested runs carry their parent run's ID

A subgraph is a node that runs `rhysis run <graph>` (ADR 0006), so its events would otherwise only appear in the outer run as `node.log` lines. Humans mostly read and review agent-written graphs, so nested runs must be visible as a tree.

The engine passes each node its run ID and node name in environment variables (`RHYSIS_PARENT_RUN`, `RHYSIS_PARENT_NODE`). An engine that finds them records them in its `run.started` event. The server links runs by these fields and shows the tree.

This is the only thing the engine knows about nesting; it still knows nothing about where it or its nodes run.

## Consequences

- `run.started` gains optional `parent_run` and `parent_node` fields; this is additive within protocol 1.
- A nested run started on another execution host must write its events where the server can read them (see ADR 0006 consequences).
