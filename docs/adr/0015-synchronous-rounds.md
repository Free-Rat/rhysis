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
The application owns the budget, evidence rules and recovery policy.

A subgraph remains an ordinary packaged command (ADR 0006). A node can invoke
an engine directly within its existing authority, or request a separately
admitted run. Use the latter when recovery needs a server record. Reuse the
same child ID and exact graph and inputs across parent attempts. On a lost
reply, reconcile the record before retrying. A new parent attempt cannot
refresh the budget. The parent fields in ADR 0008 help inspection. They
cannot authenticate a caller or authorize a child.

## Placement and lifetime

ADR 0013 limits the initial local service to fixtures. In a deployment that
explicitly permits trusted orchestration, the pinned, reviewed outer graph
may run locally to avoid holding an idle VM. It may also run isolated.
Directly invoked code shares its trust boundary. Keep customer code, agent
harnesses and publication credentials outside the local parent. Enforce each
child's required isolation independently. A waiting parent must leave capacity
for a child. Do not start a later round until earlier execution has stopped.

Cancellation is asynchronous. Record the request, stop further scheduling,
propagate the stop to active children and terminate descendants. Work may
progress during propagation. Confirm termination before reporting cancelled
or authorizing recovery. Preserve uncertainty when termination cannot be
verified. Requests already sent to external systems may still take effect.
The publisher must reconcile them separately.

## Consequences

The parent lives across rounds. Recovery needs an authenticated association
between the job, parent attempts and child records. An interrupted parent
must be able to find a surviving child. The existing run API is sufficient
to prototype the ordering. No generic continuation or operation-slot API is
required by this decision.
