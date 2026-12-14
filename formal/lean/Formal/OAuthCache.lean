import Std

namespace Formal.OAuthCache

-- An omitted expiry permits use of a configured token. Only a stated future
-- expiry permits reuse of a provisioned token from the cache.
def isExpiryValid (expiry : Option Int) (now : Int) : Bool :=
  match expiry with
  | none => true
  | some expires => decide (expires > now)

def isCacheable (expiry : Option Int) (now : Int) : Bool :=
  match expiry with
  | none => false
  | some expires => decide (expires > now)

theorem zero_expiry_never_valid (now : Int) (nonnegative : 0 ≤ now) :
    isExpiryValid (some 0) now = false ∧ isCacheable (some 0) now = false := by
  simp [isExpiryValid, isCacheable, Int.not_lt.mpr nonnegative]

structure Token where
  value : String
  identity : Nat
  expires : Option Int
  deriving DecidableEq

structure State where
  generation : Nat
  writeEpoch : Nat
  version : String → Nat
  cache : String → Option Token

def lookup (state : State) (user : String) (identity : Nat) (now : Int) : Option Token :=
  match state.cache user with
  | none => none
  | some token =>
    if decide (token.identity = identity) && isCacheable token.expires now then some token else none

-- The runtime identity includes the provider and all credential fields.
theorem other_credentials_cannot_reuse (state : State) (user : String)
    (identity other : Nat) (now : Int) (token : Token)
    (found : lookup state user identity now = some token) (different : other ≠ identity) :
    lookup state user other now = none := by
  unfold lookup at *
  cases cached : state.cache user with
  | none => rfl
  | some entry =>
    simp [cached] at found ⊢
    grind

theorem cached_token_always_unexpired (state : State) (user : String) (identity : Nat)
    (now : Int) (token : Token) (found : lookup state user identity now = some token) :
    ∃ expires, token.expires = some expires ∧ expires > now := by
  unfold lookup at found
  split at found
  · contradiction
  · rename_i cached _
    split at found
    · rename_i valid
      have same : cached = token := Option.some.inj found
      subst cached
      simp only [Bool.and_eq_true] at valid
      cases h : token.expires with
      | none => simp [isCacheable, h] at valid
      | some expires =>
        exact ⟨expires, rfl, by simpa [isCacheable, h] using valid.2⟩
    · contradiction

def setCache (state : State) (user : String) (value : Option Token) : State :=
  { state with cache := fun candidate => if candidate = user then value else state.cache candidate }

def advanceVersion (state : State) (user : String) : State :=
  let nextEpoch := state.writeEpoch + 1
  { state with
    writeEpoch := nextEpoch
    version := fun candidate => if candidate = user then nextEpoch else state.version candidate }

def startRenew (state : State) (user : String) : State :=
  setCache (advanceVersion state user) user none

-- Provider failure returns the state as it was at completion, with no event.
def completeWrite (state : State) (user : String) (generation epoch : Nat)
    (result : Option Token) (now : Int) : State × Option Token :=
  if generation = state.generation ∧ epoch = state.version user then
    match result with
    | none => (state, none)
    | some token =>
      let committed := advanceVersion state user
      (setCache committed user (if isCacheable token.expires now then some token else none), some token)
  else (state, none)

theorem failed_renewal_evicts_stale_token (state : State) (user : String) (now : Int) :
    let started := startRenew state user
    ((completeWrite started user started.generation (started.version user) none now).1.cache user) =
      none := by
  simp [completeWrite, startRenew, setCache]

theorem stale_write_rejected (state : State) (user : String) (generation epoch : Nat)
    (result : Option Token) (now : Int)
    (stale : generation ≠ state.generation ∨ epoch ≠ state.version user) :
    completeWrite state user generation epoch result now = (state, none) := by
  rcases stale with stale | stale <;> simp [completeWrite, stale]

def reset (state : State) : State :=
  ⟨state.generation + 1, state.writeEpoch + 1, fun _ => 0, fun _ => none⟩

