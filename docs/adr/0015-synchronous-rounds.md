---
status: proposed
---

# Compose bounded rounds with synchronous child runs

A graph can decide that another round is necessary while its last node is
still alive. If that node submits the next round and exits, a lost reply can
leave a failed predecessor and a running successor. Waiting for predecessor
success would also reject legitimate recovery after an interrupted request.

## Decision

Use an outer graph with a bounded sequence of synchronous wrappers for the
supervised correction loop. Generate the sequence ahead of time (ADR 0009).
Each wrapper waits for one server-managed child. A successful child returns
a decision that selects either the next wrapper or the terminal result.
An unknown result, failed child or exhausted budget cannot imply approval.

The server reports what happened to a child: its decision, failed, uncertain,
refused or cancelled. The pinned, reviewed parent graph decides what follows:
the next round, a repeat, asking again or stopping. It owns the budget, the
evidence rules, retries and timeouts. A repeat is a new run with a new ID.

A subgraph remains an ordinary packaged command (ADR 0006). A node can invoke
an engine directly within its existing authority, or request a separately
admitted run. Use the latter when recovery needs a server record. Reuse the
same child ID and exact graph and inputs across parent attempts. On a lost
reply, reconcile the record before repeating the request. A new parent
attempt may reattach to the same child but cannot refresh the budget. The
parent fields in ADR 0008 help inspection. They cannot authenticate a caller
or authorize a child.

## Placement and lifetime

ADR 0013 limits the initial local service to fixtures. In a deployment that
explicitly permits trusted orchestration, the pinned, reviewed outer graph
may run locally to avoid holding an idle VM. It may also run isolated.
Directly invoked code shares its trust boundary. Keep customer code, agent
harnesses and publication credentials outside the local parent. Enforce each
child's required isolation independently.

If no slot is free, the server refuses the child and says so. The parent
decides whether to ask again. The server never queues children, because
waiting parents could then hold every slot. A child has finished only once
all its processes are proven gone, since descendants can outlive the engine.
The parent must not start a later round or a repeat before that. When a run
loses its supervisor, its record becomes uncertain at once and the waiting
parent is told. A record left as running would keep the parent waiting
forever.

Cancellation is asynchronous and covers the whole job, including replacement
parents. Record the request, stop further scheduling, propagate the stop to
active children and terminate descendants. Work may progress during
propagation. Wait for a launch already in progress and stop it like any other
child, so that no process starts after the report. Confirm termination before
reporting cancelled or authorizing recovery. Preserve uncertainty when
termination cannot be verified. If a child approves after the request,
cancellation wins and the job does not end as approved. Requests already sent
to external systems may still take effect. The publisher must reconcile them
separately.

## Consequences

The parent lives across rounds. Recovery needs an authenticated association
between the job, parent attempts and child records. An interrupted parent
must be able to find a surviving child. The existing run API is sufficient
to prototype the ordering. No generic continuation or operation-slot API is
required by this decision.
