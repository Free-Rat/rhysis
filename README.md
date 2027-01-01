# rhysis

An executable demo of process dataflow: Nix packages the nodes into a catalog,
JSON graph documents name them, and a small Rust engine routes JSON Lines
between them.

Run the original odd/even example:

```sh
nix run path:.
# Fixed inputs make the branches easy to inspect:
nix run path:. -- --input generator.value 17
nix run path:. -- --input generator.value 18
```

The default graph is:

```text
generator.value -> condition.value
                    odd  -> figlet.value -> text
                    even -> cowsay.value -> text
```

The generator produces a random integer from 0 to 999 unless its optional
`value` input is supplied. It wraps the number in a shared structured record.
Only the selected renderer starts.

Try fan-out, parallel execution, and a join:

```sh
nix run path:.#parallel -- --input generator.value 2
```

```text
                  +-> square.value -> gather.square -+
generator.value --+                                   +-> gather.value -> condition -> renderers
                  +-> double.value -> gather.double -+
```

For `2`, square produces `4`, double produces `4`, and gather produces `8`.
Square and double run concurrently; gather starts once both have completed.
The runtime duplicates messages for fan-out and assembles inputs for the join.

Every node has its own directory containing `default.nix` and `main.py`.
Its interface is authored in Nix and serialized into `interface.json` by the
package helper. Shared JSON Schema definitions are authored in
`schemas/types.nix` and packaged by `schemas/default.nix`. A node declares:

```nix
inputs.value.schema = "${schemas.number-record}";
outputs.odd.schema = "${schemas.number-record}";
outputs.even.schema = "${schemas.number-record}";
```

Installed packages have this layout:

```text
bin/<executable>
share/rhysis/interface.json
```

The generated interface points to shared schema files in the Nix store.
Nix tracks these references as part of the package closure, so the executable,
interface, and schemas are available together. For example:

```json
{
  "protocol": 1,
  "execution": "one-shot",
  "inputs": {"value": {"schema": "/nix/store/...-number-record.schema.json"}},
  "outputs": {
    "odd": {"schema": "/nix/store/...-number-record.schema.json"},
    "even": {"schema": "/nix/store/...-number-record.schema.json"}
  }
}
```

Schemas are ordinary JSON Schema Draft 2020-12 documents. The record contains
`value`, a nested `metadata` object, and a `history` array of records.
`$defs` and local `$ref` reuse definitions for metadata and history entries.
The schema also declares required fields, rejects additional fields, constrains
number ranges and string lengths, requires unique tags, and enumerates allowed
operations. Define additional record types in `schemas/types.nix`; Rust has
no hardcoded list of payload types.

Inspect the shared record schema:

```sh
nix build path:.#number-record-schema -o result-schema
cat result-schema
```

The graphs are JSON documents, `graphs/parity.json` and `graphs/parallel.json`.
Nodes name a catalog package; edges join `[node, port]` endpoints:

```json
{
  "version": 1,
  "nodes": {
    "generator": {"package": "generator"},
    "condition": {"package": "condition"}
  },
  "edges": [{"from": ["generator", "value"], "to": ["condition", "value"]}]
}
```

A document carries no inputs: unconnected input ports are supplied with
`--input`, and unconnected output ports are the graph's outputs.

The flake output `rhysisNodes.<system>.<name>` holds the node packages.
`nix build .#catalog` maps each name to its executable, interface, schemas and
store hash. The engine resolves a document by looking names up in the catalog;
an unknown package name fails before any node starts. It never evaluates Nix or
searches for node executables on PATH:

```sh
nix build path:.#catalog -o result-catalog
cat result-catalog
nix run path:.#engine -- run graphs/parity.json --catalog result-catalog --input generator.value 17
```

A package can also be pinned as `{"name":"square","hash":"…"}`. Run
`rhysis pin graphs/parallel.json --catalog result-catalog > pinned.json`
to produce a graph version that requires the selected builds. A mismatch
stops validation before execution. The catalog supplies the identities and
must be trusted. A pin does not retain or fetch the referenced package.