-- The JavaScript cache compares references, not token bytes or credential identities.
-- A cached object is installed at exactly one commit. Its user's version records
-- that commit until replacement or eviction, even across writes for other users.
-- A stale or uncacheable provision has no matching cache reference.
def finishRenew (state : State) (user : String) (generation epoch : Nat)
    (result : Option Token) (now : Int) : State × Option Nat :=
  let (next, event) := completeWrite state user generation epoch result now
  (next, event.bind fun token =>
    if isCacheable token.expires now then some next.writeEpoch else none)

def afterRetry (state : State) (user : String) (provision : Option Nat) (code : String) : State :=
  if code = "EAUTH" ∧ provision = some (state.version user) then
    setCache state user none
  else state

theorem non_auth_failure_preserves_cache (state : State) (user code : String)
    (provision : Option Nat) (other : code ≠ "EAUTH") :
    afterRetry state user provision code = state := by
  simp [afterRetry, other]

theorem rejection_preserves_other_users (state : State) (user other : String)
    (provision : Option Nat) (distinct : other ≠ user) :
    (afterRetry state user provision "EAUTH").cache other = state.cache other ∧
      (afterRetry state user provision "EAUTH").version other = state.version other := by
  unfold afterRetry
  split <;> simp [setCache, distinct]

theorem stale_renewal_cannot_evict (state : State) (user : String) (generation epoch : Nat)
    (token : Token) (now : Int) (later : State)
    (stale : generation ≠ state.generation ∨ epoch ≠ state.version user) :
    let result := finishRenew state user generation epoch (some token) now
    result.1 = state ∧ afterRetry later user result.2 "EAUTH" = later := by
  simp [finishRenew, stale_write_rejected state user generation epoch _ now stale, afterRetry]

-- The provider succeeds. The simulated server can still reject its result.
def renew (state : State) (user : String) (token : Token) (now : Int) : State × Option Nat :=
  let started := startRenew state user
  finishRenew started user started.generation (started.version user) (some token) now

theorem renewal_installs_fresh_reference (state : State) (user : String) (token : Token)
    (now : Int) (valid : isCacheable token.expires now = true) :
    let result := renew state user token now
    state.writeEpoch < result.1.writeEpoch ∧
      result.1.version user = result.1.writeEpoch ∧
      result.2 = some result.1.writeEpoch ∧ result.1.cache user = some token := by
  simp [renew, startRenew, finishRenew, completeWrite, advanceVersion, setCache, valid]
  omega

theorem rejected_renewal_not_reused (state : State) (user : String) (token : Token)
    (now later : Int) (identity : Nat) :
    let result := renew state user token now
    let rejected := afterRetry result.1 user result.2 "EAUTH"
    rejected.cache user = none ∧ lookup rejected user identity later = none := by
  cases valid : isCacheable token.expires now <;>
    simp [renew, startRenew, finishRenew, completeWrite, advanceVersion, setCache,
      valid, afterRetry, lookup]

-- A second successful renewal may return exactly the same bytes and expiry.
-- Its reference must still differ from the rejected provision's reference.
theorem same_token_replacement_survives (state : State) (user : String) (token : Token)
    (now : Int) (valid : isCacheable token.expires now = true) :
    let first := renew state user token now
    let second := renew first.1 user token now
    first.2 ≠ second.2 ∧
      (afterRetry second.1 user first.2 "EAUTH").cache user = some token := by
  have first := renewal_installs_fresh_reference state user token now valid
  have second := renewal_installs_fresh_reference (renew state user token now).1 user token now valid
  obtain ⟨_, _, ref₁, _⟩ := first
  obtain ⟨lt, version, ref₂, cached⟩ := second
  simp [afterRetry, ref₁, ref₂, version, Nat.ne_of_lt lt, cached]

theorem delayed_rejection_after_reset (state : State) (user : String) (token fresh : Token)
    (now : Int) (valid : isCacheable fresh.expires now = true) :
    let old := renew state user token now
    let cleared := reset old.1
    let next := (completeWrite cleared user cleared.generation (cleared.version user) (some fresh) now).1
    (afterRetry next user old.2 "EAUTH").cache user = some fresh := by
  cases oldValid : isCacheable token.expires now <;>
    simp [renew, startRenew, finishRenew, completeWrite, advanceVersion, reset, setCache,
      oldValid, valid, afterRetry]

end Formal.OAuthCache
