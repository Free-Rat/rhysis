// Bounded correction rounds with synchronous child runs (ADR 0015).
//
// One job: successive attempts of an outer graph walk a fixed sequence of
// wrappers. Each wrapper asks the server for its child and waits for the
// decision. Invariants and the ADR sentences they come from:
//
//   startedOnce         "Reuse the same child ID [...] across parent attempts."
//   roundsDoNotOverlap  "Do not start a later round until earlier execution has stopped."
//   withinBudget        "A new parent attempt cannot refresh the budget."
//   approvalIsEarned    "An unknown result, failed child or exhausted budget cannot
//                       imply approval."
//   endIsProven         "Preserve uncertainty when termination cannot be verified."
//   cancelAdmitsNothing "Record the request, stop further scheduling"
//   cancelStartsNothing the same sentence, for children admitted before the request
//   cancelledIsStopped  "Confirm termination before reporting cancelled"
//
// "A waiting parent must leave capacity for a child" is not modelled as written:
// under `adr` no slot is reserved. A child without a slot is refused and the
// parent attempt ends, which issue #96 allows.
//
// Assumptions that keep the model finite:
// - A request, once sent, may reach the server never, late or repeatedly, also
//   after its sender died. A reply arrives at once or is lost.
// - A dead parent leaves only late requests and an occupied slot (`otherParents`).
// - While a child has its supervisor, the server can see its real processes, also
//   after a restart.
// - Checking for a cancellation, starting the process and recording it is one
//   atomic step (`spawn`). An implementation must make it so, or wait for a launch
//   in progress before it confirms a cancellation (issue #97). In the second case
//   that launch still breaks `cancelStartsNothing`, but not `cancelledIsStopped`.
// - Graph hashes, inputs and authentication are out of scope. Before
//   cancellation nobody invents child IDs: the server does not enforce the budget.
// - Safety only. Nothing here shows that a job makes progress.
//
// `nix build path:.#checks.<system>.specs -L` searches every reachable state within
// the bounds of the instance in synchronous_rounds_test.qnt.

module synchronous_rounds {
  const BUDGET: int
  const ATTEMPTS: int
  const CAPACITY: int
  const OTHER_PARENTS: int

  // Each flag replaces the behaviour in `adr` with a weaker or wrong one.
  type Rules = {
    childIdPerAttempt: bool, // the child ID depends on the parent attempt
    childSubmitsSuccessor: bool, // a live child posts the next round itself
    successOnEngineExit: bool, // success is recorded while descendants may live
    retryFailedRound: bool, // a failed child is replaced under a second ID
    restartMeansFailed: bool, // a restart records unfinished children as failed
    approveUnlessCorrect: bool, // any end other than "correct" is the terminal result
    lostLogMeansApproved: bool, // a decision lost with the event log counts as approval
    cancelOneAttempt: bool, // only requests of the cancelled parent attempt are refused
    cancelledOnStopSent: bool, // a delivered stop counts as termination
    spawnIgnoresCancel: bool, // children admitted before a cancellation still start
    lostSupervisorMeansEnded: bool, // a dead supervisor counts as proof of the end
    queueWhenFull: bool, // a child without a slot waits instead of being refused
    // Not in the ADR and not weaker: the record of a child whose supervisor died
    // becomes uncertain at once instead of staying "running".
    lostSupervisorIsUncertain: bool,
  }

  pure val adr: Rules = {
    childIdPerAttempt: false,
    childSubmitsSuccessor: false,
    successOnEngineExit: false,
    retryFailedRound: false,
    restartMeansFailed: false,
    approveUnlessCorrect: false,
    lostLogMeansApproved: false,
    cancelOneAttempt: false,
    cancelledOnStopSent: false,
    spawnIgnoresCancel: false,
    lostSupervisorMeansEnded: false,
    queueWhenFull: false,
    lostSupervisorIsUncertain: false,
  }

  type Decision = Approve | Correct
  type Outcome = NoOutcome | Decided(Decision) | Broken

