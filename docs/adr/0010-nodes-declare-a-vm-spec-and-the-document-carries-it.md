---
status: proposed
---

# Nodes declare a VM spec, and the graph document carries it

Extends ADR 0002, 0007 and 0009. A node that needs isolation (an agent, a check, a deploy) declares the VM it needs in its Nix definition, as **data**. The compiler copies that **VM spec** into the node's entry in the graph document, so the content-addressed graph version (ADR 0004) covers it, and the document stays portable: it does not depend on a catalog of runtimes on the host that runs it.

The design on the stocznia side (one template turns a spec into a VM, CI builds it, capabilities list spec hashes) is in the [stocznia ADRs 0001 and 0002](https://git.free-rat.dev/Free-Rat/stocznia/src/branch/main/docs/adr).

## The spec

A document node gains an optional `vm` field, and so does the document itself for the graph's own execution host (the graph VM, ADR 0007). The engine starts host processes only, so `rhysis run` refuses a document with a `vm` before any node starts, rather than dropping the isolation it asks for; `check`, `pin` and `bundle` accept it. How the engine inside a graph VM runs such a document is open (TODO #81). rhysis-server reads the spec for policy, and the node that asks for the VM carries the same spec.

| Field | Type | Meaning |
|---|---|---|
| `version` | integer | Schema version, currently `1`. Part of the spec hash. |
| `kind` | `"worker"` or `"service"` | Transient or persistent VM. Only `worker` is implemented first. |
| `entrypoint` | `{ path, args }` | `path` is the executable: a store path, or a path inside one (`/nix/store/<hash>-agent/bin/agent`); `args` is a list of strings passed as argv, never through a shell. Fixed in the spec. |
| `packages` | list of store paths | Extra closures that must be present, beyond the entrypoint's own. |
| `vcpu` | integer | Virtual CPUs. |
| `memMiB` | integer | Guest memory, MiB. |
| `diskMiB` | integer | Size of the guest's writable store layer, MiB. By default that layer is a disk volume of this size, not tmpfs. `0` means no writable store layer: the guest gets the read-only store only. |
| `deadlineS` | integer | Hard wall-clock limit, seconds. |
| `network` | string | Name of a network profile. The host defines what it allows. |
| `roles` | list of strings | Roles (OpenBao AppRoles) the VM may be given an identity for. |
| `workspace` | boolean | Whether the VM gets the run's workspace. |

Rules:

- **Data only, strictly validated.** Unknown fields are rejected, and every field is required: defaults are filled in by Nix when the spec is written, never by the parser, so the hash always covers every value. `kind` accepts both values; stocznia refuses a kind it cannot start yet, as an invalid spec. Store paths (`packages`) match `^/nix/store/[0-9a-z]{32}-[A-Za-z0-9+._?=-]+$`. `entrypoint.path` is a store path or a path inside one: it matches `^/nix/store/[0-9a-z]{32}-[A-Za-z0-9+._?=-]+(/[A-Za-z0-9+._?=-]+)*$`, so an empty segment or a trailing `/` is refused, and no segment may be `.` or `..`. Names (`network`, `roles`) match `^[a-z0-9][a-z0-9-]{0,30}$`. Integers have fixed bounds in the schema (`diskMiB` from 0, the others from 1), and lists have fixed lengths: at most 64 entrypoint args of at most 4096 bytes each with no NUL byte, 256 packages and 16 roles. The schema's bounds only reject nonsense values; the policy file (ADR 0011) is the real envelope rhysis-server enforces, and a host can tighten it. No field is ever interpolated into shell or Nix code.
- **Not in the spec:** the hypervisor, kernel, host shares, devices, tap, vsock CID, credential paths, environment variables, and the run's inputs. These belong to the host (stocznia) or arrive at run time.
- **Inputs are not part of the spec.** Per-run data (prompt, repository, branch) reaches the VM as a size-limited input file at run time. The graph chooses inputs; it cannot change the spec.
- **Spec hash:** SHA-256 of the canonical JSON of the spec (sorted keys, no whitespace, UTF-8, integers only, as in RFC 8785), written `sha256:<hex>` (lowercase hex) everywhere: graph documents, capabilities, logs and the CLI. The prefix names the algorithm. The spec names nothing host-specific (no tap, vsock CID or credential path; stocznia starts every run in its own namespaces from one runner per spec), so the hash is the same on every host.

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
- The spec is written **at the use site**: the node package ships a default spec, and the graph's Nix overrides fields per instance (`vm = agent.vm // { roles = [ "majtek" ]; memMiB = 2048; }`). Each document node is `{ package, vm }`; a role comes from `vm.roles` (one entry for now). There is no `params` field. Prompts, repositories and branches are run inputs, not parameters. The compiler (ADR 0009) copies the final spec into the document, and policy checks that data, so an override cannot exceed the envelope.
- Policy is a **declarative file in the factory's config repo, built by Nix and read by rhysis-server at start**, default deny: allowed network profiles per role, limits per trigger (`vcpu`, `memMiB`, `diskMiB`, `deadlineS`, maximum VMs), and which senders may start which graphs. It changes by a reviewed PR. A Matrix approval of a widening request is **one-shot**: it applies to that run only and never changes the policy file. The file schema is for its own ADR (TODO #19).
- The glossary entry **Runtime** means the kind of execution host. For a microVM the shell takes `--runtime vm --vm-spec <file.json>`, with the spec written out from the document (the graph's own `vm`, or a node's `vm`); the role and the run input are separate flags (`--role`, `--input`). The shell sends the spec, and stocznia computes the hash and checks it against the capability, so nothing the caller says is trusted. Other hosts use `--runtime local` or `--runtime container`.
- The graph's own `vm` spec is checked in the same way and is what rhysis-shell passes when it starts the graph VM.
