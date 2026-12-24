---
status: proposed
---

# Bind each run to immutable catalog history and retain unresolved deployments

Changing the current catalog can change how a past run appears. A historical
view also needs to survive garbage collection. Recovery has a stronger
requirement because it may need the original executable closure.

## Identity and evidence

Nix builds the catalog (ADR 0002). The server imports immutable versions into
its database and binds each run to its catalog and graph version. The engine
still consumes files. Policy remains deployment input. The graph identity in
ADR 0004 suffices only when packages pin their executable dependencies,
including imported code. Reject ambient implementation overrides in the
[restricted profile](0013-restricted-local-service.md).

Before spawning, durably record the binding and a self-contained redacted
bundle with the interfaces and schemas needed to interpret the run. Serve
history from that evidence (ADR 0005). Mark missing legacy evidence as unknown.
A saved binding conveys no authority to start another run.

## Retention and upgrade

Before admitting the first run, establish one automatic Nix GC root for the
deployment's graph artifacts, engine and shell. Fail closed if protection or
durable recording fails. Hold the root while any work remains unresolved,
including uncertain effects after a failure.

A newer deployment may inspect this state read-only. It may neither migrate
the database nor admit independent work until the operator reconciles under
current authorization or explicitly records abandonment. Inspection creates
no root. Release the automatic root only after resolving all holds. Keep
explicit research pins independent. GC roots protect local files from normal
collection and provide no backup against disk loss.
