# rhysis

Process dataflow graphs: Nix packages the nodes, a Rust engine routes JSON Lines messages between them, and visual tooling lets agents and humans build and watch graphs.

## Graph structure

**Node**:
A Nix-packaged executable that reads input messages on stdin and writes output messages on stdout, one JSON object per line.
_Avoid_: step, task, operator

**Port**:
A named input or output of a node. A message is always addressed to a port. Always a node port, never a network port.
_Avoid_: pin, socket, slot

**Endpoint**:
A node together with one of its ports, written `node.port` (e.g. `gather.square`). Edges connect endpoints.
_Avoid_: address, terminal

**Interface**:
A node's declared ports, each with its schema and whether it is required, plus its execution mode and presentation metadata.
_Avoid_: manifest, signature

**Schema**:
A JSON Schema that a port's payload must satisfy. Two ports may be connected only if they use the same schema.
_Avoid_: type

**Edge**:
A connection from one node's output port to another node's input port. Identified by both endpoints, `from->to` (e.g. `square.value->gather.square`), since an input port may have several writers.
_Avoid_: link, wire, connection

**Join**:
A node with more than one required input; it starts only once all of them have arrived.

**Merge**:
An input port with several writers. Each value that arrives starts its own activation, so the node's other required inputs must be sticky.

**Graph document**:
The declarative JSON description of a graph: nodes named by catalog package, and edges. Says nothing about inputs or layout.
_Avoid_: pipeline file, workflow

**Graph version**:
An immutable graph document identified by the hash of its content, optionally recording its parent version.
_Avoid_: revision, snapshot

**Ref**:
A named, movable pointer to a graph version, shared by the agent and the human who edit it.
_Avoid_: branch, tag

**Layout**:
Canvas positions for a graph's nodes, kept apart from the graph document; it never affects execution.

## Packaging

**Catalog**:
The set of node packages a graph document may name, with each package's executable, interface and schemas.
_Avoid_: registry, palette (the palette is the UI's view of the catalog)

**Bundle**:
A self-contained file holding a graph with its interfaces and schemas inlined, and optionally a run's event log. Lets a graph be viewed without access to the Nix store.
_Avoid_: export, snapshot

## Execution

**Run**:
One execution of a graph version with a given set of inputs, until no node can fire. A node in a loop starts once per round.
_Avoid_: job, execution, invocation

**Activation**:
One start of a node's process within a run, numbered from 1. It reads one value from each queued input port and every sticky value. A node in a loop has one activation per round.
_Avoid_: invocation, iteration, execution

**Sticky port**:
An input port that keeps its last value across activations. A new value replaces it, and its arrival alone does not start the node. Used for a value fed once into a loop, such as a task or a threshold.
_Avoid_: context port, constant

**Run input**:
A value supplied by a run for an input port that no edge feeds.
_Avoid_: seed, parameter

**Event**:
A record of something the engine did during a run (a node started, a message crossed an edge, a node was skipped). Events are invisible to nodes.
_Avoid_: log entry, trace

**Event log**:
The ordered events of one run; enough to replay the run without executing any node.
_Avoid_: trace, history

**Skipped node**:
A node that never started and can never start, e.g. because no branch selected it.
_Avoid_: pruned, cancelled

**Execution host**:
Where a run's engine (or any command) runs: local, a container, or a microVM. Prepared and torn down by rhysis-shell; the engine doesn't know which.
_Avoid_: sandbox, environment, box

**Runtime**:
The kind of execution host a run or node asks for: local, a container, or a microVM (`--runtime local|container|vm`). For a microVM it is described by a VM spec passed as `--vm-spec <file.json>`, not by a name from a catalog. The server's policy decides whether it gets it.
_Avoid_: image, flavour

**VM spec**:
Data in a node (a package default, overridden in the graph), copied into the graph document, that says what VM the node needs: entrypoint, packages, CPU, memory, disk, deadline, a network profile name and roles. It never names the hypervisor, kernel, shares or devices; the host owns those. The server's policy checks it; the capability a run gets lists the hashes of the specs it may start. See ADR 0010.
_Avoid_: image, flavour

**Parent run**:
The run whose node started a nested run with `rhysis run`; recorded so nested runs form a tree.
_Avoid_: caller, super-run
