--------------------------- MODULE SendLifecycle ----------------------------
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Sends, LastGeneration, MaxOutcomes
ASSUME Sends \subseteq Nat \ {0}

VARIABLES state, sends, invalidated, audit
vars == <<state, sends, invalidated, audit>>

Generations == 0..LastGeneration
Outcomes == {"ok", "authError", "error"}
ProviderResults == {"cacheable", "uncacheable", "failure"}
Phases == {"new", "compile", "stream", "authStart", "authPending", "check",
           "renewStart", "renewPending", "retryReserve", "retryCheck",
           "render", "succeeded", "failed"}
Settled == {"succeeded", "failed"}
NoOutcome == [generation |-> 0, serial |-> 0, kind |-> "none"]
NoToken == [generation |-> 0, epoch |-> 0, id |-> <<0, FALSE>>]

Fresh(g, epoch) ==
  [generation |-> g, writeEpoch |-> epoch, queue |-> <<>>, outcomesAdded |-> 0,
   failOnce |-> FALSE, armedOnce |-> FALSE, sentMail |-> <<>>, cache |-> NoToken, tokenEvent |-> NoToken]

Init ==
  /\ state = Fresh(0, 0)
  /\ sends = [s \in Sends |-> [generation |-> 0, phase |-> "new",
                              outcome |-> NoOutcome, epoch |-> 0, renewals |-> 0]]
  /\ invalidated = {}
  /\ audit = [staleMail |-> FALSE, staleQueue |-> FALSE,
              staleWrite |-> FALSE, lostFailOnce |-> FALSE,
              wrongReservation |-> FALSE, wrongEviction |-> FALSE, wrongHook |-> FALSE]

IsCurrent(s) == sends[s].generation = state.generation
Selected == IF Len(state.queue) = 0 THEN NoOutcome ELSE Head(state.queue)
Remaining == IF Len(state.queue) = 0 THEN <<>> ELSE Tail(state.queue)

Enqueue(kind) ==
  /\ state.outcomesAdded < MaxOutcomes
  /\ state' = [state EXCEPT !.outcomesAdded = @ + 1,
       !.queue = Append(@, [generation |-> state.generation, serial |-> state.outcomesAdded + 1, kind |-> kind])]
  /\ UNCHANGED <<sends, invalidated, audit>>

ArmFailOnce ==
  /\ ~state.armedOnce
  /\ state' = [state EXCEPT !.failOnce = TRUE, !.armedOnce = TRUE]
  /\ UNCHANGED <<sends, invalidated, audit>>

Reset ==
  /\ state.generation < LastGeneration
  /\ state' = Fresh(state.generation + 1, state.writeEpoch)
  /\ invalidated' = {}
  /\ UNCHANGED <<sends, audit>>

\* beginSend captures the context synchronously before either plugin runs.
BeginSend(s) ==
  /\ sends[s].phase = "new"
  /\ sends' = [sends EXCEPT ![s] = [@ EXCEPT !.generation = state.generation,
                          !.outcome = Selected, !.phase = "compile"]]
  /\ state' = [state EXCEPT !.queue = Remaining]
  /\ UNCHANGED invalidated

Move(s, phase) == sends' = [sends EXCEPT ![s].phase = phase]

Settle(s, phase) ==
  sends' = [sends EXCEPT ![s].phase = phase, ![s].outcome = NoOutcome, ![s].epoch = 0]

Plugin(s, from, to) ==
  /\ sends[s].phase = from
  /\ Move(s, to) \/ Settle(s, "failed")
  /\ UNCHANGED <<state, invalidated>>

\* One user and credential identity are shared by all sends, so a committed
\* cache entry can serve any current send's initial authorization. Initial
\* provisions read the current version. A commit or renewal advances it.
BeginAuth(s) ==
  /\ sends[s].phase = "authStart"
  /\ IF ~IsCurrent(s) \/ state.cache # NoToken
     THEN /\ Move(s, "check")
          /\ UNCHANGED state
     ELSE /\ sends' = [sends EXCEPT ![s].phase = "authPending",
                                   ![s].epoch = state.writeEpoch]
          /\ UNCHANGED state
  /\ UNCHANGED invalidated

FinishProvision(s, result, renew) ==
  /\ sends[s].phase = IF renew THEN "renewPending" ELSE "authPending"
  /\ LET token == [generation |-> sends[s].generation, epoch |-> state.writeEpoch + 1,
                   id |-> <<s, renew>>]
     IN IF result = "failure"
        THEN /\ Settle(s, "failed")
             /\ UNCHANGED state
        ELSE /\ sends' = [sends EXCEPT ![s].phase = IF renew THEN "retryReserve" ELSE "check",
                                      ![s].epoch = 0]
             /\ state' = IF IsCurrent(s) /\ sends[s].epoch = state.writeEpoch
                         THEN [state EXCEPT !.writeEpoch = token.epoch, !.tokenEvent = token,
                                    !.cache = IF result = "cacheable" THEN token ELSE NoToken]
                         ELSE state
  /\ UNCHANGED invalidated

