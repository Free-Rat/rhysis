---
status: accepted
depends-on: [fr-factory ADR 0004, rhysis ADR 0004, rhysis ADR 0007, rhysis ADR 0010]
---

# The server policy is a Nix-built JSON file, default deny

> See [proposed ADR 0013](0013-restricted-local-service.md) for restricted local admission and restart semantics.

Extends ADR 0007 and 0010. rhysis-server applies **policy**: the rules that decide which senders may start which graphs, and what the VM specs in those graphs may ask for (ADR 0010). ADR 0010 settled that policy is a declarative file in the factory's config repo, built by Nix, read by rhysis-server at start, default deny. This ADR fixes the file's format, its fields and bounds, how it is validated and evaluated, and how it relates to Matrix approvals.

## Format

The file is **JSON**, produced by Nix (`builtins.toJSON` over an attribute set), so the config repo's review and CI cover it and it is a store path on the host. rhysis-server takes it with `--policy <file>`. Without it the server starts with an **empty policy**, which denies every run that needs a VM or a trigger; running a graph without VM specs from localhost (ADR 0005) is unchanged.

> **Not enforced yet (TODO #79).** The server on `main` has no `--policy` and does not look at VM specs: it starts such a run as a process on its own host.

The file is **data only**. Unknown fields are rejected, as for the VM spec. Names (roles, profiles, triggers) match `^[a-z0-9][a-z0-9-]{0,30}$`, as in ADR 0010. Nothing in the file is interpolated into shell or Nix code.

## Schema (version 1)

Top level:

| Field | Type | Meaning |
|---|---|---|
| `version` | integer | Schema version, `1`. Required. |
| `roles` | map name to role | Roles (OpenBao AppRoles) a VM may be given an identity for. Required, `{}` for none. |
| `triggers` | map name to trigger | Who may start what, and with which limits. Required, `{}` for none. |

A file that leaves out `roles` or `triggers` is refused, not read as denying everything: a dropped section is more likely a mistake in the Nix than an intent. The empty policy is what applies when no file is configured at all.

A **role** says what a VM with that role may reach:

| Field | Type | Bounds | Meaning |
|---|---|---|---|
| `networks` | list of names | 1 to 16 entries | Network profiles a VM with this role may use. |

A **trigger** is a named way a run starts (a Matrix room, a webhook, the API). The server's own front ends identify the sender; the policy only says what each trigger may do.

| Field | Type | Bounds | Meaning |
|---|---|---|---|
| `kind` | `"matrix"`, `"webhook"` or `"api"` | | How the run is started. |
| `senders` | list of strings | 1 to 64 entries, each 1 to 256 characters | Allowed senders: Matrix user ids for `matrix`, token names for `webhook` and `api`. Exact match, no patterns. |
| `graphs` | list of strings | 1 to 64 entries | Allowed graphs, by ref name (ADR 0004). A ref is matched at run start, after it is resolved to a version. |
| `roles` | list of names | 0 to 16 entries | Roles a VM started under this trigger may carry. Each must exist in `roles`. |
| `limits` | object | see below | Ceilings for one run. |

`limits` bounds a run started by the trigger. All five fields are required, so a trigger never inherits a limit silently.

| Field | Type | Allowed range in the file | Meaning |
|---|---|---|---|
| `vcpu` | integer | 1 to 32 | Largest `vcpu` in any one VM spec. |
| `memMiB` | integer | 128 to 65536 | Largest `memMiB` in any one spec. |
| `diskMiB` | integer | 64 to 262144 | Largest `diskMiB` in any one spec. |
| `deadlineS` | integer | 1 to 86400 | Largest `deadlineS` in any one spec. |
| `maxVms` | integer | 0 to 64 | VMs a run may have alive at once, counting the graph VM and every VM it spawns (ADR 0007). |

The ranges are the schema's hard cap; they are looser than a sensible policy and exist so a typo cannot hand out an absurd limit. stocznia applies its own caps on top (ADR 0010). The VM spec schema has bounds of its own (ADR 0010); the two sets do different jobs. The spec schema's bounds only reject nonsense values in a spec; this file is the real envelope rhysis-server enforces, and each host can tighten it.

The first factory host (4 CPU threads, 8 GiB RAM) tightens them in its policy: no trigger allows more than `vcpu` 4, `memMiB` 4096 or `maxVms` 4. That matches stocznia's own limit of 4 VMs on that host (stocznia ADR 4). A larger host raises these numbers in its own policy, not in this schema.

The network profile `none` (no network) always exists and is allowed to every spec, with or without roles. Any other profile must be listed in the `networks` of each role the spec carries, and the spec must carry at least one role: a spec with no roles may use only `none`, since no role vouches for more.

## Validation of the file

rhysis-server validates the file when it loads it and refuses to start on any error, naming the path to the bad field. It checks types, ranges and names, that every role named in a trigger exists, that no key repeats, and that `senders` and `graphs` are non-empty, so an entry cannot mean "anyone" by being blank. A dry check runs the same code without starting a server (`rhysis-server policy check <file>`), so the config repo's CI can run it on the built file.

## Default deny and evaluation order

Anything the file does not say is denied. There are no deny rules, no patterns and no inheritance: every field is an allowlist or a ceiling, so entry order never matters and no entry can override another.

For a run request the checks run in this order, and the first failure ends the evaluation with a typed reason:

1. **Trigger.** The request's trigger exists and has the kind of the front end the request came through. Senders are only comparable within one kind.
2. **Sender.** The sender is in the trigger's `senders`.
3. **Graph.** The graph's ref is in the trigger's `graphs`.
4. **Each VM spec** in the resolved version (the graph's own `vm` and every node's `vm`):
   1. every entry of the spec's `roles` is in the trigger's `roles`;
   2. the spec's `network` is `none`, or the spec carries at least one role and `network` is in the `networks` of every role it carries;
   3. `vcpu`, `memMiB`, `diskMiB` and `deadlineS` are each at most the trigger's limit.
5. **Count.** The number of VMs the run can hold at once (the graph VM plus the version's VM nodes, a static upper bound) is at most `maxVms`.

The result is `allow`, or `deny` with the failing step, node and field. For steps 4 and 5 all failures of the version are collected, not only the first, so one widening request can cover them. A denial is never silent: it is returned to the caller and recorded on the run, or logged when no run was created.

## Registration and run start

The checks run twice, as ADR 0010 says, for different reasons.

- **At registration** (`POST /graphs`) the server does not know the trigger. It checks only what holds for every trigger: each spec is valid, and each `network` is `none` or in the `networks` of the spec's roles. It also reports, per trigger, whether the version would pass, as information. A version that fails for every trigger is still stored (versions are immutable content, ADR 0004) but is marked not runnable, with the reasons. This catches mistakes when an agent pushes, not when a human waits for a run. Registration never grants anything.
- **At run start** (`POST /graphs/{id}/runs` and each front end) the server runs the full evaluation for this trigger and sender against the policy loaded at that moment, then derives the capability for the run: spec hashes, the roles they carry, and `maxVms` as the run's total ceiling with the graph VM counted once. This is the check that counts.

A spawn request from a running graph is checked by stocznia against that capability (ADR 0010), not by re-reading the policy file.

## Widening requests

A graph that needs more than policy allows, in the **limits, roles or networks** of step 4 or 5, is not run. The server turns the collected failures into a widening request:

```json
{
  "run": "<run id>",
  "trigger": "matrix-ops",
  "sender": "@tomasz:matrix.example",
  "graph": "deploy-site",
  "version": "<hash>",
  "widen": [
    { "field": "memMiB", "node": "build", "asked": 4096, "limit": 2048 },
    { "field": "roles",  "node": "build", "asked": "deployer", "limit": null }
  ]
}
```

The request goes to the captain on Matrix (ADR 0010). It is **one-shot**: `approve` lets that one run proceed with exactly the listed fields at the asked values, and nothing else. `deny`, or no answer within the timeout, ends the run as denied. The approval is stored with the run, never in the policy file, and cannot be reused by another run, another version of the graph, or a retry. It cannot exceed the schema's hard caps. To make a widening permanent, a human changes the file in the config repo by a reviewed PR.

A sender or graph outside the trigger's lists (steps 1 to 3) is denied outright and gets no widening request: that is a question of who may do what, not of how much. The approval timeout is a server flag, not a policy field, so the file holds no operational settings.

## Reload

The file is read **once, at start**. There is no file watcher and no reload endpoint. A new policy is a new Nix build, rolled out by restarting rhysis-server on switch. A run that has started keeps the capability it was given and finishes under it. Local runs must end when the server stops (fr-factory ADR 0004; TODO #83, today the engine keeps running). Whether a run in a VM survives a restart is a separate decision (TODO stocznia#16). If the new file is invalid the server does not start, and the failure shows at activation.

## Example

Nix, in the config repo:

```nix
{
  services.rhysis-server.policy = {
    version = 1;
    roles = {
      majtek   = { networks = [ "forgejo" ]; };
      deployer = { networks = [ "forgejo" "internet" ]; };
    };
    triggers = {
      matrix-ops = {
        kind = "matrix";
        senders = [ "@tomasz:matrix.example" ];
        graphs = [ "agent-task" "deploy-site" ];
        roles = [ "majtek" ];
        limits = { vcpu = 4; memMiB = 4096; diskMiB = 20480; deadlineS = 3600; maxVms = 3; };
      };
      forgejo-push = {
        kind = "webhook";
        senders = [ "forgejo-push" ];
        graphs = [ "agent-task" ];
        roles = [ "majtek" ];
        limits = { vcpu = 2; memMiB = 2048; diskMiB = 10240; deadlineS = 1800; maxVms = 1; };
      };
    };
  };
}
```

The module writes `builtins.toJSON` of that set to the file passed to `--policy`.

Reading it: `@tomasz` on Matrix may start `agent-task` and `deploy-site`, with VMs of up to 4 vCPU and 4 GiB, carrying only the `majtek` role, whose VMs may use the `forgejo` profile (and `none`). A `deploy-site` node asking for the `deployer` role under `matrix-ops` fails step 4.1; the server sends a widening request, and one approval lets that single run use `deployer`. The `forgejo-push` webhook may start only `agent-task`, with one VM of 2 GiB; a push that tries to start `deploy-site` is denied at step 3 with no widening request.

## Considered Options

- **Rego, Cedar or another policy language.** Rejected: the rules are lists and ceilings; a dependency and a language buy nothing, and the file stays easy for Nix to emit and for a human to read in a diff.
- **YAML or TOML.** Rejected: Nix produces JSON natively and the server already reads JSON documents.
- **The server evaluates a Nix module at start.** Rejected: it would need Nix at run time, and the result would not be checkable by a plain schema.
- **Policy in the state directory, edited through the API.** Rejected: changes would skip review, and an agent that can call the API could widen itself. This is the point of ADR 0010.
- **Hot reload (file watcher or signal).** Rejected for now: a restart is cheap on one host, and a half-applied policy is worse than a short outage. Revisit if restarts disturb running graphs.
- **Allow and deny rules with patterns.** Rejected: ordering and overlap make it hard to say what is allowed. Allowlists and ceilings only.
- **Graphs allowed by exact version hash as well as by ref.** Rejected: a hash allowlist needs a policy PR for every graph change, which defeats refs.
- **A schedule trigger kind.** Not now: rhysis has no scheduler yet. The kind is added together with one.
- **Limits per role instead of per trigger.** Rejected: limits follow who asked (a webhook is not the captain); roles follow what a VM may reach. Each is on its own axis.

## Consequences

- rhysis-server gains a policy loader, the evaluation above, `policy check`, and a widening request on the Matrix front end. The policy types live in `crates/core`, so tests and the config repo's CI share them.
- Every VM-running graph needs a trigger entry before it can run on the home server. A new graph, sender or role is a PR to the config repo; this is the intended friction.
- The graph resource in the API gains a runnable mark with reasons (TODO #19).
- `version` leaves room to change the schema; the server accepts only versions it knows and says which it supports.
- The glossary gains **Policy**, **Trigger** and **Widening request**.
