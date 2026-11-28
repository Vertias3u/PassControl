/- Decision model for lib/mandate/check.ts. Helper outcomes are inputs, not
   assertions about helper correctness. The ordered list is the real order:
   shape/proof/intent/read, status/expiry/start/mode, stops/passport, public hash,
   first matching clause (audience AND act), clause expiry/currency/perAct,
   saved answer, totals, nonce, peek/reserve/commit.
   Time comparisons and parsed fields are represented by booleans. Clause
   matching keeps actual audience/act equality. Error strings/receipts/remaining
   are omitted except refusal reasons. previous/raced/committed are full helper
   outcomes: replay bypasses totals; commit may independently refuse. A body
   origin is accepted but unused, exactly as parseCheckBody does. -/
namespace Mandate.Check
inductive Answer where
  | inside | outside (reason : String) | revoked | expired | stopped
  deriving DecidableEq, Repr
structure Clause where
  audience : Nat
  act : Nat
  expired : Bool
  currencyBad : Bool
  perActBad : Bool
  deriving DecidableEq
inductive Mode where
  | enforce | trial
  deriving DecidableEq, Repr
structure Input where
  shapeBad : Bool
  proofBad : Bool
  intentBad : Bool
  readBad : Bool
  revoked : Bool
  expired : Bool
  notStarted : Bool
  mode : Mode
  stopped : Bool
  passportBad : Bool
  tokenHash : Nat
  currentHash : Nat
  audience : Nat
  act : Nat
  clauses : List Clause
  previous : Option Answer
  totalsCurrencyBad : Bool
  unsafeTotals : Bool
  totalBad : Bool
  countBad : Bool
  nonceOK : Bool
  commit : Bool
  reserveOK : Bool
  raced : Option Answer
  committed : Answer

abbrev Guard := Bool × Answer
/-- The first refusal; later entries are semantically unobserved. -/
def firstFailure : List Guard → Option Answer
  | [] => none
  | (bad, answer) :: rest => if bad then some answer else firstFailure rest

def clear : List Guard → Prop
  | [] => True
  | (bad, _) :: rest => bad = false ∧ clear rest

theorem firstFailure_none_iff (gs : List Guard) : firstFailure gs = none ↔ clear gs := by
  induction gs with
  | nil => simp [firstFailure, clear]
  | cons g gs ih =>
    rcases g with ⟨bad, answer⟩
    cases bad <;> simp [firstFailure, clear, ih]

def earlyGuards (i : Input) : List Guard :=
  [(i.shapeBad, .outside "shape"), (i.proofBad, .outside "invalid_proof"),
   (i.intentBad, .outside "unsigned_intent"), (i.readBad, .outside "cannot_count"),
   (i.revoked, .revoked), (i.expired, .expired), (i.notStarted, .outside "not_started"),
   (i.mode != .enforce, .outside "trial"), (i.stopped, .stopped), (i.passportBad, .outside "invalid_passport"),
   (i.currentHash != i.tokenHash, .outside "mandate_changed")]

def clauseMatches (i : Input) (c : Clause) : Bool := c.audience == i.audience && c.act == i.act

def clauseGuards (c : Clause) : List Guard :=
  [(c.expired, .expired), (c.currencyBad, .outside "currency"),
   (c.perActBad, .outside "per_act")]

def totalGuards (i : Input) : List Guard :=
  [(i.totalsCurrencyBad, .outside "currency"), (i.unsafeTotals, .outside "cannot_count"),
   (i.totalBad, .outside "total"), (i.countBad, .outside "count")]

def afterTotals (i : Input) : Answer :=
  if !i.nonceOK then i.raced.getD (.outside "replay")
  else if !i.commit then .inside
  else if !i.reserveOK then i.raced.getD (.outside "cannot_count")
  else i.committed

def afterClause (i : Input) : Answer :=
  match i.previous with
  | some a => a
  | none => (firstFailure (totalGuards i)).getD (afterTotals i)

def decide (i : Input) (_bodyOrigin : Nat) : Answer :=
  match firstFailure (earlyGuards i) with
  | some a => a
  | none => match i.clauses.find? (clauseMatches i) with
    | none => .outside "clause"
    | some c => (firstFailure (clauseGuards c)).getD (afterClause i)

theorem firstFailure_ne_inside (gs : List Guard)
    (safe : ∀ g ∈ gs, g.2 ≠ .inside) : firstFailure gs ≠ some .inside := by
  induction gs with
  | nil => simp [firstFailure]
  | cons g gs ih =>
    rcases g with ⟨bad, a⟩
    have ha := safe (bad, a) (by simp)
    have ht : ∀ g ∈ gs, g.2 ≠ .inside := by
      intro g hg
      exact safe g (by simp [hg])
    cases bad <;> simp_all [firstFailure]

theorem prefix_no_inside (i : Input) (a : Answer)
    (h : firstFailure (earlyGuards i) = some a) : a ≠ .inside := by
  intro ha
  subst a
  apply firstFailure_ne_inside (earlyGuards i) ?_ h
  intro g hg
  simp only [earlyGuards, List.mem_cons, List.not_mem_nil, or_false] at hg
  rcases hg with h | h | h | h | h | h | h | h | h | h | h <;>
    subst g <;> simp

