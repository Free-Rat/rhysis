---
status: accepted
depends-on: [rhysis ADR 0006, rhysis ADR 0007, rhysis ADR 0010, stocznia ADR 0001]
---

# rhysis-shell starts VMs through stocznia with a spec, a role and a credential file

Extends ADR 0006, 0007 and 0010. `rhysis-shell` is the stateless CLI that spawns an execution host (ADR 0006). This ADR fixes its command line for the microVM host: what the caller passes, what comes back, and what each failure looks like. The other hosts keep the same shape with `--runtime local` or `--runtime container`; only the VM case is specified here, because only it has a spec, a role and a capability.

There is no `rhysis-shell` source in the repository yet, so this is a design, not a description of code. It follows the conventions of the `rhysis` engine CLI (flags written `--name value`, `--events PATH`, `--run-id`, errors on stderr as `[rhysis-shell] error: <message>`) and Docker's habits where ADR 0006 asked for them (a foreground `run`, the child's exit code passed through, reserved codes for the tool itself).

## Command line

```
rhysis-shell run   --runtime vm --vm-spec SPEC.json --role ROLE --input FILE --cred FILE
                   [--result DIR] [--events PATH] [--run-id ID] [--host URL] [--json]
rhysis-shell check --vm-spec SPEC.json
```

For `--runtime local|container` the same `run` is used without `--vm-spec`, `--role` and `--cred`; passing them there is a usage error.

| Flag | Meaning |
|---|---|
| `--runtime vm` | The kind of execution host (glossary: Runtime). |
| `--vm-spec FILE` | The VM spec (ADR 0010) as JSON, written out from the document: the graph's own `vm`, or a node's `vm`. The shell sends it unchanged. |
| `--role ROLE` | The role (OpenBao AppRole) the VM is given an identity for. Must be one of the spec's `roles`; stocznia decides. |
| `--input FILE` | The run input: a file, or `-` for stdin. It reaches the VM through the vsock pull (stocznia ADR 0001). |
| `--cred FILE` | A file holding the capability token. **Never a flag value or an environment variable**, so it cannot show in `ps` or `/proc/<pid>/environ`. |
| `--result DIR` | Where to put the VM's result disk contents after it ends. Without it the result disk is dropped. |
| `--events PATH` | As in the engine (ADR 0003): a file or FIFO that receives the guest's event stream. |
| `--run-id ID` | The run's ID, as in the engine; passed to stocznia for its records. |
| `--host URL` | The stocznia API; falls back to the `RHYSIS_STOCZNIA` environment variable, which the VM template sets inside the graph VM. |
| `--json` | Write a one-line summary to stderr at the end (see "What comes back"). |

`check` is local: it checks that the file is JSON and prints its spec hash, `sha256:<hex>` of its canonical JSON (ADR 0010), so an author can compare it with the hash they expect. It starts nothing and does not decide whether the spec is valid; stocznia does.

**The shell enforces nothing** (ADR 0007). It does not check the role against `roles`, the hash against the capability, or the limits against policy. It reads the files, opens the connection and relays. The only things it refuses itself are what it cannot send: an unreadable file, a spec file that is not JSON, an input over the size limit (a courtesy so the caller fails fast; stocznia checks again).

## What happens on `run`

1. The shell reads the spec, the input and the token, and sends `{spec, role, input}` to stocznia with the token as bearer credential. The token is never logged or echoed. The shell sends no hash.
2. stocznia computes the SHA-256 of the canonical JSON of the spec itself, looks for it in the capability the token stands for, checks that the spec is valid, the role is in `spec.roles`, the child limit is not used up, and the queue has room.
3. stocznia starts the runner for that spec (built earlier by CI), the VM pulls its credentials and input over vsock, and runs the spec's `entrypoint`. The shell takes **no command argument**: what runs is the entrypoint in the spec, which the hash covers.
4. While the VM runs, the shell relays guest stdout to its stdout, guest stderr to its stderr, and the guest event stream to `--events`, all live over the one connection. Output is byte for byte; the shell adds no prefix to guest lines. How stocznia carries the three streams is stocznia's to define (TODO stocznia#16).
5. When the VM ends, the shell fetches the result disk (if `--result`), tells stocznia it is done, and exits with the code below.