\* A synchronous failure check can reset and arm a new one-shot failure
\* before returning. Both the original and the retry use the same check.
CheckOutcome(s, hook) ==
  /\ sends[s].phase \in {"check", "retryCheck"}
  /\ hook = "none" \/
       (IsCurrent(s) /\ sends[s].outcome = NoOutcome /\ state.generation < LastGeneration)
  /\ LET selected == sends[s].outcome
         retry == sends[s].phase = "retryCheck"
         afterHook == IF hook = "none" THEN state ELSE
           [Fresh(state.generation + 1, state.writeEpoch) EXCEPT !.failOnce = TRUE, !.armedOnce = TRUE]
         current == sends[s].generation = afterHook.generation
         useFailOnce == selected = NoOutcome /\ hook # "resetFail" /\ current /\ afterHook.failOnce
         kind == CASE selected # NoOutcome -> selected.kind
                   [] hook = "resetFail" -> "error"
                   [] useFailOnce -> "authError"
                   [] OTHER -> "ok"
         \* A send can renew only once. This ID denotes that provision even
         \* when another provision has since cached the same token string.
         renewed == <<s, TRUE>>
         rejected == retry /\ kind = "authError"
     IN /\ state' = [afterHook EXCEPT
              !.failOnce = IF useFailOnce THEN FALSE ELSE @,
              !.cache = IF rejected /\ afterHook.cache.id = renewed THEN NoToken ELSE @]
        /\ invalidated' = IF hook # "none" THEN {}
                          ELSE IF current /\ rejected THEN invalidated \cup {renewed} ELSE invalidated
        /\ sends' = [sends EXCEPT ![s].outcome = NoOutcome,
             ![s].phase = CASE kind = "ok" -> "render"
                            [] kind = "authError" /\ ~retry /\ current -> "renewStart"
                            [] OTHER -> "failed"]

BeginRenew(s) ==
  /\ sends[s].phase = "renewStart"
  /\ IF IsCurrent(s)
     THEN /\ sends' = [sends EXCEPT ![s].phase = "renewPending",
                  ![s].epoch = state.writeEpoch + 1, ![s].renewals = @ + 1]
          /\ state' = [state EXCEPT !.writeEpoch = @ + 1, !.cache = NoToken]
          /\ invalidated' = IF state.cache = NoToken THEN invalidated
                            ELSE invalidated \cup {state.cache.id}
     ELSE /\ Settle(s, "failed")
          /\ UNCHANGED <<state, invalidated>>

ReserveRetry(s) ==
  /\ sends[s].phase = "retryReserve"
  /\ IF IsCurrent(s)
     THEN /\ sends' = [sends EXCEPT ![s].phase = "retryCheck", ![s].outcome = Selected]
          /\ state' = [state EXCEPT !.queue = Remaining]
     ELSE /\ Settle(s, "failed")
          /\ UNCHANGED state
  /\ UNCHANGED invalidated

Render(s) ==
  /\ sends[s].phase = "render"
  /\ \/ /\ Settle(s, "succeeded")
        /\ state' = IF IsCurrent(s) THEN [state EXCEPT !.sentMail = Append(@, s)] ELSE state
     \/ /\ Settle(s, "failed")
        /\ UNCHANGED state
  /\ UNCHANGED invalidated

\* Reconstruct the old queue from the actual reservation and remainder.
\* The serial distinguishes two identical outcomes in the same generation.
ReservationValid(s) ==
  IF state.queue = <<>>
  THEN sends'[s].outcome = NoOutcome /\ state'.queue = <<>>
  ELSE <<sends'[s].outcome>> \o state'.queue = state.queue

\* Infer the expected disposition from the input to the retry, independently
\* of the cache mutation. Only a rejected renewal may disappear.
RetryCacheValid(s) ==
  LET authFailure == sends[s].outcome.kind = "authError" \/
            (sends[s].outcome = NoOutcome /\ IsCurrent(s) /\ state.failOnce)
  IN IF authFailure /\ state.cache.id = <<s, TRUE>>
     THEN state'.cache = NoToken
     ELSE state'.cache = state.cache

HookValid(s, hook) ==
  /\ sends[s].outcome = NoOutcome /\ IsCurrent(s)
  /\ state'.generation = state.generation + 1
  /\ state'.failOnce /\ state'.armedOnce
  /\ sends'[s].phase = IF hook = "resetFail" THEN "failed" ELSE "render"

