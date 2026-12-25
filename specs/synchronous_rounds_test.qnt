// Traces through synchronous_rounds.qnt. The exhaustive check covers `adr`.
// These show that useful states are reachable and that each invariant can fail.
module synchronous_rounds_test {
  import synchronous_rounds(
    BUDGET = 3, ATTEMPTS = 3, CAPACITY = 3, OTHER_PARENTS = 2
  ).* from "./synchronous_rounds"

  pure def child(round: int): Id = { round: round, variant: 0 }

  action initWith(rules: Rules): bool = state' = initial(rules)

  // Admit and start a child for a waiting parent.
  run begin(id: Id, attempt: int): bool = serve(id, attempt, true).then(spawn(id))

  run finish(id: Id, decision: Decision): bool =
    endEngine(id, Decided(decision)).then(recordEnd(id))

  run oneRound(id: Id, attempt: int, decision: Decision): bool =
    begin(id, attempt).then(finish(id, decision)).then(serve(id, attempt, true))

  // --- Reachable under the ADR ----------------------------------------------

  run approvalTest = init
    .then(startParent)
    .then(oneRound(child(1), 1, Correct))
    .then(oneRound(child(2), 1, Approve))
    .expect(state.parent.phase == Approved and safe)

  run exhaustionTest = init
    .then(startParent)
    .then(oneRound(child(1), 1, Correct))
    .then(oneRound(child(2), 1, Correct))
    .then(oneRound(child(3), 1, Correct))
    .expect(state.parent.phase == Exhausted and safe)
    // A replacement replays the records and starts nothing.
    .then(startParent)
    .then(serve(child(1), 2, true))
    .then(serve(child(2), 2, true))
    .then(serve(child(3), 2, true))
    .expect(state.parent.phase == Exhausted and spawnsOf(ids) == 3 and safe)

  run recoveryAfterLostReplyAndParentDeathTest = init
    .then(startParent)
    .then(serve(child(1), 1, false))
    .then(spawn(child(1)))
    .then(killParent)
    .then(startParent)
    .then(serve(child(1), 2, true))
    .then(finish(child(1), Approve))
    .then(serve(child(1), 2, true))
    .expect(state.parent == { attempt: 2, phase: Approved } and spawnsOf(ids) == 1 and safe)

  run reattachAfterServerRestartTest = init
    .then(startParent)
    .then(begin(child(1), 1))
    .then(crash)
    .then(restart)
    .then(serve(child(1), 1, true))
    .expect(state.parent.phase == GaveUp)
    .then(reconcile(child(1), true))
    .then(startParent)
    .then(finish(child(1), Approve))
    .then(serve(child(1), 2, true))
    .expect(state.parent.phase == Approved and safe)

  run cancellationTest = init
    .then(startParent)
    .then(begin(child(1), 1))
    .then(startDescendant(child(1)))
    .then(requestCancel)
    .then(killParent)
    .then(sendStop(child(1)))
    .then(endEngine(child(1), Broken))
    .then(reportUnverified)
    .then(endDescendants(child(1)))
    .then(confirmCancelled)
    .then(startParent)
    .then(serveInventedId(false))
    .expect(state.cancel.phase == Cancelled and ids == Set(child(1)) and safe)

  run stubbornDescendantStaysUnverifiedTest = init
    .then(startParent)
    .then(begin(child(1), 1))
    .then(startDescendant(child(1)))
    .then(requestCancel)
    .then(killParent)
    .then(sendStop(child(1)))
    .then(endEngine(child(1), Broken))
    .then(reportUnverified)
    .then(confirmCancelled.fail())

  // --- Left open by the ADR, no invariant broken ----------------------------

  // An approval read after the request leaves the job approved and cancelled.
  run approvedAndCancelledTest = init
    .then(startParent)
    .then(begin(child(1), 1))
    .then(requestCancel)
    .then(finish(child(1), Approve))
    .then(serve(child(1), 1, true))
    .then(confirmCancelled)
    .expect(state.parent.phase == Approved and state.cancel.phase == Cancelled and safe)

  pure val unsupervised: State = {
    ...initial(adr),
    parent: { attempt: 1, phase: Waiting(child(1)) },
    requests: Set({ id: child(1), attempt: 1 }),
    children: Map(
      child(1) -> { ...newChild, status: Running, supervised: false, engine: true, spawns: 1 }
    ),
  }

  // The parent waits on a record that no longer changes. The flake check starts
  // from `unsupervised` and shows that no unattended step ends the wait.
  run lostSupervisorTest = init
    .then(startParent)
    .then(begin(child(1), 1))
    .then(loseSupervisor(child(1)))
    .expect(state == unsupervised and not(waitIsSupervised) and safe)

  action initUnsupervised = state' = unsupervised
  val stillWaiting = state.parent == unsupervised.parent

  // One rule that would close the gap. The flake check covers all its states.
  action initReported = state' = initial({ ...adr, lostSupervisorIsUncertain: true })
  val safeAndSupervised = safe and waitIsSupervised

