------------------------------ MODULE MockPool ------------------------------
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS Jobs, MaxConnections, MaxMessages, RateLimit, MaxRequeues, LastGeneration
ASSUME /\ Jobs \subseteq Nat \ {0}
       /\ MaxConnections > 0 /\ MaxMessages > 0 /\ RateLimit > 0

VARIABLES pool, jobs, submitted, staleTimers, audit
vars == <<pool, jobs, submitted, staleTimers, audit>>

Slots == 1..MaxConnections
Generations == 0..LastGeneration
Statuses == {"new", "queued", "running", "resolved", "rejected"}
Results == {"success", "disconnect", "failure", "getterThrows"}
Effects == {"none", "reset", "close"}
TimerKinds == {"rate", "idle", "retry", "clear"}
EmptySlot == [job |-> 0, messages |-> MaxMessages]

Fresh(g) ==
  [generation |-> g, queue |-> <<>>, active |-> 0,
   slots |-> [slot \in Slots |-> EmptySlot],
   closed |-> FALSE, cleared |-> FALSE, clearCount |-> 0,
   clearPending |-> FALSE, idleState |-> TRUE, rateCount |-> 0,
   rateTimer |-> FALSE, idleTimer |-> FALSE, retryImmediate |-> FALSE]

Init ==
  /\ pool = Fresh(0)
  /\ jobs = [j \in Jobs |-> [status |-> "new", generation |-> 0, requeues |-> 0]]
  /\ submitted = {}
  /\ staleTimers = {}
  /\ audit = [closedStart |-> FALSE, staleMutation |-> FALSE,
              outOfOrder |-> FALSE, badInspection |-> FALSE]

IsIdle(p) ==
  ~p.closed /\ p.active < MaxConnections /\ Len(p.queue) = 0 /\ p.rateCount < RateLimit

\* Recompute idle and arm the timers that drain would schedule.
Housekeep(p) ==
  [p EXCEPT
     !.idleState = IsIdle(p),
     !.rateTimer = ~p.closed /\ (p.rateTimer \/ p.rateCount = RateLimit),
     !.idleTimer = ~p.closed /\ (p.idleTimer \/
       (p.active = 0 /\ Len(p.queue) = 0 /\ \E slot \in Slots : p.slots[slot] # EmptySlot))]

Submit(j) ==
  /\ jobs[j].status = "new"
  /\ submitted' = submitted \cup {j}
  /\ IF pool.closed
     THEN /\ jobs' = [jobs EXCEPT ![j].status = "rejected"]
          /\ UNCHANGED pool
     ELSE /\ jobs' = [jobs EXCEPT ![j] = [@ EXCEPT !.status = "queued",
                                                              !.generation = pool.generation]]
          /\ pool' = Housekeep([pool EXCEPT !.queue = Append(@, j), !.idleTimer = FALSE])
  /\ UNCHANGED staleTimers

CanDispatch ==
  /\ ~pool.closed /\ ~pool.retryImmediate /\ Len(pool.queue) > 0
  /\ pool.active < MaxConnections /\ pool.rateCount < RateLimit

Dispatch ==
  /\ CanDispatch
  /\ LET free == {s \in Slots : pool.slots[s].job = 0}
         existing == {s \in free : pool.slots[s] # EmptySlot}
         candidates == IF existing = {} THEN free ELSE existing
         slot == CHOOSE s \in candidates : \A other \in candidates : s <= other
         j == Head(pool.queue)
         messages == IF existing = {} THEN 0 ELSE pool.slots[slot].messages
     IN /\ pool' = Housekeep([pool EXCEPT
              !.slots[slot] = [job |-> j, messages |-> messages],
              !.queue = Tail(@), !.active = @ + 1, !.rateCount = @ + 1])
        /\ jobs' = [jobs EXCEPT ![j].status = "running"]
  /\ UNCHANGED <<submitted, staleTimers>>

Settled(result) == IF result = "success" THEN "resolved" ELSE "rejected"

CompleteStale(j, result) ==
  /\ jobs[j].status = "running" /\ jobs[j].generation < pool.generation
  /\ jobs' = [jobs EXCEPT ![j].status = Settled(result)]
  /\ UNCHANGED <<pool, submitted, staleTimers>>

