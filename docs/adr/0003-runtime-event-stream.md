---
status: accepted
depends-on: []
---

# Runtime events go to a separate JSON Lines stream

The engine writes runtime **events** as JSON Lines to a path given by `--events <path>` (a file, or a FIFO for live viewing), separate from graph output on stdout. Node executables are unaware of it: they still exchange only `{port, data}` messages. A recorded event log is enough to replay a run without re-executing nodes.

Protocol 1 vocabulary; every event carries `run` and a timestamp:

- `run.started` {protocol, graph, inputs, parent_run?, parent_node?}
- `node.started` {node}
- `node.log` {node, line}
- `edge.transferred` {edge, from, to, data}
- `node.finished` {node, status: `ok` | `failed`, exit_code, error?, payload_error?}
- `node.skipped` {node, reason}
- `run.finished` {status, outputs, error?, payload_errors?}

`parent_run` and `parent_node` are present together, on a nested run only (ADR 0008); they come from the environment, so they are for inspection and never prove who the caller is.

A schema rejection identifies the port and failing JSON Pointer using `PayloadError` in [rhysis-core](../../engine/crates/core/src/lib.rs). A failed run can report several rejections. Preflight errors expose the same object under `errors[].payload`. An invalid output never generates a transfer.

Decisions inside it:

- **Node stderr is captured** and emitted as `node.log` (byte-capped like stdout). Without `--events`, lines are forwarded to the engine's stderr prefixed with `[node]`.
- **Edge IDs are the destination endpoint** (`gather.square`). Each input port has exactly one writer, so this is unique, readable and order-independent.
- **Payloads are inline** in `edge.transferred`; existing 1 MiB caps bound them, and inline data keeps the log self-contained for replay.
- **`node.skipped` is explicit**, so the UI can tell an unselected branch from a pending node.
- **No `activation` field yet.** Each node runs at most once per invocation, so it would be constant. It arrives with multi-activation, under a new protocol number.

The stream reflects the scheduler honestly: outputs are collected before routing and nodes run in topological waves, so transfers appear in bursts per wave.

## Considered Options

- **Events on stdout.** Rejected: mixes with graph output.
- **Socket/HTTP inside the engine.** Rejected: the engine stays a batch CLI; serving is the server's job.