Adding a node means adding it to `rhysisNodes` and rebuilding the catalog.

For a trusted local build, supply a flake installable or an existing Nix
output root per node. A node output needs one executable in `bin/` and
`share/rhysis/interface.json`. The output holds the pinned graph and catalog and
references their dependencies. Keep the link to retain the closure.

```sh
nix run .#build -- graphs/parity.json --out-link result-graph \
  --node generator=.#generator --node condition=.#condition \
  --node figlet=.#figlet-node --node cowsay=.#cowsay-node
nix run .#built -- ./result-graph --input generator.value 17
```

Use only trusted artifacts. The runner executes the catalog's programs with
your privileges. The artifact can be copied with `nix copy` to a compatible host.

Nodes exchange one JSON object per line, with no IDs or correlation keys:

```json
{"port":"value","data":{"value":17,"metadata":{"label":"demo","tags":["number"]},"history":[{"operation":"seed","inputs":[17]}]}}
```

The condition emits:

```json
{"port":"odd","data":{"value":17,"metadata":{"label":"demo","tags":["number"]},"history":[{"operation":"seed","inputs":[17]}]}}
```

The runner changes the port to the destination input port when routing.
For a join, stdin contains one record for each input:

```json
{"port":"double","data":{"value":4,"metadata":{"label":"demo","tags":["number"]},"history":[{"operation":"seed","inputs":[2]},{"operation":"double","inputs":[2]}]}}
{"port":"square","data":{"value":4,"metadata":{"label":"demo","tags":["number"]},"history":[{"operation":"seed","inputs":[2]},{"operation":"square","inputs":[2]}]}}
```

Square and double preserve metadata and append a history entry. Gather adds
the two values, requires identical metadata, concatenates both branch histories
(including their shared seed entries), and appends a gather entry. Renderers
extract the record's `value` and emit a plain string.

Supply a complete structured input instead of a numeric seed:

```sh
nix run path:.#parallel -- --input generator.record \
  '{"value":3,"metadata":{"label":"custom","tags":["example"]},"history":[{"operation":"seed","inputs":[3]}]}'
```

Supply either `generator.value` or `generator.record`, not both.

Input record order has no meaning. The executable addresses values by port name.
It may stop reading before EOF, or not read at all: exit code 0 means that it had
what it needed. All node stdout is JSON Lines, including renderer output:
figlet and cowsay are wrapped in nodes that encode their multiline text as a
JSON string. Node stderr is inherited for logs.

The app uses `--text` to print exported strings for people. Select JSON Lines
output from the engine instead:

```sh
nix run path:. -- --input generator.value 18 --json
```

The result has the form `{"port":"cowsay.text","data":"..."}`.

Each invocation runs one DAG activation, and each node starts at most once.
All required inputs must be available before it starts; optional inputs are
declared with `"required": false`. Processes receive only their input records on
stdin, and their run ID and node name in `RHYSIS_PARENT_RUN` and
`RHYSIS_PARENT_NODE` (ADR 0008).
The invocation itself supplies the correlation context, so node messages need
no IDs. A node may emit at most one value per declared output port; conditional
nodes may omit outputs. Exit and stdout EOF complete the activation.

Before spawning any nodes, the engine checks graph and protocol versions,
port names, cycles, required-input wiring, and schema identities. Connected
ports must reference the exact same schema file path: the engine does not
attempt to prove equivalence or subtyping between arbitrary schemas. Copying
a schema to a different path does not establish compatibility.

The Rust `jsonschema` library checks schema documents against the Draft 2020-12
meta-schema and compiles each distinct schema once. CLI inputs, every node's
inputs, and every node's outputs are validated. Errors identify the node/port,
schema file, and failing payload location, such as `/metadata/tags/0`.
Invalid outputs fail before being routed. Format validation is enabled;
unknown formats fail schema compilation. HTTP and filesystem `$ref` retrieval
are disabled; package reusable definitions inside a document with `$defs`
and local references. Loading the declared schema file itself is supported.

