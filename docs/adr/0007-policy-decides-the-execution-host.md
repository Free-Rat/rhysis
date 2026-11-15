---
status: proposed
---

# Policy, not the graph, decides the execution host

Most graphs will be written by agents. A graph document may **declare** the runtime it wants (`"runtime": "worker-vm"`), but whether it may have it is decided by **policy**: an allowlist of runtimes per trigger or author. A caller may override the declared runtime only with a stricter one. A graph can never choose its own isolation, in particular never `local` on the host, unless policy allows it.

rhysis-server is the single point that starts runs, and it applies its configured policy before it calls rhysis-shell. Because rhysis-shell is also used standalone (for example as the only command a local AI agent is allowed to run), it enforces the same policy file itself: a config owned by the host administrator and not writable by whoever invokes it. Runtimes are resolved by name from a Nix-built catalog of runtimes, as nodes are (ADR 0002).

## Considered Options

- **The graph picks its runtime.** Rejected: an agent-written graph could ask for the host.
- **Only the server enforces policy.** Rejected: rhysis-shell is also called directly, so it must not trust its caller.

## Consequences

- An orchestrator token given to a graph's host (so its nodes can spawn agent VMs) is scoped to the runtimes policy allows, and counts against the host's VM limit.
- Arguments to rhysis-shell are passed as an argument vector, never through a host shell string, so a caller can't append commands that run outside the isolated host.
