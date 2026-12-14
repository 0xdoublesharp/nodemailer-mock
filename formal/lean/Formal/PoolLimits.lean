import Std

namespace Formal.PoolLimits

-- The finite positive input has already been floored. JavaScript's nonfinite
-- and missing values share the fallback branch.
def positiveInteger (input : Option Int) (fallback : Nat) : Nat :=
  match input with
  | some value => if value ≥ 1 then value.toNat else fallback
  | none => fallback

def maxConnections (input : Option Int) : Nat := positiveInteger input 5

def maxMessages (input : Option Int) : Nat := positiveInteger input 100

private theorem positiveInteger_pos (input : Option Int) (fallback : Nat)
    (positive : 0 < fallback) : 0 < positiveInteger input fallback := by
  cases input with
  | none => exact positive
  | some value =>
    by_cases valid : value ≥ 1
    · simp only [positiveInteger, ite_eq_left valid]
      omega
    · simpa [positiveInteger, valid] using positive

theorem maxConnections_pos (input : Option Int) : 0 < maxConnections input :=
  positiveInteger_pos input 5 (by decide)

theorem maxMessages_pos (input : Option Int) : 0 < maxMessages input :=
  positiveInteger_pos input 100 (by decide)

-- The sentinel -1 enables unlimited retry.
def normalizeMaxRequeues (input : Option Int) : Int :=
  match input with
  | some value => if value ≥ -1 then value else 5
  | none => 5

def maxTimerDelay : Int := 2147483647

def clampTimerDelay (rateDelta now rateStarted : Int) : Int :=
  min rateDelta (max 1 (rateDelta - max 0 (now - rateStarted)))

theorem clampTimerDelay_bounds (rateDelta now rateStarted : Int)
    (range : 1 ≤ rateDelta ∧ rateDelta ≤ maxTimerDelay) :
    1 ≤ clampTimerDelay rateDelta now rateStarted ∧
      clampTimerDelay rateDelta now rateStarted ≤ maxTimerDelay := by
  unfold clampTimerDelay
  omega

structure PoolState where
  generation : Nat
  active : Nat
  queued : Nat
  maxConnections : Nat
  closed : Bool
  rateBlocked : Bool
  retryPending : Bool
  deriving DecidableEq

def isIdle (state : PoolState) : Bool :=
  !state.closed && decide (state.active < state.maxConnections) &&
    decide (state.queued = 0) && !state.rateBlocked

theorem closed_never_idle (state : PoolState) (closed : state.closed = true) :
    isIdle state = false := by
  simp [isIdle, closed]

def drainStep (state : PoolState) : PoolState :=
  if !state.closed && decide (0 < state.queued) &&
      decide (state.active < state.maxConnections) && !state.rateBlocked && !state.retryPending then
    { state with active := state.active + 1, queued := state.queued - 1 }
  else state

def completeStep (state : PoolState) (generation : Nat) (requeue : Bool) : PoolState :=
  if generation = state.generation ∧ state.active > 0 then
    if requeue && !state.closed then
      { state with active := state.active - 1, queued := state.queued + 1, retryPending := true }
    else { state with active := state.active - 1 }
  else state

theorem stale_completion_preserves_state (state : PoolState) (generation : Nat)
    (requeue : Bool) (stale : generation ≠ state.generation) :
    completeStep state generation requeue = state := by
  simp [completeStep, stale]

inductive Step : PoolState → PoolState → Prop where
  | drain (state : PoolState) : Step state (drainStep state)
  | complete (state : PoolState) (generation : Nat) (requeue : Bool) :
    Step state (completeStep state generation requeue)

inductive Steps : PoolState → PoolState → Prop where
  | refl (state : PoolState) : Steps state state
  | next {initial current final : PoolState} :
    Steps initial current → Step current final → Steps initial final

private theorem step_preserves_capacity {initial final : PoolState}
    (bounded : initial.active ≤ initial.maxConnections) (step : Step initial final) :
    final.active ≤ final.maxConnections := by
  cases step with
  | drain =>
    unfold drainStep
    split
    · rename_i dispatch
      simp only [Bool.and_eq_true, decide_eq_true_eq] at dispatch
      change initial.active + 1 ≤ initial.maxConnections
      omega
    · exact bounded
  | complete generation requeue =>
    unfold completeStep
    split
    · split <;> change initial.active - 1 ≤ initial.maxConnections <;> omega
    · exact bounded

theorem drain_and_complete_preserve_capacity {initial final : PoolState}
    (_positive : 1 ≤ initial.maxConnections) (bounded : initial.active ≤ initial.maxConnections)
    (steps : Steps initial final) : final.active ≤ final.maxConnections := by
  induction steps with
  | refl => exact bounded
  | next _ step ih => exact step_preserves_capacity ih step

-- updateIdle increments the notification number on each change of capacity.
-- An idle microtask checks both numbers and rechecks capacity when it runs.
structure Notifications where
  generation : Nat
  serial : Nat
  idle : Bool

def updateIdle (s : Notifications) (idle : Bool) : Notifications :=
  if s.idle = idle then s else {s with idle, serial := s.serial + 1}

def resetNotifications (s : Notifications) : Notifications :=
  ⟨s.generation + 1, s.serial + 1, true⟩

def deliverClear (scheduled current : Notifications) : Bool :=
  scheduled.generation == current.generation

def deliverIdle (scheduled current : Notifications) : Bool :=
  deliverClear scheduled current && scheduled.serial == current.serial && current.idle

private theorem serial_monotone (s : Notifications) (changes : List Bool) :
    s.serial ≤ (changes.foldl updateIdle s).serial := by
  induction changes generalizing s with
  | nil => exact Nat.le_refl _
  | cons next rest ih =>
    apply Nat.le_trans _ (ih (updateIdle s next))
    unfold updateIdle
    split <;> simp

theorem busy_invalidates_idle (s : Notifications) (idle : s.idle = true) (changes : List Bool) :
    deliverIdle s (changes.foldl updateIdle (updateIdle s false)) = false := by
  have h := serial_monotone (updateIdle s false) changes
  have old : s.serial < (changes.foldl updateIdle (updateIdle s false)).serial := by
    simpa [updateIdle, idle, Nat.succ_le_iff] using h
  simp [deliverIdle, Nat.ne_of_lt old]

theorem reset_suppresses_notifications (s : Notifications) (changes : List Bool) :
    let current := changes.foldl updateIdle (resetNotifications s)
    deliverIdle s current = false ∧ deliverClear s current = false := by
  have same (state : Notifications) :
      (changes.foldl updateIdle state).generation = state.generation := by
    induction changes generalizing state with
    | nil => rfl
    | cons next rest ih =>
      rw [List.foldl_cons, ih]
      unfold updateIdle
      split <;> rfl
  simp [deliverIdle, deliverClear, same, resetNotifications]

end Formal.PoolLimits