The demo's integer fields are constrained to -1,000,000 through 1,000,000.
A transformation producing an out-of-range value fails validation. Other
JSON Schema types and constraints can be declared without engine changes;
JSON parsing still uses serde_json's ordinary numeric representation.

An unselected branch with no input is skipped. A join that receives only some
of its required inputs fails. Each input port has one writer; multiple producers
must use distinct ports. Graphs are limited to 64 nodes, 256 edges, and 16 ports
in each direction per node. Graph/interface/schema files and each node's total stdin
and stdout are capped at 1 MiB.

This is a bounded, one-shot DAG runner: it collects outputs before routing them
and schedules nodes in parallel topological waves. It does not implement a
persistent streaming scheduler, cycles, retries, process timeouts, or cancellation
of other workers on failure.

Build or invoke nodes independently:

```sh
nix run path:.#generator
printf '{"port":"value","data":17}\n' | nix run path:.#generator
# These commands test node executables directly; graph routing is in the engine.
printf '{"port":"value","data":17}\n' | nix run path:.#generator | nix run path:.#condition
nix build path:.#engine path:.#generator path:.#condition
```

The engine is a Cargo workspace under `engine/`: `crates/core` holds the graph
document, catalog, interface, bundle, event and message types; `crates/engine` is the `rhysis` CLI and shared validation/scheduler library; `crates/server` is the HTTP server; `crates/shell` is `rhysis-shell`.

`rhysis-shell` runs an already built program on an explicitly named runtime:

```sh
nix run path:.#shell -- run --runtime local -- /absolute/program ARG...
```

Only `local` exists so far. It replaces itself with the program and provides no
isolation: the program has your privileges and environment. The server starts
every run through it. A graph with its own `vm` asks for a VM, so its run fails
without running the graph. `rhysis` can still be called directly.

Run the end-to-end tests and enter the Rust/Python development environment:

```sh
nix flake check path:.
nix develop path:.
cargo fmt --manifest-path engine/Cargo.toml --all
cargo clippy --manifest-path engine/Cargo.toml --workspace -- -D warnings
```

The `path:.` syntax includes untracked files. To use the shorter `nix run .`
form in this Git repository, first stage the flake and scripts:

```sh
git add flake.nix flake.lock engine nodes graphs schemas tests .gitignore README.md scripts
nix run .
```

Check a graph without executing nodes:

```sh
nix run path:.#engine -- check graphs/parallel.json --catalog result-catalog
# Check a concrete run, including missing required run parameters:
nix run path:.#engine -- check graphs/parallel.json --catalog result-catalog \
  --require-inputs --input generator.value 2
```

`check` prints `{"errors": [...]}` and exits nonzero on invalid graphs or inputs.
Errors identify their kind and the affected node, port or edge (the destination
endpoint). Required unconnected inputs are valid graph parameters; `run` and
`check --require-inputs` require their values. The runner uses the same validation.

Record a run as a live JSON Lines event stream:

```sh
nix run path:.#engine -- run graphs/parallel.json --catalog result-catalog \
  --input generator.value 2 --events /tmp/rhysis-events.jsonl
nix run path:.#engine -- bundle graphs/parallel.json --catalog result-catalog \
  --events /tmp/rhysis-events.jsonl > /tmp/parallel.bundle.json
```

`--inputs INPUTS.json` accepts a JSON object of run input values, which also avoids
command argument size limits for large payloads. `--events` accepts a file or FIFO. Every protocol 1 event has a run ID and a Unix
millisecond timestamp. Node stderr becomes `node.log`; without events it is
forwarded with the node name. Transfers include their payloads, and lifecycle
events mark starts, finishes, failures and skipped branches. Streams flush as
events happen; graph output on stdout still arrives at the end. Scheduling
remains one-shot and proceeds in topological waves.