  // What the server has durably recorded about a child.
  type Status = Queued | Starting | Running | Succeeded(Decision) | Failed | Uncertain

  // `variant` is 0 for the round's stable ID.
  type Id = { round: int, variant: int }

  // The process tree is the engine and its descendants. It outlives the server,
  // and `status` may lag behind it.
  type Child = {
    status: Status,
    supervised: bool, // the server can see the tree, or an operator proved its end
    engine: bool,
    descendants: bool,
    outcome: Outcome,
    stopSent: bool,
    spawns: int,
    admittedAfterCancel: bool,
  }

  pure val newChild: Child = {
    status: Starting,
    supervised: true,
    engine: false,
    descendants: false,
    outcome: NoOutcome,
    stopSent: false,
    spawns: 0,
    admittedAfterCancel: false,
  }

  type Phase = Down | Waiting(Id) | Approved | Exhausted | GaveUp
  type CancelPhase = NotRequested | Stopping | Unverified | Cancelled
  type Reply = Record(Status) | Refused

  type State = {
    rules: Rules,
    parent: { attempt: int, phase: Phase },
    requests: Set[{ id: Id, attempt: int }],
    children: Id -> Child,
    serverUp: bool,
    // `attempt` is the parent attempt when the phase last changed, `spawns` the
    // number of children ever started when cancellation was requested.
    cancel: { phase: CancelPhase, attempt: int, spawns: int },
    // Slots held by other outer parents, each waiting for a child of its own.
    otherParents: int,
  }

  var state: State

  pure def alive(c: Child): bool = c.engine or c.descendants

  // What the server may conclude. Without a supervisor it cannot read `alive`.
  pure def provenGone(rules: Rules, c: Child): bool =
    if (c.supervised) not(alive(c)) else rules.lostSupervisorMeansEnded

  // The server cannot free the slot of a child whose end it has not verified.
  pure def holdsSlot(c: Child): bool =
    alive(c) or Set(Starting, Running, Uncertain).contains(c.status)

  val ids = state.children.keys()

  val parentWaits = match state.parent.phase {
    | Waiting(_) => true
    | _ => false
  }

  val childSlots = ids.filter(id => holdsSlot(state.children.get(id))).size()

  val freeSlots =
    CAPACITY - state.otherParents - childSlots - (if (parentWaits) 1 else 0)

  def spawnsOf(some: Set[Id]): int =
    some.fold(0, (sum, id) => sum + state.children.get(id).spawns)

  // --- Parent ---------------------------------------------------------------

  pure def idFor(s: State, round: int): Id =
    { round: round, variant: if (s.rules.childIdPerAttempt) s.parent.attempt else 0 }

  // Entering a wait sends the request. Repeats and losses need no step of their
  // own: `requests` only grows and nothing forces a delivery.
  pure def waitFor(s: State, id: Id): State = {
    ...s,
    parent: { ...s.parent, phase: Waiting(id) },
    requests: s.requests.union(Set({ id: id, attempt: s.parent.attempt })),
  }

  pure def endAttempt(s: State, phase: Phase): State =
    { ...s, parent: { ...s.parent, phase: phase } }

  pure def receive(s: State, id: Id, reply: Reply): State = {
    pure val otherEnd = s.endAttempt(if (s.rules.approveUnlessCorrect) Approved else GaveUp)
    match reply {
      | Refused => s.endAttempt(GaveUp)
      | Record(status) => match status {
          | Succeeded(decision) =>
              if (decision == Approve) s.endAttempt(Approved)
              else if (id.round == BUDGET) s.endAttempt(Exhausted)
              else s.waitFor(s.idFor(id.round + 1))
          | Failed =>
              if (s.rules.retryFailedRound and id.variant == 0)
                s.waitFor({ ...id, variant: 1 })
              else otherEnd
          | Uncertain => otherEnd
          | _ => s
        }
    }
  }