  run reportedSupervisorLossTest = initReported
    .then(startParent)
    .then(begin(child(1), 1))
    .then(loseSupervisor(child(1)))
    .then(serve(child(1), 1, true))
    .expect(state.parent.phase == GaveUp and safeAndSupervised)

  // A failed child ends every later attempt too, with the budget unspent.
  run failedChildBlocksTheJobTest = init
    .then(startParent)
    .then(begin(child(1), 1))
    .then(endEngine(child(1), Broken))
    .then(recordEnd(child(1)))
    .then(serve(child(1), 1, true))
    .then(startParent)
    .then(serve(child(1), 2, true))
    .expect(state.parent == { attempt: 2, phase: GaveUp } and safe)

  // --- Weak readings of the ADR that break an invariant ---------------------

  run descendantOutlivesSuccessTest = initWith({ ...adr, successOnEngineExit: true })
    .then(startParent)
    .then(begin(child(1), 1))
    .then(startDescendant(child(1)))
    .then(finish(child(1), Correct))
    .then(serve(child(1), 1, true))
    .then(begin(child(2), 1))
    .expect(broken == Set("roundsDoNotOverlap"))

  run retryOutsideTheBudgetTest = initWith({ ...adr, retryFailedRound: true })
    .then(startParent)
    .then(begin(child(1), 1))
    .then(endEngine(child(1), Broken))
    .then(recordEnd(child(1)))
    .then(serve(child(1), 1, true))
    .then(oneRound({ round: 1, variant: 1 }, 1, Correct))
    .then(oneRound(child(2), 1, Correct))
    .then(begin(child(3), 1))
    .expect(broken == Set("startedOnce", "withinBudget"))

  // The failed record says nothing about the engine that survived the server.
  run retryAfterRestartTest =
    initWith({ ...adr, retryFailedRound: true, restartMeansFailed: true })
      .then(startParent)
      .then(begin(child(1), 1))
      .then(crash)
      .then(restart)
      .then(serve(child(1), 1, true))
      .then(oneRound({ round: 1, variant: 1 }, 1, Correct))
      .then(begin(child(2), 1))
      .expect(broken == Set("startedOnce", "roundsDoNotOverlap"))

  run replacementEscapesCancellationTest = initWith({ ...adr, cancelOneAttempt: true })
    .then(startParent)
    .then(requestCancel)
    .then(killParent)
    .then(startParent)
    .then(serve(child(1), 2, true))
    .expect(broken == Set("cancelAdmitsNothing"))

  run inventedIdEscapesCancellationTest = initWith({ ...adr, cancelOneAttempt: true })
    .then(startParent)
    .then(requestCancel)
    .then(serveInventedId(false))
    .expect(broken == Set("cancelAdmitsNothing"))

  run cancelledBetweenAdmissionAndSpawnTest =
    initWith({ ...adr, cancelledIgnoresStarting: true })
      .then(startParent)
      .then(serve(child(1), 1, true))
      .then(requestCancel)
      .then(killParent)
      .then(confirmCancelled)
      .then(spawn(child(1)))
      .expect(broken == Set("cancelledIsStopped"))

  // Two outer parents fill a capacity that would suffice for either one.
  run parentsStarveTheirChildrenTest = initWith({ ...adr, queueWhenFull: true })
    .then(changeOtherParents(1))
    .then(changeOtherParents(1))
    .then(startParent)
    .then(serve(child(1), 1, true))
    .expect(broken == Set("waitCanEnd"))

  // --- Designs the ADR rejects ----------------------------------------------

  run childIdPerAttemptTest = initWith({ ...adr, childIdPerAttempt: true })
    .then(startParent)
    .then(begin({ round: 1, variant: 1 }, 1))
    .then(killParent)
    .then(startParent)
    .then(begin({ round: 1, variant: 2 }, 2))
    .expect(broken == Set("startedOnce"))

  run childSubmitsSuccessorTest = initWith({ ...adr, childSubmitsSuccessor: true })
    .then(startParent)
    .then(begin(child(1), 1))
    .then(submitSuccessor(child(1)))
    .then(serve(child(2), 1, false))
    .then(spawn(child(2)))
    .expect(broken == Set("roundsDoNotOverlap"))

  run unknownBecomesApprovalTest = initWith({ ...adr, approveUnlessCorrect: true })
    .then(startParent)
    .then(begin(child(1), 1))
    .then(crash)
    .then(restart)
    .then(serve(child(1), 1, true))
    .expect(broken == Set("approvalIsEarned"))

  run cancelledOnStopSentTest = initWith({ ...adr, cancelledOnStopSent: true })
    .then(startParent)
    .then(begin(child(1), 1))
    .then(requestCancel)
    .then(killParent)
    .then(sendStop(child(1)))
    .then(confirmCancelled)
    .expect(broken == Set("cancelledIsStopped"))
}
