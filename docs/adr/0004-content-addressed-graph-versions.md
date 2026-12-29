---
status: accepted
depends-on: [rhysis ADR 0001]
---

# Graph versions are immutable and content-addressed

A pushed graph is stored as a **graph version** whose ID is the hash of its normalized document. Editing produces a new version; every run references exactly the version it ran; identical pushes collapse. Each version records an optional `parent` hash from the start, so history exists before anything uses it.

The goal is an agent and a human editing the same graph together. That arrives later as named, mutable **refs** pointing at versions, advanced with compare-and-swap ("move only if it still points at `<hash>`"), so concurrent edits fail loudly instead of overwriting each other. Immutable versions are the primitive refs are built on.

## Considered Options

- **Mutable graphs with stable IDs, snapshotted per run.** Rejected: a link an agent hands a human could silently change underneath them, and every run needs a copy.