  action startParent = all {
    not(parentWaits),
    state.parent.attempt < ATTEMPTS,
    freeSlots > 0,
    state' = {
      val replaced = { ...state, parent: { attempt: state.parent.attempt + 1, phase: Down } }
      replaced.waitFor(replaced.idFor(1))
    },
  }

  action killParent = all {
    parentWaits,
    state' = state.endAttempt(Down),
  }

  // --- Server ---------------------------------------------------------------

  def cancelCovers(attempt: int): bool = and {
    state.cancel.phase != NotRequested,
    state.rules.cancelOneAttempt implies attempt == state.cancel.attempt,
  }

  // Admission is one atomic step keyed by the child ID, so a repeated request
  // reads the existing record.
  action admitOrRead(id: Id, attempt: int, delivered: bool): bool = {
    val known = ids.contains(id)
    val full = freeSlots <= 0
    val refused = not(known) and
      (cancelCovers(attempt) or (full and not(state.rules.queueWhenFull)))
    val status =
      if (known) state.children.get(id).status else if (full) Queued else Starting
    val served =
      if (known or refused) state
      else {
        val child = {
          ...newChild,
          status: status,
          admittedAfterCancel: state.cancel.phase != NotRequested,
        }
        { ...state, children: state.children.put(id, child) }
      }
    all {
      state.serverUp,
      state' =
        if (delivered and state.parent == { attempt: attempt, phase: Waiting(id) })
          served.receive(id, if (refused) Refused else Record(status))
        else served,
    }
  }

  action serve(id: Id, attempt: int, delivered: bool): bool = all {
    state.requests.contains({ id: id, attempt: attempt }),
    admitOrRead(id, attempt, delivered),
  }

  // Whoever still acts for a cancelled job may invent an ID.
  action serveInventedId(delivered: bool): bool = all {
    state.cancel.phase != NotRequested,
    admitOrRead({ round: 1, variant: 100 }, 0, delivered),
  }

  action updateChild(id: Id, child: Child): bool =
    state' = { ...state, children: state.children.set(id, child) }

  val maySchedule =
    state.serverUp and (state.cancel.phase == NotRequested or state.rules.spawnIgnoresCancel)

  action dequeue(id: Id): bool = all {
    maySchedule,
    state.children.get(id).status == Queued,
    freeSlots > 0,
    updateChild(id, { ...state.children.get(id), status: Starting }),
  }

  // A cancelled job's child that never started ends without a process.
  action dropUnstarted(id: Id): bool = {
    val c = state.children.get(id)
    all {
      state.serverUp,
      state.cancel.phase != NotRequested,
      Set(Queued, Starting).contains(c.status),
      updateChild(id, { ...c, status: Failed }),
    }
  }

  // Separate from admission: a crash or a cancellation can come in between.
  action spawn(id: Id): bool = {
    val c = state.children.get(id)
    all {
      maySchedule,
      c.status == Starting,
      updateChild(id, { ...c, status: Running, engine: true, spawns: c.spawns + 1 }),
    }
  }

  pure def statusOf(outcome: Outcome): Status = match outcome {
    | Decided(decision) => Succeeded(decision)
    | _ => Failed
  }

  action recordEnd(id: Id): bool = {
    val c = state.children.get(id)
    val engineSeenToExit = c.supervised and not(c.engine)
    all {
      state.serverUp,
      c.status == Running,
      provenGone(state.rules, c) or (state.rules.successOnEngineExit and engineSeenToExit),
      updateChild(id, { ...c, status: statusOf(c.outcome) }),
    }
  }

  // The supervisor is killed before the tree has ended. The processes may go on.
  // The ADR does not say what happens. Here a running child stays "running".
  action loseSupervisor(id: Id): bool = {
    val c = state.children.get(id)
    val reported = state.serverUp and state.rules.lostSupervisorIsUncertain
    all {
      Set(Running, Uncertain).contains(c.status),
      alive(c),
      c.supervised,
      updateChild(id, {
        ...c, supervised: false, status: if (reported) Uncertain else c.status
      }),
    }
  }

  // An operator proves by other means that an unsupervised tree is gone.
  action operatorConfirmsEnd(id: Id): bool = {
    val c = state.children.get(id)
    all {
      state.serverUp,
      Set(Running, Uncertain).contains(c.status),
      not(c.supervised),
      not(alive(c)),
      updateChild(id, { ...c, supervised: true, status: Failed }),
    }
  }

  // Attach to a surviving engine, or prove the tree gone and take the decision
  // from the event log if that survived.
  action reconcile(id: Id, logSurvived: bool): bool = {
    val c = state.children.get(id)
    val attached = c.supervised and c.engine
    val withoutLog = if (state.rules.lostLogMeansApproved) Succeeded(Approve) else Failed
    val status =
      if (attached) Running else if (logSurvived) statusOf(c.outcome) else withoutLog
    all {
      state.serverUp,
      c.status == Uncertain,
      attached or provenGone(state.rules, c),
      updateChild(id, { ...c, status: status }),
    }
  }

  action crash = all {
    state.serverUp,
    state' = { ...state, serverUp: false },
  }

  action restart = {
    val lost = if (state.rules.restartMeansFailed) Failed else Uncertain
    all {
      not(state.serverUp),
      state' = {
        ...state,
        serverUp: true,
        children: ids.mapBy(id => {
          val c = state.children.get(id)
          if (Set(Starting, Running).contains(c.status)) { ...c, status: lost } else c
        }),
      },
    }
  }

  // --- Child process tree, independent of the server ------------------------

  action startDescendant(id: Id): bool = {
    val c = state.children.get(id)
    all {
      c.engine,
      not(c.stopSent),
      not(c.descendants),
      updateChild(id, { ...c, descendants: true }),
    }
  }

  // By itself, after a stop, or killed by the host.
  action endDescendants(id: Id): bool = {
    val c = state.children.get(id)
    all { c.descendants, updateChild(id, { ...c, descendants: false }) }
  }

  action endEngine(id: Id, outcome: Outcome): bool = {
    val c = state.children.get(id)
    all { c.engine, updateChild(id, { ...c, engine: false, outcome: outcome }) }
  }

  action submitSuccessor(id: Id): bool = {
    val successor = { id: { ...id, round: id.round + 1 }, attempt: state.parent.attempt }
    all {
      state.rules.childSubmitsSuccessor,
      state.children.get(id).engine,
      id.round < BUDGET,
      state' = { ...state, requests: state.requests.union(Set(successor)) },
    }
  }

  // --- Cancellation ---------------------------------------------------------

  action requestCancel = all {
    state.serverUp,
    state.cancel.phase == NotRequested,
    state' = {
      ...state,
      cancel: { phase: Stopping, attempt: state.parent.attempt, spawns: spawnsOf(ids) },
    },
  }

  action reportCancel(phase: CancelPhase): bool = all {
    state.serverUp,
    state' = {
      ...state,
      cancel: { ...state.cancel, phase: phase, attempt: state.parent.attempt },
    },
  }

  action sendStop(id: Id): bool = {
    val c = state.children.get(id)
    all {
      state.serverUp,
      state.cancel.phase != NotRequested,
      c.engine,
      c.supervised,
      not(c.stopSent),
      updateChild(id, { ...c, stopSent: true }),
    }
  }

  // Asks for evidence about processes and ignores the recorded status.
  action confirmCancelled = all {
    Set(Stopping, Unverified).contains(state.cancel.phase),
    not(parentWaits),
    ids.forall(id => {
      val c = state.children.get(id)
      provenGone(state.rules, c) or (state.rules.cancelledOnStopSent and c.stopSent)
    }),
    reportCancel(Cancelled),
  }

  action reportUnverified = all {
    state.cancel.phase == Stopping,
    reportCancel(Unverified),
  }

  // --- Transitions ----------------------------------------------------------

  action changeOtherParents(change: int): bool = all {
    state.otherParents + change >= 0,
    state.otherParents + change <= OTHER_PARENTS,
    change > 0 implies freeSlots > 0,
    state' = { ...state, otherParents: state.otherParents + change },
  }

  pure def initial(rules: Rules): State = {
    rules: rules,
    parent: { attempt: 0, phase: Down },
    requests: Set(),
    children: Map(),
    serverUp: true,
    cancel: { phase: NotRequested, attempt: 0, spawns: 0 },
    otherParents: 0,
  }

  action init = state' = initial(adr)

  action stepServe = {
    nondet delivered = Set(true, false).oneOf()
    any {
      {
        nondet request = state.requests.oneOf()
        serve(request.id, request.attempt, delivered)
      },
      serveInventedId(delivered),
    }
  }

  action stepChild = {
    nondet id = ids.oneOf()
    any {
      dequeue(id),
      dropUnstarted(id),
      spawn(id),
      recordEnd(id),
      loseSupervisor(id),
      operatorConfirmsEnd(id),
      reconcile(id, true),
      reconcile(id, false),
      startDescendant(id),
      endDescendants(id),
      endEngine(id, Decided(Approve)),
      endEngine(id, Decided(Correct)),
      endEngine(id, Broken),
      submitSuccessor(id),
      sendStop(id),
    }
  }

  action step = any {
    startParent,
    killParent,
    stepServe,
    stepChild,
    crash,
    restart,
    requestCancel,
    confirmCancelled,
    reportUnverified,
    changeOtherParents(1),
    changeOtherParents(-1),
  }

  // --- Invariants -----------------------------------------------------------

  val startedOnce =
    1.to(BUDGET).forall(round => spawnsOf(ids.filter(id => id.round == round)) <= 1)

  val roundsDoNotOverlap = {
    val live = ids.filter(id => alive(state.children.get(id)))
    live.map(id => id.round).size() <= 1
  }

  val withinBudget = spawnsOf(ids) <= BUDGET

  val approvalIsEarned = state.parent.phase == Approved implies
    ids.exists(id => {
      val c = state.children.get(id)
      c.status == Succeeded(Approve) and c.outcome == Decided(Approve)
    })

  val endIsProven = ids.forall(id => {
    val c = state.children.get(id)
    Set(Succeeded(Approve), Succeeded(Correct), Failed).contains(c.status)
      implies (c.supervised and not(alive(c)))
  })

  val cancelAdmitsNothing = ids.forall(id => not(state.children.get(id).admittedAfterCancel))

  val cancelStartsNothing =
    state.cancel.phase != NotRequested implies spawnsOf(ids) == state.cancel.spawns

  // A replacement parent may appear after the report. It must find nothing to run.
  val cancelledIsStopped = state.cancel.phase == Cancelled implies and {
    ids.forall(id => state.children.get(id).supervised and not(alive(state.children.get(id)))),
    parentWaits implies state.parent.attempt > state.cancel.attempt,
  }

  val broken: Set[str] = Set(
    ("startedOnce", startedOnce),
    ("roundsDoNotOverlap", roundsDoNotOverlap),
    ("withinBudget", withinBudget),
    ("approvalIsEarned", approvalIsEarned),
    ("endIsProven", endIsProven),
    ("cancelAdmitsNothing", cancelAdmitsNothing),
    ("cancelStartsNothing", cancelStartsNothing),
    ("cancelledIsStopped", cancelledIsStopped),
    ("slotsRespected", freeSlots >= 0)
  ).filter(((_, holds)) => not(holds)).map(((name, _)) => name)

  val safe = broken == Set()

  // Only says something under `queueWhenFull`: without it no child is ever queued.
  // A queued child needs a slot from someone who is not itself waiting for one.
  val waitCanEnd = match state.parent.phase {
    | Waiting(id) =>
        (ids.contains(id) and state.children.get(id).status == Queued)
          implies (freeSlots > 0 or childSlots > 0)
    | _ => true
  }

  // Not an ADR rule. It fails under `adr`: see lostSupervisorTest.
  val waitIsSupervised = match state.parent.phase {
    | Waiting(id) =>
        (state.serverUp and ids.contains(id) and state.children.get(id).status == Running)
          implies state.children.get(id).supervised
    | _ => true
  }
}