Bundles include the graph, interfaces, package store hashes and inlined schemas,
plus optional events and `<graph>.layout.json` positions. They can be viewed
without the Nix store:

```sh
nix build path:.#parallel-bundle -o result-parallel-bundle
nix build path:.#parity-bundle -o result-parity-bundle
nix build path:.#ui -o result-ui
```

Serve `result-ui` with any static HTTP server. Open a bundle through the file
picker or `?bundle=<url>`. The React Flow canvas uses ELK auto-layout; a layout
sidecar can override positions. Select nodes, ports and edges to inspect schemas,
interfaces, logs and payloads. Recorded events can be stepped, scrubbed and played
back in transfer waves.

Start the development server with the built viewer:

```sh
nix run path:.#server -- --state-dir /tmp/rhysis-state
# Default address: http://127.0.0.1:3000
```

The state directory defaults to `$XDG_STATE_HOME/rhysis` (or
`~/.local/state/rhysis`). For a single request without graph registration, POST to `/runs` with
`{"graph": …, "inputs": …, "packages": {"square": {"storePath": "/nix/store/…-square"}}}`.
Supply the exact approved output root for every package used. The executable
and package identity must belong to the same output. Restart after catalog changes. The server checks
the graph and inputs before saving a pinned graph and starting a normal run.
The response contains the run ID and viewer link. No builds or downloads occur.

The development server exposes:

| Request | Result |
| --- | --- |
| `GET /catalog` | Live package interfaces, hashes and schemas |
| `GET /catalog/{name}` | Inspect package source, definition, references, derivation and signatures |
| `POST /runs` | Validate a graph, approved store paths and inputs, then start a run |
| `POST /graphs` | Validate and store a graph; return `{id, link}` |
| `GET /graphs/{id}` | Self-contained bundle |
| `POST /graphs/{id}/runs` | Validate `{inputs: {"node.port": value}}`; start a run. With an optional `id` (a UUID the caller chose) a repeated request finds its run; another graph or other inputs under that ID give 409. A 200 means that the run exists, not that it succeeded: read its status, and use a new ID for a new attempt |
| `GET /runs/{id}` | Run inputs, status, outputs and error |
| `GET /runs/{id}/events` | Live or recorded SSE events |

Invalid graphs return 422 with structured errors and are not stored. Graphs
and inputs that repeat a key are refused here and by the engine. Graph IDs
are SHA-256 hashes of normalized documents (sorted object keys and edges).
Identical pushes collapse. Send `{graph: DOCUMENT, parent: HASH}` to record
ancestry; the first stored parent is retained. Layout and ancestry do not change
the content hash. Storage is `graphs/<hash>.json` with optional `.meta.json`
ancestry, and `runs/<id>/{run.json,inputs.json,events.jsonl,outputs.jsonl,engine.log}`.

Anyone with development server access can read source for packages in the loaded catalog.
The definition comes from the current checkout (`RHYSIS_ROOT` or the working
directory) and may differ from the build. Inspection queries Nix on demand.
If Nix is unavailable, `references_note` flags any references inferred from
the executable text. See [inspection.rs](engine/crates/server/src/inspection.rs)
for limits and partial results.

Graph links open `/graphs/{id}/view`, with schema-derived run input forms. Run
links open `/runs/{id}/view`, using the same event reducer as recorded replay.
SSE IDs are zero-based event line offsets; `Last-Event-ID` resumes after the last
received event. Each concurrent run gets its own engine subprocess. Development mode
has no authentication. There is no storage GC yet.

One server owns a state directory. On Linux, [run supervision](engine/crates/server/src/supervision.rs)
requires a matching procfs and stops descendants after server or engine death.
On macOS keep children in the engine process group. Retry a busy state directory
after cleanup. Keep state local to one host. Linux can confirm termination
across reboots with a stable, unique machine ID and a changed kernel boot ID.
Reconcile external writes before retrying even after a reboot.
If startup cannot confirm termination (including older interrupted
runs), keep the service stopped and verify processes and effects. Only after
confirming termination, create the empty `stopped` file beside the affected
`run.json` and restart. A remote write may still land. The bare server
cannot contain loss of the supervisor itself. For services use systemd cgroup
cleanup as a second boundary.

