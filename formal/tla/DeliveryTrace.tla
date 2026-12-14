---------------------------- MODULE DeliveryTrace ----------------------------
EXTENDS Naturals, Sequences, Recorded

\* Replay one pooled job. Each dispatch gets a separate delivery attempt,
\* but all attempts share the FIFO, token cache and sent-mail history.
VARIABLES pool, jobs, submitted, staleTimers, poolAudit,
          state, sends, invalidated, sendAudit, pc, trace

\* The unlimited schedule cancels after a finite prefix of disconnects.
P == INSTANCE MockPool WITH Jobs <- {1}, MaxConnections <- 1, MaxMessages <- 100,
     RateLimit <- Len(Script) + 1, MaxRequeues <- IF CancelAt = 0 THEN 1 ELSE CancelAt,
     LastGeneration <- 1, audit <- poolAudit
S == INSTANCE SendLifecycle WITH Sends <- 1..Len(Script), LastGeneration <- 1,
     MaxOutcomes <- Len(Script), audit <- sendAudit

poolVars == <<pool, jobs, submitted, staleTimers, poolAudit>>
sendVars == <<state, sends, invalidated, sendAudit>>
vars == <<poolVars, sendVars, pc, trace>>
Init == P!Init /\ S!Init /\ pc = "load" /\ trace = <<>>

Record(event) ==
  trace' = IF event = "" THEN trace
           ELSE Append(trace, <<event, P!IsIdle(pool'), Len(state'.sentMail)>>)

Load ==
  LET input == Script[state.outcomesAdded + 1]
  IN /\ S!Enqueue(CASE input = "disconnect" -> "error"
                    [] input = "sentinel" -> "ok"
                    [] OTHER -> input)
     /\ pc' = IF state'.outcomesAdded = Len(Script) THEN "submit" ELSE "load"
     /\ UNCHANGED <<poolVars, trace>>

Submit ==
  /\ P!Observe(P!Submit(1), FALSE, FALSE)
  /\ S!Observe(S!BeginSend(1), 1, "none")
  /\ pc' = "dispatch" /\ UNCHANGED trace

Attempt == jobs[1].requeues + 1
Dispatch ==
  /\ P!StartJob
  /\ IF Attempt = 1 THEN UNCHANGED sendVars ELSE S!Observe(S!BeginSend(Attempt), Attempt, "none")
  /\ pc' = "send" /\ Record("dispatch")

\* The harness has no failing plugins, resets inside hooks or failing
\* providers. Its only failures are the outcomes supplied to queueResult.
Send(a) ==
  /\ UNCHANGED poolVars
  /\ S!Advance(a)
  /\ state'.generation = state.generation
  /\ LET before == sends[a].phase
         after == sends'[a].phase
     IN /\ after = "failed" => before \in {"check", "retryCheck"}
        /\ before \in {"authPending", "renewPending"} => state'.cache # S!NoToken
        /\ pc' = IF after \in S!Settled THEN "complete" ELSE "send"
        /\ Record(CASE after = "authPending" -> "provision"
                    [] after = "renewPending" -> "renew"
                    [] state'.tokenEvent # state.tokenEvent -> "token"
                    [] after = "succeeded" -> "success"
                    [] after = "failed" -> Script[sends[a].outcome.serial]
                    [] OTHER -> "")

Complete ==
  LET result == CASE sends[Attempt].phase = "succeeded" -> "success"
                  [] Script[Len(Script) - Len(state.queue)] = "disconnect" -> "disconnect"
                  [] OTHER -> "failure"
  IN /\ P!Observe(P!CompleteCurrent(1, result, "none"), FALSE, FALSE)
     /\ UNCHANGED sendVars
     /\ pc' = IF pool'.retryImmediate THEN "retry" ELSE "settle"
     /\ Record(IF pool'.idleState THEN "idle" ELSE "")

Retry ==
  IF jobs[1].requeues = CancelAt
  THEN /\ P!Observe(P!Reset, FALSE, FALSE) /\ S!Reset
       /\ pc' = "settle" /\ Record("reset")
  ELSE /\ P!FireTimer("retry") /\ UNCHANGED <<sendVars, trace>>
       /\ pc' = "dispatch"

Settle ==
  /\ UNCHANGED <<poolVars, sendVars>>
  /\ pc' = "close"
  /\ Record(CASE jobs[1].status = "resolved" -> "delivered"
              [] jobs[1].generation # pool.generation -> "ERESET"
              [] OTHER -> "rejected")

Next ==
  CASE pc = "load" -> Load
    [] pc = "submit" -> Submit
    [] pc = "dispatch" -> Dispatch
    [] pc = "send" -> Send(Attempt)
    [] pc = "complete" -> Complete
    [] pc = "retry" -> Retry
    [] pc = "settle" -> Settle
    [] pc = "close" -> P!Observe(P!Close, FALSE, FALSE) /\ UNCHANGED sendVars
                       /\ pc' = "clear" /\ Record("close")
    [] pc = "clear" -> P!FireTimer("clear") /\ UNCHANGED sendVars
                       /\ pc' = "done" /\ Record("clear")
    [] pc = "done" -> UNCHANGED vars

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
Finishes == <>(pc = "done")
TraceMatches ==
  /\ Len(trace) <= Len(Observed)
  /\ trace = SubSeq(Observed, 1, Len(trace))
  /\ pc = "done" => trace = Observed
CompositionSafe ==
  /\ P!CapacityBounded /\ P!NoLostJobs /\ P!RequeueBounded /\ P!ClearValid
  /\ S!ExactlyOnceHistory /\ S!AtMostOneOAuthRenewal /\ S!FifoReservations
  /\ S!NoRejectedTokenCached /\ S!RetryPreservesOtherTokens
  /\ Len(state.sentMail) <= 1
  /\ (pc = "done" /\ CancelAt = 0) =>
       (Len(state.queue) = 1 /\ Script[Head(state.queue).serial] = "sentinel")
=============================================================================