## Graph VM and role VM

It is the same command. What differs is who runs it and with which credential:

- **The graph VM** is started by rhysis-server (ADR 0006). The server runs `rhysis-shell run` with the document's own `vm` spec, the graph document and run inputs as `--input`, and a `--cred` file holding the capability it derived for this run (ADR 0010). The entrypoint of that spec runs the engine (`rhysis run`) inside the VM.
- **A role VM** is started by a node inside the graph VM (an agent, a check, a deploy), which runs `rhysis-shell run` with that node's `vm` spec. Its `--cred` file is the capability the graph VM received at boot over vsock. The node's prompt, repository and branch are the `--input`. The shell's stdout is the guest's stdout, so a node wrapping the shell keeps the node contract (JSON Lines on stdout).

A role VM counts against the child limit in the capability. The node passes `RHYSIS_PARENT_RUN` and `RHYSIS_PARENT_NODE` on as for any child (ADR 0008).

## What comes back

- **stdout and stderr** are relayed as above. The shell's own diagnostics go to stderr with the `[rhysis-shell]` prefix, so they can be told apart from guest lines.
- **The result disk** is a small, size-limited disk the VM writes its files to (stocznia ADR 0001). With `--result DIR` the shell creates `DIR` (refusing an existing non-empty one) and unpacks the disk's files into it after the VM ends, also after a failure or a deadline. The disk's limit and format are stocznia's and not yet specified there (TODO stocznia#16). Large artifacts go through Forgejo, not the result disk.
- **`--json`** writes one last line to stderr, since stdout belongs to the guest: `{"run":"r-17","spec_hash":"sha256:...","exit":0,"reason":"exited","result":"out"}`. `reason` is one of `exited`, `deadline`, `refused`, `invalid`, `queue-full`, `unavailable`, `signalled`. It also carries a guest exit code of 120 or more unclamped.

## Input size

