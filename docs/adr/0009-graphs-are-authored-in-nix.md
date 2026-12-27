---
status: accepted
depends-on: [rhysis ADR 0002]
replaces: [rhysis ADR 0001 (authoring format)]
---

# Graphs are authored in Nix; the graph document is their compiled form

Supersedes in part ADR 0001. Agents will write nearly all graphs, including edits, and humans mostly read and review them; editing on the canvas is not a goal any more, and generated graphs are read-only there. Nodes and runtimes are already Nix, so graphs are authored in Nix too. The JSON **graph document** stays as the compiled form: the engine runs it and the UI shows it, so neither changes, and nobody edits it by hand.

What Nix brings: nodes and runtimes referenced as derivations instead of names, so store paths are pinned (the next step named in ADR 0002); functions for repeated structure, such as a bounded review loop unrolled with `lib.genList`; and type checks at evaluation time when graphs are written as modules.

Nix is never evaluated on the server's request path (ADR 0002 stands). Static graphs are flake outputs built ahead of time. A graph an agent writes at runtime is evaluated inside that run's execution host, never on the host machine: agent-written Nix is untrusted input. `rhysis check` on the generated document keeps structured validation errors for agents.

## Considered Options

- **JSON as the source (ADR 0001).** Kept as the compiled form only: without canvas editing, its advantage over Nix is gone, and it lacks functions and pinning.
- **A typed config language (CUE, Nickel, Dhall, Pkl).** Rejected for now: another toolchain, while Nix is already required for nodes.

## Consequences

- Bounded loops need no engine change: unrolled rounds after an exit are skipped by the existing unselected-branch rule, and a node joining the rounds takes each round's result as an optional input. Real cycles stay deferred.
- Each node in the compiled document should record the Nix source location it came from, so a reviewer can jump from the graph to its definition.
