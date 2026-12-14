import Lean.Data.Json
import Formal.AccessPolicy
import Formal.OAuthCache
import Formal.PoolLimits
import Formal.SendResults
import Formal.TestMessageUrl

open Lean

-- Enumerate each finite product with do notation.
local instance : Bind List := ⟨fun xs f => xs.flatMap f⟩
local instance : Pure List := ⟨fun x => [x]⟩

-- Send inputs and their model predictions together. No checked-in vectors.
namespace Results

open Formal.SendResults

def tag : Field String → String
  | .missing => "missing"
  | .undefined => "undefined"
  | .value source => source

def variants (source : String) : List (Field String) := [.missing, .undefined, .value source]

def fields : List Json := do
  let mode ← ["legacy", "realistic"]
  let held ← [false, true]
  let saved ← variants "saved"
  let queued ← variants "queued"
  let predict (required : Bool) (base rendered : Field String) :=
    tag (spread rendered (configure required 0 (if held then 1 else 0) base saved queued))
  -- Each label denotes the winning source of a field. The driver gives every
  -- source distinct values appropriate to the field's TypeScript type.
  pure <| Json.mkObj [
    ("mode", toJson mode), ("held", toJson held),
    ("saved", toJson (tag saved)), ("queued", toJson (tag queued)),
    ("required", toJson (predict true (.value "base") .missing)),
    ("optional", toJson (predict false .missing .missing)),
    ("capabilities", toJson (predict false (.value "base") .missing)),
    ("output", toJson (predict false .missing (.value "rendered")))]

def checks : List Json := do
  let mode ← ["legacy", "realistic"]
  let failed ← [false, true]
  let held ← [false, true]
  let (reservation, outcome) ← [("none", none), ("success", some none), ("error", some (some 2))]
  let initial : FailureState := ⟨0, 0, false, false⟩
  let first := checkOutcome initial 0 none (fun state => (armOnce (reset state 1), failed))
  let next : PendingCheck := ⟨1, none, fun s => (s, false)⟩
  let pending := [{next with generation := if held then 0 else 1, reserved := outcome}, next, next]
  let traces := (List.range 4).map fun n =>
    let (state, outcomes) := runPending first.1 (pending.take n)
    Json.mkObj [("error", toJson ((first.2 :: outcomes).getLast? |>.join)),
      ("shouldFail", toJson state.shouldFail), ("once", toJson state.once)]
  pure <| Json.mkObj [
    ("mode", toJson mode), ("failed", toJson failed), ("held", toJson held),
    ("reservation", toJson reservation), ("expected", toJson traces)]

end Results

namespace OAuth

open Formal.OAuthCache

def initial : State := ⟨0, 0, fun _ => 0, fun _ => none⟩
def now : Int := 1

def retries : List Json := do
  let expires ← [none, some 0, some 2]
  let action ← ["none", "replace", "resetReplace", "other", "reset"]
  let code ← ["EAUTH", "EDELIVERY"]
  let (state, reference) := renew initial "a" ⟨"same", 0, expires⟩ now
  let replacement : Token := ⟨"same", 0, some 2⟩
  let later := match action with
    | "replace" => (renew state "a" replacement now).1
    | "resetReplace" => (renew (reset state) "a" replacement now).1
    | "other" => (renew state "b" replacement now).1
    | "reset" => reset state
    | _ => state
  let final := afterRetry later "a" reference code
  let hits := ["a", "b"].map fun user => (lookup final user 0 now).map Token.value
  pure <| Json.mkObj [("expires", toJson expires), ("action", toJson action),
    ("code", toJson code), ("expected", toJson hits)]

-- Both requests start before either provider calls back. A probe can itself
-- write a cache entry, so replay from scratch for each identity under test.
def races : List Json := do
  let key ← ["clientId", "provider"]
  let order ← [(0, 1), (1, 0)]
  let clear ← [false, true]
  let probe ← [0, 1]
  let finish (state : State) (identity : Nat) :=
    completeWrite state "a" initial.generation (initial.version "a")
      (some ⟨s!"token-{identity}", identity, some 2⟩) now
  let (first, event) := finish initial order.1
  let (last, delayed) := finish (if clear then reset first else first) order.2
  let events := [event, delayed].filterMap (fun e => e.map Token.value)
  pure <| Json.mkObj [("key", toJson key), ("order", toJson [order.1, order.2]),
    ("clear", toJson clear), ("probe", toJson probe), ("events", toJson events),
    ("expected", toJson ((lookup last "a" probe now).map Token.value))]

end OAuth

open Formal.AccessPolicy in
def fixtures : List Json := do
  let key ← ["path", "href"]
  let replace ← [false, true]
  let original := "https://example.test/first"
  let target ← [original, "https://example.test/second"]
  let (cache, first) := substituteFixture (fun _ => none) 0 original "first.txt" "first bytes"
  let (_, last) := substituteFixture cache (if replace then 1 else 0) target "edited.txt" "second bytes"
  pure <| Json.mkObj [("key", toJson key), ("replace", toJson replace),
    ("original", toJson original), ("target", toJson target),
    ("requests", toJson (first.requests ++ last.requests)),
    ("filename", toJson last.filename), ("bytes", toJson last.bytes)]

open Formal.TestMessageUrl in
def urls : List Json := do
  let base ← ["https://mail.example.test", "https://mail.example.test/base///"]
  let id ← ["", ".", "..", "a.b", "☃/résumé?#", "%2F", "🦀", "safe-_.!~*'()"]
  let trailing ← [false, true]
  let response := "250 [ignored] OK [STATUS=sent MSGID=" ++ id ++ "]" ++ (if trailing then " extra" else "")
  let url := (bracketSpan response.toList).bind fun _ =>
    (messageSegment id).map fun encoded =>
      String.ofList (stripTrailingSlashes base.toList) ++ "/message/" ++
        String.ofList (encoded.map fun byte => Char.ofNat byte.toNat)
  pure <| Json.mkObj [("base", toJson base), ("response", toJson response), ("url", toJson url)]

-- Hold the scheduled microtasks, then release them together in insertion order.
open Formal.PoolLimits in
def predictNotifications (steps : List String) : Array String := Id.run do
  let mut state : Notifications := ⟨0, 0, true⟩
  let mut pending : Array (String × Notifications) := #[]
  for step in steps do
    if step = "reset" then state := resetNotifications state
    else if step = "close" then
      state := updateIdle state false
      pending := pending.push ("clear", state)
    else
      state := updateIdle (updateIdle state false) true
      pending := pending.push ("idle", state)
  return pending.filterMap fun (kind, saved) =>
    if (if kind = "idle" then deliverIdle else deliverClear) saved state then some kind else none

def notifications : List Json := do
  let steps ← [["send"], ["send", "send"], ["send", "reset"], ["send", "reset", "send"],
    ["send", "close"], ["close"], ["close", "reset"], ["send", "close", "reset", "send"]]
  pure <| Json.mkObj [("steps", toJson steps), ("expected", toJson (predictNotifications steps))]

def main : IO Unit := do
  let cases := Json.mkObj [("fields", toJson Results.fields), ("checks", toJson Results.checks),
    ("retries", toJson OAuth.retries), ("races", toJson OAuth.races), ("fixtures", toJson fixtures),
    ("urls", toJson urls), ("notifications", toJson notifications)]
  IO.println cases.compress
