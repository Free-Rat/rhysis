---
status: experimental
---

# Native cycles, sticky ports and event protocol 2

> **Experimental.** This ADR and the code that implements it are exploratory: a working prototype to learn from and draw ideas from, not a finished implementation. Expect it to be redesigned or reimplemented before anything here is accepted.

Supersedes in part ADR 0003 (edge IDs, the missing `activation` field, topological waves) and ADR 0009 (the consequence that bounded loops are unrolled in Nix). Agent work loops: write, review, retry. Unrolling a loop in Nix fixes the round count ahead of time and needs a carry rule for values from outside the loop. So the engine runs cycles itself, and every run uses one event protocol. rhysis has no production users, so there is no compatibility path for protocol 1.

## Decision

**Firing rules** (`engine/crates/engine/src/schedule.rs`):

- Each start of a node process is an **activation**, numbered from 1 per node.
- A non-sticky input port is a FIFO queue, and one activation takes one value from each non-empty queue.
- A **sticky** input port (`"sticky": true` in the interface) holds its last value. Every activation reads it, and a new value replaces it. Its arrival alone does not trigger the node. A sticky port written from inside the same loop gives the fresh value in round 1, because the node waits for a writer that can still fire; from round 2 on it already holds a value, so the node starts beside the writer and reads the previous round's value.
- A node is **triggered** by a queued non-sticky value. A **source** is a node that no edge feeds. It is triggered exactly once, at the start, with whatever run inputs it was given. A node with incoming edges never fires on empty input, even when all its inputs are optional.
- A triggered node fires when its required ports hold values and no empty port waits on a writer that can still fire without this node firing first. "Can still fire" is a least fixpoint over the current state (`State::live`). It is sound: a node outside the fixpoint never fires again.
- **Settling:** the engine settles a node when it can never fire again and none of its writers can. If the node never fired, the engine emits `node.skipped` ("can never fire"). If it still holds queued input, the run fails with `incomplete join`, and no skip event is emitted first. If queued input is left at quiescence on a node that is still live, the run fails with `deadlock`.
- The engine runs in **steps**. Each step starts every enabled node once, runs them in parallel, and then routes their outputs. The run ends when no node is enabled.

**Several writers per input port** are allowed, in loops and in DAGs. Each value that arrives on a non-sticky port is one activation (a merge). This gives two static rules in `rhysis check`, both in `validation::check`:

- `merge-needs-sticky`: if a non-sticky input port of a node has several writers, every other required input of that node must be sticky. A sticky port may have several writers (for example, an initial value from outside a loop and updates from inside it): its values do not trigger activations.
- `loop-input-needs-sticky`: a required input of a node in a loop must be written from inside the innermost loop around that node, or be sticky, because round 2 would otherwise find it empty. Loops nest like natural loops: a loop's headers are the nodes that input can enter from outside it, and the cycles left after removing the arcs back into the headers are its inner loops (`innermost_loops` in `validation.rs`). So an inner loop's input fed once per outer round is caught, a loop head whose entry port is written both from outside and by the back edge passes, and so does a diamond inside one loop. Rejected for this check: maximal strongly connected components, which merge nested loops into one, and "remove the port's edges and test whether the node still reaches itself", which also flags a diamond inside one loop.

**Start and exit rules agree with the runtime.** Validation runs the scheduler's own liveness on the initial state and assumes every unconnected input is supplied. A cycle in which no node is live "can never start". A node that is not live, although all its writers are, is rejected as `never-fires`: its only connected inputs are sticky. Members of a cycle already reported as never starting are not repeated. A cycle with no edge leaving it and no unconnected output "has no exit".

**Loop control is the nodes' job.** The engine has no default budget. A node counts its rounds, for example on a sticky self-edge (`examples/while-loop`), and stops feeding the loop. A graph document may set `"limits": {"max_activations": N}`, the total number of activations in the run. Without it, a run is unlimited. When the next step would exceed the limit, that step does not start, and the run finishes `failed` with `activation limit reached: …`.

**Event protocol 2** (`run.started.protocol` is 2 for every run):

- `node.started`, `node.log` and `node.finished` carry `activation`.
- `edge.transferred` carries the `activation` of the sending node.
- Edge IDs are `from.port->to.port`, in events and in validation errors.
- `node.skipped` means that the node can never fire.
- Determinism: within a step, `node.started` events are emitted in node-name order before any process spawns, and transfers are routed in node-name order. The interleaving of `node.log` and `node.finished` events from the same step depends on timing. Logs from protocol 1 are not readable as protocol 2.

## Considered Options

- **Conditional protocol** (1 for DAGs, 2 only for cycles or shared ports). Rejected: two event shapes for the viewer, and a graph's protocol would change after a small edit.
- **"A never-fired node with all-optional inputs counts as live."** Rejected: a loop head with separate `init`/`back` ports deadlocked, including in nested loops. Only sources fire without input.
- **A default per-node budget** (`--max-activations`, 100). Rejected: it is a hidden counter, nested loops multiply it, and it is the wrong place for loop control. There is no CLI flag either: the limit is part of the graph document and its hash, so a bundle replays with the same bound.
- **A separate `stopped` run status for the limit.** Deferred: the server derives a run's status from the engine's exit code, and no consumer needs the distinction yet.
- **Threading invariant values through the back edge.** Rejected as the only way: every loop body would have to copy its context. A sticky port says it once in the interface.
- **One writer per port** (the old rule). Rejected: a loop head's entry port has two writers, its entry and the back edge.

## Consequences

- An interface may mark inputs `sticky` (the Nix package helper passes `inputs` through unchanged). Output ports cannot be sticky.
- The viewer keys transfers by `from->to`, shows how many times a node ran, and shows the latest activation in the inspector.
- A loop in an unselected branch is skipped as a whole, because its head is never triggered.
- Open: a run stopped by the limit reports no partial outputs.