\* Sticky transition monitors cover invocation, retry and completion.
Observe(action, s, hook) ==
  /\ action
  /\ LET phase == sends[s].phase
         stale == phase # "new" /\ ~IsCurrent(s)
         reserving == phase = "new" \/ (phase = "retryReserve" /\ ~stale)
         completingProvision == phase \in {"authPending", "renewPending"}
         olderWrite == completingProvision /\ sends[s].epoch # state.writeEpoch
     IN audit' = [staleMail |-> audit.staleMail \/ (stale /\ state'.sentMail # state.sentMail),
         staleQueue |-> audit.staleQueue \/ (stale /\ state'.queue # state.queue),
         staleWrite |-> audit.staleWrite \/ ((stale \/ olderWrite) /\
              (state'.cache # state.cache \/ state'.tokenEvent # state.tokenEvent)),
         lostFailOnce |-> audit.lostFailOnce \/ (sends[s].outcome # NoOutcome /\ state.failOnce /\ ~state'.failOnce),
         wrongReservation |-> audit.wrongReservation \/
              (IF reserving THEN ~ReservationValid(s) ELSE hook = "none" /\ state'.queue # state.queue),
         wrongEviction |-> audit.wrongEviction \/
              (phase = "retryCheck" /\ hook = "none" /\ ~RetryCacheValid(s)),
         wrongHook |-> audit.wrongHook \/ (hook # "none" /\ ~HookValid(s, hook))]

Advance(s) ==
  \/ Observe(Plugin(s, "compile", "stream") \/ Plugin(s, "stream", "authStart") \/
       BeginAuth(s) \/ BeginRenew(s) \/ ReserveRetry(s) \/ Render(s), s, "none")
  \/ \E hook \in {"none", "resetPass", "resetFail"} : Observe(CheckOutcome(s, hook), s, hook)
  \/ \E result \in ProviderResults :
       Observe(FinishProvision(s, result, FALSE) \/ FinishProvision(s, result, TRUE), s, "none")

Quiescent ==
  /\ \A s \in Sends : sends[s].phase \in Settled
  /\ UNCHANGED vars

Next ==
  \/ \E s \in Sends : Observe(BeginSend(s), s, "none") \/ Advance(s)
  \/ \E kind \in Outcomes : Enqueue(kind)
  \/ ArmFailOnce
  \/ Reset
  \/ Quiescent

Spec == Init /\ [][Next]_vars /\ (\A s \in Sends : WF_vars(Advance(s)))

Outcome == [generation : Generations, serial : 1..MaxOutcomes, kind : Outcomes]
TokenId == Sends \X BOOLEAN
Token == [generation : Generations, epoch : Nat, id : TokenId]

TypeOK ==
  /\ state \in [generation : Generations, writeEpoch : Nat,
       queue : UNION {[1..n -> Outcome] : n \in 0..MaxOutcomes}, outcomesAdded : 0..MaxOutcomes,
       failOnce : BOOLEAN, armedOnce : BOOLEAN, sentMail : UNION {[1..n -> Sends] : n \in 0..Cardinality(Sends)},
       cache : Token \cup {NoToken}, tokenEvent : Token \cup {NoToken}]
  /\ sends \in [Sends -> [generation : Generations, phase : Phases,
                   outcome : Outcome \cup {NoOutcome}, epoch : Nat, renewals : Nat]]
  /\ invalidated \subseteq TokenId
  /\ audit \in [staleMail : BOOLEAN, staleQueue : BOOLEAN, staleWrite : BOOLEAN, lostFailOnce : BOOLEAN,
                wrongReservation : BOOLEAN, wrongEviction : BOOLEAN, wrongHook : BOOLEAN]
  /\ \A s \in Sends : sends[s].generation <= state.generation

NoStaleSentMail ==
  /\ ~audit.staleMail
  /\ \A i \in 1..Len(state.sentMail) : IsCurrent(state.sentMail[i])

ExactlyOnceHistory ==
  LET successful == {s \in Sends : IsCurrent(s) /\ sends[s].phase = "succeeded"}
  IN /\ {state.sentMail[i] : i \in 1..Len(state.sentMail)} = successful
     /\ Len(state.sentMail) = Cardinality(successful)

NoStaleQueueSteal ==
  /\ ~audit.staleQueue
  /\ \A i \in 1..Len(state.queue) : state.queue[i].generation = state.generation
  /\ \A s \in Sends : sends[s].outcome # NoOutcome => sends[s].outcome.generation = sends[s].generation

FifoReservations ==
  /\ ~audit.wrongReservation
  /\ \A i \in 1..Len(state.queue) :
       state.queue[i].serial + Len(state.queue) = state.outcomesAdded + i

NoStaleTokenCache ==
  /\ ~audit.staleWrite
  /\ \A token \in ({state.cache, state.tokenEvent} \ {NoToken}) :
       token.generation = state.generation /\ token.epoch <= state.writeEpoch

NoRejectedTokenCached == state.cache # NoToken => state.cache.id \notin invalidated
RetryPreservesOtherTokens == ~audit.wrongEviction
ReentrantCheckPreservesReset == ~audit.wrongHook
AtMostOneOAuthRenewal == \A s \in Sends : sends[s].renewals <= 1
QueuedOutcomePreservesFailOnce == ~audit.lostFailOnce

SendsSettle ==
  \A s \in Sends : (sends[s].phase # "new") ~> (sends[s].phase \in Settled)

=============================================================================
