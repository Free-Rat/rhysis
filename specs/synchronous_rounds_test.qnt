// Traces through synchronous_rounds.qnt. The exhaustive check covers `adr` within
// the bounds below. These show that useful states are reachable and that each
// invariant can fail.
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

  // The attempt ends for lack of a slot. Its request arrives again and the child
  // runs with no parent waiting for it.
  run refusedChildStartsLaterTest = init
    .then(changeOtherParents(1))
    .then(changeOtherParents(1))
    .then(startParent)
    .then(serve(child(1), 1, true))
    .expect(state.parent.phase == GaveUp and ids == Set())
    .then(serve(child(1), 1, false))
    .then(spawn(child(1)))
    .expect(state.parent.phase == GaveUp and spawnsOf(ids) == 1 and safe)

  // The ADR does not say what happens. If the record stays "running", the parent
  // waits forever, even after the child has approved and exited.
  run lostSupervisorTest = init
    .then(startParent)
    .then(begin(child(1), 1))
    .then(loseSupervisor(child(1)))
    .then(endEngine(child(1), Decided(Approve)))
    .then(serve(child(1), 1, true))
    .expect(parentWaits and not(waitIsSupervised) and safe)

  // One rule that would end the wait. The flake check covers its states too.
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
    .expect(broken == Set("endIsProven"))
    .then(serve(child(1), 1, true))
    .then(begin(child(2), 1))
    .expect(broken == Set("endIsProven", "roundsDoNotOverlap"))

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
  // Only a retry turns that into a second start and an overlap.
  run retryAfterRestartTest =
    initWith({ ...adr, retryFailedRound: true, restartMeansFailed: true })
      .then(startParent)
      .then(begin(child(1), 1))
      .then(crash)
      .then(restart)
      .expect(broken == Set("endIsProven"))
      .then(serve(child(1), 1, true))
      .then(oneRound({ round: 1, variant: 1 }, 1, Correct))
      .then(begin(child(2), 1))
      .expect(broken == Set("endIsProven", "startedOnce", "roundsDoNotOverlap"))

  run replacementEscapesCancellationTest = initWith({ ...adr, cancelOneAttempt: true })
    .then(startParent)
    .then(requestCancel)
    .then(killParent)
    .then(startParent)
    .then(serve(child(1), 2, true))
    .expect(broken == Set("cancelAdmitsNothing"))

  // --- Queueing instead of refusing, an open choice -------------------------

  // Three outer parents fill a capacity that would suffice for any one of them.
  run parentsStarveTheirChildrenTest = initWith({ ...adr, queueWhenFull: true })
    .then(changeOtherParents(1))
    .then(changeOtherParents(1))
    .then(startParent)
    .then(serve(child(1), 1, true))
    .expect(not(waitCanEnd) and safe)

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

  // The child did approve, but its record is uncertain when the parent reads it.
  run unknownBecomesApprovalTest = initWith({ ...adr, approveUnlessCorrect: true })
    .then(startParent)
    .then(begin(child(1), 1))
    .then(endEngine(child(1), Decided(Approve)))
    .then(crash)
    .then(restart)
    .then(serve(child(1), 1, true))
    .expect(broken == Set("approvalIsEarned"))

  // The record says approved, but the child failed and its event log is lost.
  run lostLogBecomesApprovalTest = initWith({ ...adr, lostLogMeansApproved: true })
    .then(startParent)
    .then(begin(child(1), 1))
    .then(endEngine(child(1), Broken))
    .then(crash)
    .then(restart)
    .then(reconcile(child(1), false))
    .then(serve(child(1), 1, true))
    .expect(broken == Set("approvalIsEarned"))

  // The child is admitted before the request and starts even after the report.
  run spawnAfterCancelTest = initWith({ ...adr, spawnIgnoresCancel: true })
    .then(startParent)
    .then(serve(child(1), 1, true))
    .then(requestCancel)
    .then(killParent)
    .then(confirmCancelled)
    .then(spawn(child(1)))
    .expect(broken == Set("cancelStartsNothing", "cancelledIsStopped"))

  run lostSupervisorEndsTheRunTest = initWith({ ...adr, lostSupervisorMeansEnded: true })
    .then(startParent)
    .then(begin(child(1), 1))
    .then(loseSupervisor(child(1)))
    .then(recordEnd(child(1)))
    .expect(broken == Set("endIsProven"))

  // The report is wrong even if the unseen tree happens to be gone.
  run lostSupervisorConfirmsCancelTest = initWith({ ...adr, lostSupervisorMeansEnded: true })
    .then(startParent)
    .then(begin(child(1), 1))
    .then(requestCancel)
    .then(killParent)
    .then(loseSupervisor(child(1)))
    .then(endEngine(child(1), Broken))
    .then(confirmCancelled)
    .expect(broken == Set("cancelledIsStopped"))

  run cancelledOnStopSentTest = initWith({ ...adr, cancelledOnStopSent: true })
    .then(startParent)
    .then(begin(child(1), 1))
    .then(requestCancel)
    .then(killParent)
    .then(sendStop(child(1)))
    .then(confirmCancelled)
    .expect(broken == Set("cancelledIsStopped"))
}
