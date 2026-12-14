import Std

namespace Formal.SendResults

-- Natural numbers distinguish Error objects even if their messages are equal.
structure FailureState where
  generation : Nat
  error : Nat
  shouldFail : Bool
  once : Bool

def reset (state : FailureState) (error : Nat) : FailureState :=
  ⟨state.generation + 1, error, false, false⟩

def armOnce (state : FailureState) : FailureState :=
  { state with shouldFail := true, once := true }

-- None denotes a successful response check, before rendering or delivery.
def checkFlags (state : FailureState) : FailureState × Option Nat :=
  if state.shouldFail then
    let next := if state.once then { state with shouldFail := false, once := false } else state
    (next, some state.error)
  else (state, none)

-- The hook can change any flags or reset the mock before returning its decision.
-- An absent hook acts like a pure false check.
abbrev Hook := FailureState → FailureState × Bool

def runCheck (state : FailureState) (hook : Hook) : FailureState × Option Nat :=
  let original := state.error
  let (next, failed) := hook state
  if state.generation ≠ next.generation then
    (next, if failed then some original else none)
  else if failed then (next, some next.error)
  else checkFlags next

-- A reserved success is distinct from no reservation. The former skips both
-- the hook and the failure flags, just like a reserved error.
def checkOutcome (state : FailureState) (generation : Nat)
    (reserved : Option (Option Nat)) (hook : Hook) : FailureState × Option Nat :=
  match reserved with
  | some outcome => (state, outcome)
  | none => if generation = state.generation then runCheck state hook else (state, none)

theorem queued_or_stale_preserves_flags (state : FailureState) (generation : Nat)
    (reserved : Option (Option Nat)) (hook : Hook)
    (skip : reserved.isSome ∨ generation ≠ state.generation) :
    checkOutcome state generation reserved hook = (state, reserved.join) := by
  cases reserved with
  | some => rfl
  | none =>
    simp only [Option.isSome_none, Bool.false_eq_true, false_or] at skip
    simp [checkOutcome, skip]

theorem reset_inside_check_isolated (state : FailureState) (hook : Hook)
    (changed : state.generation ≠ (hook state).1.generation) :
    checkOutcome state state.generation none hook =
      ((hook state).1, if (hook state).2 then some state.error else none) := by
  simp [checkOutcome, runCheck, changed]

theorem current_check_failure_preserves_flags (state : FailureState) (hook : Hook)
    (current : state.generation = (hook state).1.generation) (failed : (hook state).2 = true) :
    runCheck state hook = ((hook state).1, some (hook state).1.error) := by
  simp [runCheck, current, failed]

structure PendingCheck where
  generation : Nat
  reserved : Option (Option Nat)
  hook : Hook

-- Checks run in the order their sends reach the transport, which can differ
-- from invocation order when plugins or token providers finish out of order.
def runPending (state : FailureState) : List PendingCheck → FailureState × List (Option Nat)
  | [] => (state, [])
  | c :: cs =>
    let (next, outcome) := checkOutcome state c.generation c.reserved c.hook
    let (last, outcomes) := runPending next cs
    (last, outcome :: outcomes)

theorem pending_bypasses_preserve_state (state : FailureState) (checks : List PendingCheck)
    (skip : ∀ c ∈ checks, c.reserved.isSome ∨ c.generation ≠ state.generation) :
    runPending state checks = (state, checks.map fun c => c.reserved.join) := by
  induction checks with
  | nil => rfl
  | cons c cs ih =>
    simp only [List.forall_mem_cons] at skip
    simp [runPending, queued_or_stale_preserves_flags state _ _ c.hook skip.1, ih skip.2]

-- Any number of queued or stale checks may intervene. Only the first
-- eligible check in the new generation consumes the newly armed error.
theorem reset_and_rearm_fails_next_once (state : FailureState) (fresh : Nat) (failed : Bool)
    (checks : List PendingCheck)
    (skip : ∀ c ∈ checks, c.reserved.isSome ∨ c.generation ≠ (reset state fresh).generation) :
    let cleared := reset state fresh
    let first := checkOutcome state state.generation none (fun _ => (armOnce cleared, failed))
    let pending := runPending first.1 checks
    let second := checkOutcome pending.1 cleared.generation none (fun s => (s, false))
    let third := checkOutcome second.1 cleared.generation none (fun s => (s, false))
    first.2 = (if failed then some state.error else none) ∧
      pending = (armOnce cleared, checks.map fun c => c.reserved.join) ∧
      second = (cleared, some fresh) ∧ third = (cleared, none) := by
  have bypass := pending_bypasses_preserve_state (armOnce (reset state fresh)) checks skip
  simp [checkOutcome, runCheck, checkFlags, reset, armOnce] at bypass ⊢
  simp [bypass]

-- Model one property of a partial result. JavaScript object spread distinguishes
-- a missing own property from a present property with the value undefined.
inductive Field (α : Type) where
  | missing
  | undefined
  | value (x : α)

variable {α : Type}

def copyField (required : Bool) (field : Field α) : Field α :=
  match field with
  | .undefined => if required then .missing else .undefined
  | other => other

def spread (base override : Field α) : Field α :=
  match override with
  | .missing => base
  | other => other

-- The base includes any generated message ID. Reset fences persistent defaults
-- but the send retains the queued result it reserved at invocation.
def configure (required : Bool) (generation current : Nat)
    (base saved queued : Field α) : Field α :=
  let defaults := if generation = current then copyField required saved else .missing
  spread (spread base defaults) (copyField required queued)

theorem copying_twice_preserves_overrides (required : Bool) (generation current : Nat)
    (base saved queued : Field α) :
    configure required generation current base (copyField required saved) (copyField required queued) =
      configure required generation current base saved queued := by
  have idem (f : Field α) : copyField required (copyField required f) = copyField required f := by
    cases required <;> cases f <;> rfl
  simp [configure, idem]

theorem stale_send_ignores_new_defaults (required : Bool) (generation current : Nat)
    (base saved queued : Field α) (stale : generation ≠ current) :
    configure required generation current base saved queued =
      spread base (copyField required queued) := by
  simp [configure, stale, spread]

def definedOr (field : Field α) (fallback : α) : α :=
  match field with
  | .value x => x
  | _ => fallback

-- Required fields always have a defined value. An explicit undefined cannot
-- erase recipients, an envelope, or a message ID at either override layer.
theorem required_field_precedence (generation current : Nat) (base : α) (saved queued : Field α) :
    configure true generation current (.value base) saved queued =
      .value (definedOr queued (if generation = current then definedOr saved base else base)) := by
  by_cases same : generation = current <;> cases saved <;> cases queued <;>
    simp [configure, same, copyField, spread, definedOr]

-- Optional SMTP metadata can be cleared for just one send. Rendering is the
-- lowest-priority spread, so it cannot reintroduce an explicitly cleared field.
theorem optional_field_precedence (generation current : Nat) (rendered base saved queued : Field α) :
    spread rendered (configure false generation current base saved queued) =
      match queued with
      | .missing => if generation = current then spread (spread rendered base) saved
                    else spread rendered base
      | other => other := by
  by_cases same : generation = current <;> cases saved <;> cases queued <;>
    simp [configure, same, copyField, spread]

end Formal.SendResults
