---
status: accepted; experimental ADR 0013 proposes superseding parts
---

# Runtime events go to a separate JSON Lines stream

The engine writes runtime **events** as JSON Lines to a path given by `--events <path>` (a file, or a FIFO for live viewing), separate from graph output on stdout. Node executables are unaware of it: they still exchange only `{port, data}` messages. A recorded event log is enough to replay a run without re-executing nodes.

Protocol 1 vocabulary; every event carries `run` and a timestamp. Protocol 2 (ADR 0013) replaces it for every run: it adds `activation` and changes edge IDs.

- `run.started` {protocol, graph, inputs}
- `node.started` {node}
- `node.log` {node, line}
- `edge.transferred` {edge, from, to, data}
- `node.finished` {node, status: `ok` | `failed`, exit_code, error?}
- `node.skipped` {node, reason}
- `run.finished` {status, outputs, error?}

Decisions inside it:

- **Node stderr is captured** and emitted as `node.log` (byte-capped like stdout). Without `--events`, lines are forwarded to the engine's stderr prefixed with `[node]`.
- ~~**Edge IDs are the destination endpoint** (`gather.square`).~~ Superseded by ADR 0013: an input port may have several writers, so edge IDs are `from->to`.
- **Payloads are inline** in `edge.transferred`; existing 1 MiB caps bound them, and inline data keeps the log self-contained for replay.
- **`node.skipped` is explicit**, so the UI can tell an unselected branch from a pending node.
- ~~**No `activation` field yet.**~~ Superseded by ADR 0013: protocol 2 tags node events and transfers with the activation number.

The stream reflects the scheduler honestly: outputs are collected before routing, so transfers appear in bursts. (ADR 0013 replaces topological waves with steps of enabled nodes.)

## Considered Options

- **Events on stdout.** Rejected: mixes with graph output.
- **Socket/HTTP inside the engine.** Rejected: the engine stays a batch CLI; serving is the server's job.
