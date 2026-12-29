---
status: proposed
---

# Restrict local service execution to approved fixtures

This is the initial fixture profile. [ADR 0015](0015-synchronous-rounds.md) describes the separate conditions for trusted orchestration.

A loopback listener can receive requests from other processes on the host.
Local execution gives the program the service account's authority. This profile
therefore narrows ADR 0011 for persistent services. The direct engine CLI and
ordinary development profile retain their existing interfaces.

## Admission

Authenticate every route, including history, events, UI and retry lookups.
Authorize the requested operation before revealing whether a run exists.
The deployment supplies an immutable mapping from allowed refs to exact graph
versions. Check the resolved version on every new launch, including follow-ups.
Deny missing approvals, mutable overrides, registration and inline execution.
Preserve the policy checks of ADR 0011. Its localhost exemption cannot authorize
a launch in this profile.

Only trusted fixtures with pinned dependencies may execute locally. Keep
service credentials away from child processes. Exclude customer credentials,
agent harnesses and customer code. A VM requirement cannot fall back to local.

## Lifetime

The server owns the local run and starts the engine through a synchronous,
stateless rhysis-shell with an explicit local runtime (ADR 0006). Disconnecting
a client leaves the run alive. Server shutdown, including a policy restart,
stops local work. This overrides the restart assumption in ADR 0011 for local
runs. Losing the engine must also stop its descendants.

Allow one server writer per state directory. After interruption, require proof
of termination before recovery. A terminal database status cannot establish
that processes stopped or remote effects failed. Preserve uncertain work under
[ADR 0014](0014-catalog-history-and-retention.md). This decision leaves VM
session ownership after a lost connection to ADR 0012 and its separate review.