theorem inside_prefix_clear (i : Input) (origin : Nat)
    (h : decide i origin = .inside) : clear (earlyGuards i) := by
  apply (firstFailure_none_iff _).mp
  cases e : firstFailure (earlyGuards i) with
  | none => rfl
  | some a =>
    have ha : a = .inside := by simpa [decide, e] using h
    exact False.elim (prefix_no_inside i a e ha)

theorem inside_every_earlier_condition (i : Input) (origin : Nat)
    (h : decide i origin = .inside) :
    i.shapeBad = false ∧ i.proofBad = false ∧ i.intentBad = false ∧
    i.readBad = false ∧ i.revoked = false ∧ i.expired = false ∧
    i.notStarted = false ∧ i.mode = .enforce ∧ i.stopped = false ∧ i.passportBad = false ∧
    i.currentHash = i.tokenHash := by
  have hc := inside_prefix_clear i origin h
  simpa [earlyGuards, clear] using hc

/-- Every non-enforcing mission refuses, even saved or raced inside answers. -/
theorem trial_never_inside (i : Input) (origin : Nat) (h : i.mode ≠ .enforce) :
    decide i origin ≠ .inside := by
  intro hi
  exact h (inside_every_earlier_condition i origin hi).2.2.2.2.2.2.2.1

theorem stopped_never_inside (i : Input) (origin : Nat) (h : i.stopped = true) :
    decide i origin ≠ .inside := by
  intro hi
  have := (inside_every_earlier_condition i origin hi).2.2.2.2.2.2.2.2.1
  simp_all

theorem revoked_never_inside (i : Input) (origin : Nat) (h : i.revoked = true) :
    decide i origin ≠ .inside := by
  intro hi
  have := (inside_every_earlier_condition i origin hi).2.2.2.2.1
  simp_all

theorem expired_never_inside (i : Input) (origin : Nat) (h : i.expired = true) :
    decide i origin ≠ .inside := by
  intro hi
  have := (inside_every_earlier_condition i origin hi).2.2.2.2.2.1
  simp_all

theorem narrowed_never_inside (i : Input) (origin : Nat)
    (h : i.currentHash ≠ i.tokenHash) : decide i origin ≠ .inside := by
  intro hi
  exact h (inside_every_earlier_condition i origin hi).2.2.2.2.2.2.2.2.2.2

theorem body_origin_irrelevant (i : Input) (a b : Nat) : decide i a = decide i b := rfl

theorem inside_clause_passed (i : Input) (origin : Nat)
    (h : decide i origin = .inside) :
    ∃ c, i.clauses.find? (clauseMatches i) = some c ∧
      c.audience = i.audience ∧ c.act = i.act ∧
      c.expired = false ∧ c.currencyBad = false ∧ c.perActBad = false := by
  have hp := (firstFailure_none_iff _).mpr (inside_prefix_clear i origin h)
  simp only [decide, hp] at h
  cases e : i.clauses.find? (clauseMatches i) with
  | none => simp [e] at h
  | some c =>
    have hm := List.find?_some e
    simp only [clauseMatches, Bool.and_eq_true, beq_iff_eq] at hm
    refine ⟨c, rfl, hm.1, hm.2, ?_⟩
    simp only [e, clauseGuards, firstFailure] at h
    cases he : c.expired <;> cases hc : c.currencyBad <;>
      cases ha : c.perActBad <;> simp_all

theorem inside_afterClause (i : Input) (origin : Nat)
    (h : decide i origin = .inside) : afterClause i = .inside := by
  have hp := (firstFailure_none_iff _).mpr (inside_prefix_clear i origin h)
  simp only [decide, hp] at h
  cases e : i.clauses.find? (clauseMatches i) with
  | none => simp [e] at h
  | some c =>
    simp only [e, clauseGuards, firstFailure] at h
    cases he : c.expired <;> cases hc : c.currencyBad <;>
      cases ha : c.perActBad <;> simp_all

/-- Totals are required for a fresh answer; a saved answer deliberately bypasses them. -/
theorem fresh_inside_totals_passed (i : Input)
    (fresh : i.previous = none) (h : afterClause i = .inside) :
    clear (totalGuards i) := by
  simp only [afterClause, fresh, totalGuards, firstFailure] at h
  cases h₁ : i.totalsCurrencyBad <;> cases h₂ : i.unsafeTotals <;>
    cases h₃ : i.totalBad <;> cases h₄ : i.countBad <;>
    simp_all [totalGuards, clear]

theorem inside_fresh_totals_passed (i : Input) (origin : Nat)
    (fresh : i.previous = none) (h : decide i origin = .inside) :
    i.totalsCurrencyBad = false ∧ i.unsafeTotals = false ∧
      i.totalBad = false ∧ i.countBad = false := by
  have hc := fresh_inside_totals_passed i fresh (inside_afterClause i origin h)
  simpa [totalGuards, clear] using hc

/-- Explicitly pins status/expiry before stops, contrary to the brief's shorthand. -/
theorem revoked_precedes_stopped (i : Input)
    (a : i.shapeBad = false) (b : i.proofBad = false)
    (c : i.intentBad = false) (d : i.readBad = false)
    (r : i.revoked = true) (origin : Nat) : decide i origin = .revoked := by
  simp [decide, earlyGuards, firstFailure, a, b, c, d, r]
end Mandate.Check