RejectQueued ==
  [j \in Jobs |-> IF jobs[j].status = "queued"
                  THEN [jobs[j] EXCEPT !.status = "rejected"] ELSE jobs[j]]

\* clearClosed schedules the microtask synchronously. Only its delivery is deferred.
ClearClosed(p) ==
  IF p.closed /\ p.active = 0 /\ ~p.cleared
  THEN [p EXCEPT !.cleared = TRUE, !.clearPending = TRUE,
                 !.slots = [slot \in Slots |-> EmptySlot]]
  ELSE p

ClosePool(p) ==
  ClearClosed(Housekeep([p EXCEPT !.closed = TRUE, !.queue = <<>>, !.retryImmediate = FALSE]))

Close ==
  /\ ~pool.closed
  /\ pool' = ClosePool(pool)
  /\ jobs' = RejectQueued
  /\ UNCHANGED <<submitted, staleTimers>>

Fire(kind) ==
  /\ CASE kind = "rate" ->
            /\ pool.rateTimer
            /\ pool' = Housekeep([pool EXCEPT !.rateTimer = FALSE, !.rateCount = 0])
       [] kind = "idle" ->
            /\ pool.idleTimer
            /\ pool' = [pool EXCEPT !.idleTimer = FALSE, !.slots = [s \in Slots |-> EmptySlot]]
       [] kind = "retry" ->
            /\ pool.retryImmediate
            /\ pool' = [pool EXCEPT !.retryImmediate = FALSE]
       [] kind = "clear" ->
            /\ pool.clearPending
            /\ pool' = [pool EXCEPT !.clearPending = FALSE, !.clearCount = @ + 1]
  /\ UNCHANGED <<jobs, submitted, staleTimers>>

\* A rate window can also expire between drain calls before the timer was armed.
ExpireWindow ==
  /\ ~pool.closed /\ pool.rateCount > 0 /\ ~pool.rateTimer
  /\ pool' = Housekeep([pool EXCEPT !.rateCount = 0])
  /\ UNCHANGED <<jobs, submitted, staleTimers>>

Armed(kind) ==
  CASE kind = "rate" -> pool.rateTimer
    [] kind = "idle" -> pool.idleTimer
    [] kind = "retry" -> pool.retryImmediate
    [] kind = "clear" -> pool.clearPending

\* Keep callbacks that were already scheduled and may still reach the fence.
AfterResetTimers ==
  staleTimers \cup {<<kind, pool.generation>> : kind \in
                       {timer \in TimerKinds : Armed(timer)}}

Reset ==
  /\ pool.generation < LastGeneration
  /\ pool' = Fresh(pool.generation + 1)
  /\ staleTimers' = AfterResetTimers
  /\ jobs' = RejectQueued
  /\ UNCHANGED submitted

\* A throw from either code or command is caught by matchesSmtpError.
\* A getter can reset or close the pool before returning or throwing.
MatchesDisconnect(result) ==
  IF result = "getterThrows" THEN FALSE ELSE result = "disconnect"

\* The unlimited setting (-1 in TypeScript) never reads the retry count.
\* Keep it at zero so repeated disconnects form a cycle in a finite graph.
NoLimit == -1
Unlimited == MaxRequeues = NoLimit
CanRetry(j) == IF Unlimited THEN TRUE ELSE jobs[j].requeues < MaxRequeues