The input is limited to about **1 MiB**. **Unverified:** stocznia ADR 0001 says "about 1 MiB to start" and the engine's `MAX_BYTES` is the same, but the real limit is stocznia's setting and may differ (measured in TODO stocznia#9, experiment 11). The graph VM's input (graph document plus run inputs) must fit in it. The shell checks the same constant locally only to fail fast; stocznia's answer wins.

## Exit codes

Docker reserves 125 to 127 for the tool. Here a guest's code is passed through up to 119, and 120 to 125 belong to the shell.

| Code | Meaning |
|---|---|
| `0` to `119` | The entrypoint's own exit code, passed through. A guest code of 120 or more is reported as `119`. |
| `120` | Usage or local error: bad flag, unreadable file, spec file not JSON, input over the size limit. Nothing was sent. |
| `121` | Spec invalid: stocznia rejected it (unknown field, bad store path, over a hard cap, role not in `roles`). |
| `122` | Refused: the spec hash is not in the capability, the token is invalid, expired or revoked, or the child limit is used up. |
| `123` | Queue full: stocznia has no capacity. Retryable; the shell does not retry. |
| `124` | Deadline: the VM was killed at `deadlineS`. |
| `125` | stocznia unreachable, connection lost, or internal failure. |
| `128 + n` | The shell got signal `n` (cancel), after it asked stocznia to destroy the VM. |

With `--runtime local` the shell replaces itself with the program, so the program's own exit code passes through unchanged, also above 119. The shell itself uses `120` when it refuses the command, `127` when the program does not exist and `126` when it cannot be started for another reason. A local program can return these codes too, so there they are a strong hint, not proof. A runtime the shell does not support is refused with `120`, and nothing is started.

Every failure prints one line on stderr with the cause, for example `[rhysis-shell] error: spec sha256:9f2c... is not in the capability`. stocznia returns a stable machine reason with each refusal; the shell prints it and maps it to the code.

## Deadline and cancel

The deadline is the spec's `deadlineS`, enforced **by stocznia**, which kills and tears down the VM. The shell has no timer and no `--timeout`. Queue wait is not counted: the clock starts when the VM boots. On a deadline the shell has already relayed what the guest wrote, still fetches the result disk, and exits `124`.

Cancelling is killing the shell (ADR 0006): on SIGINT or SIGTERM it asks stocznia to destroy the VM, waits for the answer, and exits `128 + n`. SIGKILL cannot be caught, so stocznia must also destroy a VM whose shell connection is gone (a requirement on stocznia, not something this ADR can promise; TODO stocznia#16). Whether the shell reattaches to its VM after a stocznia restart, instead of exiting `125`, is decided with it.

## Worked example

A graph VM starts one role VM, a worker. Hashes are illustrative.

```
# rhysis-server, starting the graph VM
$ rhysis-shell run --runtime vm --vm-spec run-41/graph.vm.json --role factory \
    --input run-41/input.json --cred run-41/cap.token \
    --run-id r-41 --events run-41/events.jsonl
...                                   # guest stdout: the engine's output
$ echo $?
0

# a node inside the graph VM, starting the worker
$ cat worker.vm.json | jq -c '{entrypoint, roles}'
{"entrypoint":{"path":"/nix/store/...-worker/bin/worker","args":[]},"roles":["majtek"]}
$ rhysis-shell run --runtime vm --vm-spec worker.vm.json --role majtek \
    --input task.json --cred /run/rhysis/cap.token --result out --json
{"msg":"patch ready"}                 # guest stdout
{"run":"r-41.worker","spec_hash":"sha256:9f2c...","exit":0,"reason":"exited","result":"out"}   # stderr
$ ls out
patch.diff  notes.md

# the same, role not in spec.roles
$ rhysis-shell run --runtime vm --vm-spec worker.vm.json --role deploy ...
[rhysis-shell] error: role "deploy" is not in the spec's roles
$ echo $?
121

# the spec was edited after the capability was derived
$ rhysis-shell run --runtime vm --vm-spec worker.vm.json --role majtek ...
[rhysis-shell] error: spec sha256:c41a... is not in the capability
$ echo $?
122
```

## Considered Options

- **A `--hash` flag the shell sends along.** Rejected: stocznia would have to verify the claim against the spec anyway. Sending only the spec leaves nothing to trust.
- **The token as `--token` or an environment variable.** Rejected: visible in `ps` or `/proc/<pid>/environ`. A file with mode `0600` is the only form.
- **Separate commands for the graph VM and a role VM.** Rejected: the difference is the credential, not the command.
- **Always exit 1 on a shell error**, as the engine does. Rejected: the caller must tell "queue full, retry" from "refused".
- **A config file or a fixed socket path to find stocznia.** Rejected: the flag with an environment fallback is enough, and the template sets the variable inside the graph VM.
- **The shell retries when the queue is full, or a `--wait` flag.** Rejected: it is stateless, stocznia already queues a request before it answers "queue full", and the caller knows whether waiting longer is worth it.
- **The `--json` summary in a file (`--summary PATH`).** Rejected for now: the last stderr line is enough, since the shell writes it after the guest's streams have ended.
- **A `--timeout` on the shell.** Rejected: a second deadline that could disagree with the spec.
- **The result as one JSON document on stdout.** Rejected: stdout belongs to the guest, so nodes keep the JSON Lines contract.

## Consequences

- The graph VM's entrypoint, the input format it expects, and the capability handoff to it must be specified together with rhysis-server's run start.
- A node that starts a role VM needs the shell binary and the credential file inside the graph VM; the template must provide both.
- The exit code table is part of the shell's interface; changing a code is a breaking change.
- stocznia must return stable refusal reasons, destroy a VM whose shell has vanished, and define the result disk's limit and format.
- Nothing in this ADR changes the engine, the document or the event protocol.