### Restricted local fixtures

Add `--restricted deployment.json` and give `--state-dir` a new, private directory.
Use a dedicated account, numeric loopback address and trusted, pinned fixtures only.
Local execution shares the service account's privileges. Never publish this HTTP
listener or use customer code or secrets here.

See [the deployment schema](engine/crates/server/src/restricted.rs) and
[the working example](tests/test_server.py) in `Restricted`. Use a reviewed graph
ID alongside its immutable Nix store file. Launch by ID. The deployment supplies
the ref and API trigger for [policy](docs/adr/0011-the-server-policy-is-a-nix-built-json-file.md).
Uploads, inline execution, checkout inspection and VM requests are disabled.

Use HTTP Basic with the operator name and a randomly generated 32-byte password
encoded as 64 hex characters. Provision only the hex SHA-256 digest of the exact
`operator:password` bytes (no newline) as the systemd credential `rhysis-verifier`.
Keep the password on the client. Never pass it in command arguments or URLs.
For writes, browsers send the matching Origin. Clients without Origin must send
`X-Rhysis-Client: 1`. Rotate the verifier on restart, keeping the operator name.
The operator can still inspect previous runs and retrieve a matching retry.
Starting new work always needs current approval.

For managed children, the operator can `POST /jobs/{original-parent-id}/cancel`
and poll `GET /jobs/{original-parent-id}`. A 404 during the initial launch
confirms nothing. Retry once the job exists. The request blocks new attempts immediately. Only `cancelled` confirms cleanup
of local processes. Earlier results remain in the history.
Reconcile any external writes separately. See [ManagedChildren](tests/test_server.py).

### Local nodes (no catalog rebuild)

For local, supervised use, a node can be a directory with an executable `node`
and an `interface.json` whose port schemas are names (`text`). Pass each trusted directory
explicitly from any working directory. Only the named nodes are available unless
you add `--with-catalog`. The graph still refers to packages by name.

```sh
nix run /path/to/rhysis#local -- run ./graph.json --node greet=../my-node
```

From the repository root, without explicit bindings, `nix run
path:.#local` merges every `local-nodes/*/` into the built catalog and runs the
engine or the server against the result, so editing a node needs no Nix build.
Use an executable temporary filesystem (set `TMPDIR` if needed).
Each invocation copies the nodes into a private snapshot, so edits take effect
on the next `run`, or after restarting `serve`. Only `node` and `interface.json`
are copied: a node cannot load sibling files from its directory. The merge rules
are in `scripts/local-catalog.py`. This is a dev path: ADR 0002 still holds for
anything that is not local.

```sh
nix run path:.#local -- check graphs/local-toy.json
nix run path:.#local -- run graphs/local-toy.json \
  --input issue.number '"30"' --input log.repo "\"$PWD\"" \
  --input ask.instruction '"One sentence: what does this issue ask for?"'
```

Through the server and its viewer: start it, push the graph, open the returned
`link` and fill in the three inputs (`issue.number`, `log.repo`,
`ask.instruction`) in the run form.

```sh
nix run path:.#local -- serve        # http://127.0.0.1:3000, loopback only
curl -s -H 'content-type: application/json' --data @graphs/local-toy.json \
  http://127.0.0.1:3000/graphs       # {"id": ..., "link": "/graphs/<id>/view"}
```

The server has no authentication and nodes run unsandboxed with the caller's
environment: `serve` listens on loopback only, so do not forward or proxy its
port either. Every user of the machine can reach loopback, so use `serve` on a
single-user machine only: anyone who can reach it runs nodes with your
credentials. The launcher's rules (listen address, state directory and its
lock, cleanup, signals) are in `scripts/rhysis-local.py`; a second `serve` needs
another `--state-dir`. Run views are rebuilt from the current catalog, so after
a restart an edited node shows its new interface in old runs, and a run no
longer opens once one of its nodes is removed or renamed, or a connected port
changes.