\* Release, getter effects, retry decision and settlement all run in one turn.
CompleteCurrent(j, result, effect) ==
  /\ jobs[j].status = "running" /\ jobs[j].generation = pool.generation
  /\ result = "success" => effect = "none"
  /\ effect = "reset" => pool.generation < LastGeneration
  /\ LET slot == CHOOSE s \in Slots : pool.slots[s].job = j
         messages == pool.slots[slot].messages + (IF result = "success" THEN 1 ELSE 0)
         released == [pool EXCEPT !.active = @ - 1,
                      !.slots[slot] = IF messages = MaxMessages THEN EmptySlot
                                      ELSE [job |-> 0, messages |-> messages]]
         inspected == CASE effect = "reset" -> Fresh(released.generation + 1)
                        [] effect = "close" -> ClosePool(released)
                        [] OTHER -> released
         remaining == IF effect = "none" THEN jobs ELSE RejectQueued
         requeue == jobs[j].generation = inspected.generation /\ ~inspected.closed
                    /\ MatchesDisconnect(result) /\ CanRetry(j)
         updated == IF requeue
                    THEN [inspected EXCEPT !.queue = Append(@, j), !.retryImmediate = TRUE]
                    ELSE inspected
     IN /\ pool' = IF updated.generation # pool.generation THEN updated
                   ELSE ClearClosed(Housekeep(updated))
        /\ jobs' = [remaining EXCEPT ![j].status = IF requeue THEN "queued" ELSE Settled(result),
                                    ![j].requeues = IF requeue /\ ~Unlimited THEN @ + 1 ELSE @]
  /\ staleTimers' = IF effect = "reset" THEN AfterResetTimers ELSE staleTimers
  /\ UNCHANGED submitted

FireStale(timer) ==
  /\ timer \in staleTimers /\ timer[2] < pool.generation
  /\ staleTimers' = staleTimers \ {timer}
  /\ UNCHANGED <<pool, jobs, submitted>>

