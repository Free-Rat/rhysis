---
status: proposed
---

# Nodes declare a VM spec, and the graph document carries it

Extends ADR 0002, 0007 and 0009. A node that needs isolation (an agent, a check, a deploy) declares the VM it needs in its Nix definition, as **data**. The compiler copies that **VM spec** into the node's entry in the graph document, so the content-addressed graph version (ADR 0004) covers it, and the document stays portable: it does not depend on a catalog of runtimes on the host that runs it.

The design on the stocznia side (one template turns a spec into a VM, CI builds it, capabilities list spec hashes) is in the [stocznia ADRs 0001 and 0002](https://git.free-rat.dev/Free-Rat/stocznia/src/branch/main/docs/adr).

## The spec

A document node gains an optional `vm` field, and so does the document itself for the graph's own execution host (the graph VM, ADR 0007). The engine ignores it (the engine never learns where anything runs); rhysis-server reads it for policy, and the node that asks for the VM carries the same spec.

| Field | Type | Meaning |
|---|---|---|
| `version` | integer | Schema version, currently `1`. Part of the spec hash. |
| `kind` | `"worker"` or `"service"` | Transient or persistent VM. Only `worker` is implemented first. |
| `entrypoint` | `{ path, args }` | `path` is the store path of the executable; `args` is a list of strings passed as argv, never through a shell. Fixed in the spec. |
| `packages` | list of store paths | Extra closures that must be present, beyond the entrypoint's own. |
| `vcpu` | integer | Virtual CPUs. |
| `memMiB` | integer | Guest memory, MiB. |
| `diskMiB` | integer | Writable scratch space, MiB (the overlay of the VM's store, and the workspace). |
| `deadlineS` | integer | Hard wall-clock limit, seconds. |
| `network` | string | Name of a network profile. The host defines what it allows. |
| `roles` | list of strings | Roles (OpenBao AppRoles) the VM may be given an identity for. |
| `workspace` | boolean | Whether the VM gets the run's workspace. |

Rules:

- **Data only, strictly validated.** Unknown fields are rejected. Store paths match `^/nix/store/[0-9a-z]{32}-[A-Za-z0-9+._?=-]+$`; names (`network`, `roles`) match `^[a-z0-9][a-z0-9-]{0,30}$`; integers have fixed upper bounds in the schema, and policy sets lower ones. No field is ever interpolated into shell or Nix code.
- **Not in the spec:** the hypervisor, kernel, host shares, devices, tap, vsock CID, credential paths, environment variables, and the run's inputs. These belong to the host (stocznia) or arrive at run time.
- **Inputs are not part of the spec.** Per-run data (prompt, repository, branch) reaches the VM as a size-limited input file at run time. The graph chooses inputs; it cannot change the spec.
- **Spec hash:** SHA-256 of the canonical JSON of the spec (sorted keys, no whitespace, UTF-8, integers only, as in RFC 8785). The slot a VM runs in is not part of the spec, so the hash is the same on every host.

## Who checks what

- **At registration**, rhysis-server reads the specs of a graph version and checks them against policy: limits, network profiles, roles, and who may trigger the graph. A version whose specs have not been built (stocznia ADR 0001) is not ready to run.
- **At run start**, it checks again for this trigger, and derives the capability for the run: the list of spec hashes the run may spawn, a child limit, and the roles. This extends the orchestrator token scoping in ADR 0007.
- **stocznia** checks every spawn against that capability and applies its own hard caps.
- **Widening** what a graph may ask for (a new role, an open network, more memory than policy allows) needs the captain's approval on Matrix; no answer means no.

## Considered Options

- **A named runtime from a host catalog** (the earlier draft, in the glossary). Rejected as the only model: the name is not covered by the graph version's hash, and the document is not portable to a host without the same catalog. A catalog of shared *profiles* can still exist as a library used at authoring time; it is resolved into a plain spec when the graph is built.
- **The spec in the node package's catalog entry only.** Rejected: it would not be covered by the version hash, and a node used twice with different roles would need two packages.
- **A full microvm.nix module in the node.** Rejected in stocznia ADR 0001: the author would control host-facing configuration.
- **The spec in the document node (chosen).** Covered by the version hash, readable by policy without evaluating Nix, portable.

## Consequences

- `DocumentNode` gains an optional `vm` field. The document type rejects unknown fields today, so engine, server and UI must understand `vm` before a document that has it is pushed; a document without it is unchanged.
- The compiler (ADR 0009) takes the spec from the node's Nix definition, and for a node that exists once per role, produces one spec per instance. Needs clarification: how a node instance receives its parameters (such as the role) is outside this ADR.
- Policy needs a place to be written down: allowed profiles per role, limits per trigger. Needs clarification: its format, in rhysis-server (TODO #19).
- The glossary entry **Runtime** now means the kind of execution host, described for a microVM by a **VM spec**. Needs clarification: what `rhysis-shell --runtime` takes when the host is a VM (the kind, with the spec from the document) is for the shell's CLI design.
- The graph's own `vm` spec is checked in the same way and is what rhysis-shell passes when it starts the graph VM.