`graphs/local-toy.json` reads a Forgejo issue through `scripts/forgejo-api.sh`
(the local tea login; its header lists the overrides for another instance,
repository or credential file), runs `git log` in `log.repo`
(a trusted local repository), and asks a harness to answer from both. The
harness is `RHYSIS_HARNESS`: `claude` (default), `codex`, or any command that
reads the prompt on stdin; the presets and their restrictions are in
`local-nodes/harness/node`. The codex preset can still read local files, and a
custom command is trusted and not restricted.

The viewer shows VM specs (ADR 0010) read-only: on node cards, in the inspector
and as a graph chip in the header. Validation is `parseVmSpec` in
`ui/src/vm-validation.ts`. The privileged rule is `isPrivileged` in `ui/src/vm.ts`.
With the mock API, `/graphs/vm-demo/view` shows a view-only demo graph with VM
specs.

The checked-in agent workflow is `.claude/skills/rhysis/SKILL.md`. It discovers
nodes from `GET /catalog`, pushes graphs, corrects structured errors and gives
the human a graph or run link.

For frontend development and verification:

```sh
nix build path:.#ui                     # Static frontend in result/; includes tests.
nix run path:.#ui-dev                   # Vite with live updates at localhost:5173.
nix run path:.#ui-test                  # Frontend unit tests.
nix run path:.#ui-typecheck             # TypeScript verification.
nix run path:.#ui-browser-check         # Browser check against the mock API.
nix run path:.#ui-server-browser-check  # Browser check with the Nix-built API/engine.
nix run path:.#ui-mock                  # Built viewer + mock API at localhost:8787.
nix run path:.#ui-examples              # Regenerate checked-in demo bundles.
```

Run these commands from the repository root. No manual Node installation or
`npm install` is needed: Nix supplies Node and dependencies pinned by
`ui/package-lock.json`. Development commands link `ui/node_modules` to the Nix
store; an existing dependency directory is preserved under
`ui/.node_modules-before-nix.*/`. Vite writes its cache under `ui/.cache/`.
Pass tool arguments after `--`, for example
`nix run path:.#ui-dev -- --port 5174` or
`nix run path:.#ui-test -- src/router.test.ts`.
Browser checks require system Chromium; `CHROMIUM_PATH` overrides its location.

`nix flake check path:.` checks the engine demos, `rhysis-shell`, server API/SSE integration,
Rust unit tests, viewer reducer/form tests and (on Linux) the `login` app and
`scripts/forgejo-api.sh` against a stub Forgejo. Node is only needed to build
the viewer, not to run the packaged server.

The `equivalence` check (`tests/test_equivalence.py`) tests pin/check
resolution and compares one graph's outputs across `rhysis run`,
`rhysis-local`, `rhysis-server` and a graph artifact. Nested Nix isn't
available in the sandbox, so the check writes the artifact's catalog and
pinned graph with `prepare()` from `scripts/rhysis-build.py` and skips the
final `nix build`. Run `nix run .#verify-execution` to run the same tests
against an artifact from the real `rhysis-build`.

`main` is locked and takes no direct pushes: every change lands through a pull
request. Work on a branch (`issue/<n>` for issue work, `<type>/<short-topic>`
otherwise), push it, and open the request against `main`:

```sh
git push -u origin <branch>
scripts/tea.sh pulls create --base main --head <branch> --title "..."
# Or open it in the web UI:
# https://git.free-rat.dev/Free-Rat/rhysis/compare/main...<branch>
```

Run `nix flake check path:.` before asking for review.
[docs/agents/pull-requests.md](docs/agents/pull-requests.md) has the full
workflow, including review and merge commands.