\* Check the dispatched job against the old queue, and every newly queued
\* job (including a retry) against the entire preceding order.
FifoStep(starts) ==
  IF starts
  THEN jobs'[Head(pool.queue)].status = "running" /\ pool'.queue = Tail(pool.queue)
  ELSE IF pool'.closed \/ pool'.generation # pool.generation
       THEN pool'.queue = <<>>
       ELSE LET added == {j \in Jobs : jobs[j].status # "queued" /\ jobs'[j].status = "queued"}
            IN IF added = {} THEN pool'.queue = pool.queue
               ELSE \E j \in added : pool'.queue = Append(pool.queue, j)

\* This postcondition uses the raw input, independent of MatchesDisconnect
\* and the retry guard. A getter failure or reentrant close/reset must settle
\* the current job without consuming a retry, even if the getter matched.
InspectionOK(j, result, effect) ==
  /\ (result = "getterThrows" \/ effect # "none") =>
       (jobs'[j].status = "rejected" /\ jobs'[j].requeues = jobs[j].requeues)
  /\ effect = "close" => pool'.closed
  /\ effect # "none" => \A k \in Jobs : jobs[k].status = "queued" => jobs'[k].status = "rejected"

Monitor(starts, staleMutation, badInspection) ==
  audit' = [closedStart |-> audit.closedStart \/ (starts /\ pool.closed),
            staleMutation |-> audit.staleMutation \/ staleMutation,
            outOfOrder |-> audit.outOfOrder \/ ~FifoStep(starts),
            badInspection |-> audit.badInspection \/ badInspection]

Observe(action, starts, stale) ==
  /\ action
  /\ Monitor(starts, stale /\ pool' # pool, FALSE)

StartJob == Observe(Dispatch, TRUE, FALSE)

FinishJob(j) ==
  \E result \in Results :
    \/ Observe(CompleteStale(j, result), FALSE, TRUE)
    \/ \E effect \in Effects :
         /\ CompleteCurrent(j, result, effect)
         /\ Monitor(FALSE, effect = "reset" /\ pool' # Fresh(pool.generation + 1),
                    ~InspectionOK(j, result, effect))

FireTimer(kind) == Observe(Fire(kind), FALSE, FALSE)

Quiescent ==
  /\ pool.closed /\ pool.cleared /\ ~pool.clearPending /\ submitted = Jobs
  /\ \A j \in Jobs : jobs[j].status \in {"resolved", "rejected"}
  /\ UNCHANGED vars

ExternalStep ==
  \/ \E j \in Jobs : Observe(Submit(j), FALSE, FALSE) \/ FinishJob(j)
  \/ Observe(Close \/ Reset \/ ExpireWindow, FALSE, FALSE)
  \/ \E kind \in TimerKinds : FireTimer(kind)
  \/ \E timer \in staleTimers : Observe(FireStale(timer), FALSE, TRUE)
  \/ Quiescent

\* drain reserves all available slots synchronously before another callback.
Next == IF CanDispatch THEN StartJob ELSE ExternalStep

Spec == Init /\ [][Next]_vars
  /\ WF_vars(StartJob)
  /\ (\A j \in Jobs : WF_vars(FinishJob(j)))
  /\ (\A kind \in TimerKinds : WF_vars(FireTimer(kind)))

QueueJobs == {pool.queue[i] : i \in 1..Len(pool.queue)}
BusySlots == {s \in Slots : pool.slots[s].job # 0}
BusyJobs == {pool.slots[s].job : s \in BusySlots}
AllocatedSlots == {s \in Slots : pool.slots[s] # EmptySlot}

TypeOK ==
  /\ pool \in [generation : Generations, queue : UNION {[1..n -> Jobs] : n \in 0..Cardinality(Jobs)},
              active : 0..Cardinality(Jobs), slots : [Slots -> [job : Jobs \cup {0},
              messages : 0..MaxMessages]], closed : BOOLEAN, cleared : BOOLEAN, clearCount : Nat,
              clearPending : BOOLEAN, idleState : BOOLEAN, rateCount : Nat,
              rateTimer : BOOLEAN, idleTimer : BOOLEAN, retryImmediate : BOOLEAN]
  /\ jobs \in [Jobs -> [status : Statuses, generation : Generations, requeues : Nat]]
  /\ submitted \subseteq Jobs
  /\ staleTimers \subseteq TimerKinds \X Generations
  /\ audit \in [closedStart : BOOLEAN, staleMutation : BOOLEAN,
                outOfOrder : BOOLEAN, badInspection : BOOLEAN]
  /\ pool.idleState = IsIdle(pool)

CapacityBounded ==
  /\ pool.active <= MaxConnections
  /\ pool.active = Cardinality(BusySlots)
  /\ Cardinality(BusyJobs) = pool.active
  /\ Cardinality(AllocatedSlots) <= MaxConnections
  /\ \A s \in AllocatedSlots : pool.slots[s].messages < MaxMessages

RateBounded == pool.rateCount <= RateLimit
NoDispatchWhenClosed == ~audit.closedStart
FifoDispatch == ~audit.outOfOrder
InspectionSettles == ~audit.badInspection
ClearValid ==
  /\ pool.cleared = (pool.closed /\ pool.active = 0)
  /\ pool.clearCount <= 1
  /\ pool.cleared = (pool.clearPending \/ pool.clearCount = 1)
  /\ pool.clearPending => pool.clearCount = 0
GenerationFencing == ~audit.staleMutation
RequeueBounded ==
  \A j \in Jobs : IF Unlimited THEN jobs[j].requeues = 0 ELSE jobs[j].requeues <= MaxRequeues

NoLostJobs ==
  /\ submitted = {j \in Jobs : jobs[j].status # "new"}
  /\ QueueJobs = {j \in Jobs : jobs[j].status = "queued"}
  /\ Cardinality(QueueJobs) = Len(pool.queue)
  /\ BusyJobs = {j \in Jobs : jobs[j].status = "running" /\ jobs[j].generation = pool.generation}
  /\ \A j \in Jobs :
       /\ jobs[j].generation <= pool.generation
       /\ (j \in QueueJobs => jobs[j].generation = pool.generation)

JobsSettle ==
  \A j \in Jobs : (j \in submitted) ~> (jobs[j].status \in {"resolved", "rejected"})

\* A permanently disconnected, open pool can retry forever. Once close or
\* reset occurs, queued jobs are rejected and a running attempt must settle.
StoppedJobsSettle ==
  \A j \in Jobs :
    (j \in submitted /\ (pool.closed \/ jobs[j].generation < pool.generation))
      ~> (jobs[j].status \in {"resolved", "rejected"})

ClosedPoolClears ==
  \A g \in Generations :
    (pool.generation = g /\ pool.closed) ~> (pool.generation # g \/ pool.clearCount = 1)

=============================================================================
