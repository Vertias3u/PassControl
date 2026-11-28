/- One clause, atomic scripts, fixed caps, exact nonnegative integers.
   held contains pending AND committed reservations: commit does not change Redis.
   Nat subtraction agrees with HINCRBY on consistent states; see REPORT. -/
namespace Mandate.Counter
structure State where
  amount : Nat
  count : Nat
  held : Nat → Option Nat
inductive Reply where
  | admitted (count amount : Nat)
  | pending | total | count
  deriving DecidableEq
structure Input where
  signature : Nat
  amount : Nat
  floorAmount : Nat
  floorCount : Nat
  totalCap : Option Nat
  countCap : Option Nat

def exceeds (cap : Option Nat) (n : Nat) : Bool :=
  match cap with | none => false | some c => n > c

def reserve (s : State) (i : Input) : State × Reply :=
  let amount := max s.amount i.floorAmount + i.amount
  let count := max s.count i.floorCount + 1
  if (s.held i.signature).isSome then (s, .pending)
  else if exceeds i.totalCap amount then (s, .total)
  else if exceeds i.countCap count then (s, .count)
  else (⟨amount, count, fun k => if k = i.signature then some i.amount else s.held k⟩,
    .admitted count amount)

def release (s : State) (signature : Nat) : State × Bool :=
  match s.held signature with
  | none => (s, false)
  | some amount =>
    (⟨s.amount - amount, s.count - 1,
      fun k => if k = signature then none else s.held k⟩, true)

/-- Successful DB commit and uncertain writes have no Redis operation. -/
def commit (s : State) : State := s
inductive Event where
  | reserve (signature amount floorAmount floorCount : Nat)
  | release (signature : Nat)
  | commit

def step (totalCap countCap : Option Nat) (s : State) : Event → State
  | .reserve k a fa fc => (reserve s ⟨k, a, fa, fc, totalCap, countCap⟩).1
  | .release k => (release s k).1
  | .commit => commit s

def run (tc cc : Option Nat) (s : State) : List Event → State
  | [] => s
  | e :: es => run tc cc (step tc cc s e) es

def bounded (tc cc : Option Nat) (s : State) : Prop :=
  exceeds tc s.amount = false ∧ exceeds cc s.count = false

theorem duplicate_unchanged (s : State) (i : Input)
    (h : (s.held i.signature).isSome = true) : reserve s i = (s, .pending) := by
  simp [reserve, h]

/-- C4 after an arbitrary history, including commits. -/
theorem replay_refused_after_history (tc cc : Option Nat) (s : State)
    (es : List Event) (i : Input)
    (h : ((run tc cc s es).held i.signature).isSome = true) :
    reserve (run tc cc s es) i = (run tc cc s es, .pending) :=
  duplicate_unchanged _ _ h

/-- C1's local guarantee: an admission requires an absent field. -/
theorem admitted_was_absent (s : State) (i : Input) (c a : Nat)
    (h : (reserve s i).2 = .admitted c a) : s.held i.signature = none := by
  cases he : s.held i.signature with
  | none => rfl
  | some n => simp [reserve, he] at h

theorem admitted_stores_once (s : State) (i : Input) (c a : Nat)
    (h : (reserve s i).2 = .admitted c a) :
    (reserve s i).1.held i.signature = some i.amount := by
  unfold reserve at h ⊢
  dsimp only at h ⊢
  split at h <;> simp_all
  split at h <;> simp_all
  split at h <;> simp_all

theorem reserve_bounded (s : State) (i : Input)
    (h : bounded i.totalCap i.countCap s) :
    bounded i.totalCap i.countCap (reserve s i).1 := by
  unfold reserve
  try dsimp only
  split <;> try exact h
  split <;> try exact h
  split <;> try exact h
  simp_all [bounded]

theorem exceeds_sub (cap : Option Nat) (n a : Nat)
    (h : exceeds cap n = false) : exceeds cap (n - a) = false := by
  cases cap with
  | none => rfl
  | some c => simp [exceeds] at h ⊢; omega

theorem release_bounded (s : State) (k : Nat) (tc cc : Option Nat)
    (h : bounded tc cc s) : bounded tc cc (release s k).1 := by
  cases he : s.held k with
  | none => simpa [release, he] using h
  | some a => exact ⟨by simpa [release, he] using exceeds_sub tc s.amount a h.1,
                       by simpa [release, he] using exceeds_sub cc s.count 1 h.2⟩

/-- C2: every finite interleaving, fixed caps, initially bounded state. -/
theorem run_bounded (tc cc : Option Nat) (s : State) (es : List Event)
    (h : bounded tc cc s) : bounded tc cc (run tc cc s es) := by
  induction es generalizing s with
  | nil => exact h
  | cons e es ih =>
    apply ih
    cases e with
    | reserve k a fa fc => exact reserve_bounded s ⟨k, a, fa, fc, tc, cc⟩ h
    | release k => exact release_bounded s k tc cc h
    | commit => exact h

/-- C3 exact raw behavior: stored amount, one count, own field only. -/
theorem release_own (s : State) (k a : Nat) (h : s.held k = some a) :
    (release s k).1.amount = s.amount - a ∧
    (release s k).1.count = s.count - 1 ∧
    (release s k).1.held k = none ∧ (release s k).2 = true := by
  simp [release, h]

theorem release_other (s : State) (k j : Nat) (h : j ≠ k) :
    (release s k).1.held j = s.held j := by
  cases he : s.held k <;> simp [release, he, h]

theorem release_unknown (s : State) (k : Nat) (h : s.held k = none) :
    release s k = (s, false) := by simp [release, h]

theorem release_twice (s : State) (k : Nat) :
    release (release s k).1 k = ((release s k).1, false) := by
  apply release_unknown
  cases he : s.held k <;> simp [release, he]

/-- Bootstrap inversion restores MAX(old Redis, DB floor), not old Redis. -/
theorem reserve_release_totals (s : State) (i : Input) (c a : Nat)
    (h : (reserve s i).2 = .admitted c a) :
    (release (reserve s i).1 i.signature).1.amount = max s.amount i.floorAmount ∧
    (release (reserve s i).1 i.signature).1.count = max s.count i.floorCount := by
  unfold reserve at h ⊢
  dsimp only at h ⊢
  split at h <;> simp_all
  split at h <;> simp_all
  split at h <;> simp_all [release] <;> omega

def empty : State := ⟨0, 0, fun _ => none⟩
def exampleInput : Input := ⟨1, 3, 0, 0, some 10, some 4⟩
theorem replay_answer_differs :
    (reserve (reserve empty exampleInput).1 exampleInput).2 ≠
      (reserve empty exampleInput).2 := by decide

/-- C1 as a lifetime claim is false: release permits another admission. -/
theorem released_signature_readmitted :
    (reserve empty exampleInput).2 = .admitted 1 3 ∧
    (reserve (release (reserve empty exampleInput).1 1).1 exampleInput).2 =
      .admitted 1 3 := by decide

/-- C3's committed no-op is false at the exported release API. -/
theorem committed_release_changes_totals :
    (release (commit (reserve empty exampleInput).1) 1).1.amount = 0 ∧
    (commit (reserve empty exampleInput).1).amount = 3 := by decide

theorem bootstrap_release_not_original :
    (release (reserve empty { exampleInput with floorAmount := 2 }).1 1).1.amount ≠
      empty.amount := by decide
end Mandate.Counter

/- Caller protocol accounting: definite refusals release PENDING entries only.
   This is the legal checkMandate lifecycle, not a guard in the raw release API.
   Entries carry both pending and committed acts. Baseline is DB high-water
   not represented by these entries; it can only make the reserve conservative. -/
namespace Mandate.Counter.Protocol
structure Entry where
  signature : Nat
  amount : Nat
  committed : Bool := false

def money (es : List Entry) : Nat := (es.map (·.amount)).sum
def multiplicity (es : List Entry) (k : Nat) : Nat :=
  (es.filter (fun e => e.signature == k)).length
structure Book where
  entries : List Entry := []
  baseAmount : Nat := 0
  baseCount : Nat := 0

def amount (b : Book) := b.baseAmount + money b.entries
def count (b : Book) := b.baseCount + b.entries.length

def reserve (b : Book) (i : Mandate.Counter.Input) : Book :=
  if b.entries.any (fun e => e.signature == i.signature) then b
  else if exceeds i.totalCap (max (amount b) i.floorAmount + i.amount) then b
  else if exceeds i.countCap (max (count b) i.floorCount + 1) then b
  else ⟨⟨i.signature, i.amount, false⟩ :: b.entries,
    max (amount b) i.floorAmount - money b.entries,
    max (count b) i.floorCount - b.entries.length⟩

def commitEntries (es : List Entry) (k : Nat) : List Entry :=
  es.map (fun e => if e.signature = k then { e with committed := true } else e)
def releaseEntries (es : List Entry) (k : Nat) : List Entry :=
  es.filter (fun e => e.signature != k || e.committed)
def commit (b : Book) (k : Nat) : Book := { b with entries := commitEntries b.entries k }
def release (b : Book) (k : Nat) : Book := { b with entries := releaseEntries b.entries k }

theorem money_filter_le (es : List Entry) (p : Entry → Bool) :
    money (es.filter p) ≤ money es := by
  induction es with
  | nil => simp [money]
  | cons e es ih => cases hp : p e <;> simp_all [money] <;> omega

theorem commit_money (es : List Entry) (k : Nat) :
    money (commitEntries es k) = money es := by
  induction es with
  | nil => rfl
  | cons e es ih =>
    simp only [commitEntries, List.map_cons, money, List.map_cons, List.sum_cons] at *
    split <;> simp_all

theorem commit_multiplicity (es : List Entry) (k j : Nat) :
    multiplicity (commitEntries es k) j = multiplicity es j := by
  induction es with
  | nil => rfl
  | cons e es ih =>
    simp only [commitEntries, List.map_cons, multiplicity] at *
    split <;> cases hj : e.signature == j <;> simp_all

theorem release_multiplicity_le (es : List Entry) (k j : Nat) :
    multiplicity (releaseEntries es k) j ≤ multiplicity es j := by
  induction es with
  | nil => simp [multiplicity, releaseEntries]
  | cons e es ih =>
    cases hk : (e.signature != k || e.committed) <;>
      cases hj : e.signature == j <;>
      simp_all [multiplicity, releaseEntries, List.filter_cons] <;> omega

def bounded (tc cc : Option Nat) (b : Book) : Prop :=
  exceeds tc (amount b) = false ∧ exceeds cc (count b) = false

theorem reserve_totals (b : Book) (i : Mandate.Counter.Input)
    (fresh : b.entries.any (fun e => e.signature == i.signature) = false)
    (ha : exceeds i.totalCap (max (amount b) i.floorAmount + i.amount) = false)
    (hc : exceeds i.countCap (max (count b) i.floorCount + 1) = false) :
    amount (reserve b i) = max (amount b) i.floorAmount + i.amount ∧
    count (reserve b i) = max (count b) i.floorCount + 1 := by
  have hma : money b.entries ≤ max (amount b) i.floorAmount := by unfold amount; omega
  have hmc : b.entries.length ≤ max (count b) i.floorCount := by unfold count; omega
  simp [reserve, fresh, ha, hc, amount, count, money] at *
  omega

theorem reserve_bounded (b : Book) (i : Mandate.Counter.Input)
    (h : bounded i.totalCap i.countCap b) : bounded i.totalCap i.countCap (reserve b i) := by
  unfold reserve
  try dsimp only
  split <;> try exact h
  split <;> try exact h
  split <;> try exact h
  rename_i hf ha hc
  have totals := reserve_totals b i (by simpa using hf) (by simpa using ha) (by simpa using hc)
  simp only [reserve, hf, ha, hc, Bool.false_eq_true, ↓reduceIte] at totals
  exact ⟨by simpa [totals.1] using (show exceeds i.totalCap (max (amount b) i.floorAmount + i.amount) = false by simpa using ha),
    by simpa [totals.2] using (show exceeds i.countCap (max (count b) i.floorCount + 1) = false by simpa using hc)⟩

theorem exceeds_mono (cap : Option Nat) (a b : Nat) (le : a ≤ b)
    (h : exceeds cap b = false) : exceeds cap a = false := by
  cases cap with
  | none => rfl
  | some c => simp [exceeds] at h ⊢; omega

theorem release_bounded (b : Book) (k : Nat) (tc cc : Option Nat)
    (h : bounded tc cc b) : bounded tc cc (release b k) := by
  apply And.intro
  · apply exceeds_mono tc _ (amount b) ?_ h.1
    have hm := money_filter_le b.entries (fun e => e.signature != k || e.committed)
    simpa [amount, release, releaseEntries] using Nat.add_le_add_left hm b.baseAmount
  · apply exceeds_mono cc _ (count b) ?_ h.2
    have hl := List.length_filter_le (fun e : Entry => e.signature != k || e.committed) b.entries
    simpa [count, release, releaseEntries] using Nat.add_le_add_left hl b.baseCount

theorem commit_bounded (b : Book) (k : Nat) (tc cc : Option Nat)
    (h : bounded tc cc b) : bounded tc cc (commit b k) := by
  change exceeds tc (b.baseAmount + money (commitEntries b.entries k)) = false ∧
    exceeds cc (b.baseCount + (commitEntries b.entries k).length) = false
  rw [commit_money]
  simpa [bounded, amount, count, commitEntries] using h

inductive Event where
  | reserve (signature amount floorAmount floorCount : Nat)
  | commit (signature : Nat)
  | release (signature : Nat)
def step (tc cc : Option Nat) (b : Book) : Event → Book
  | .reserve k a fa fc => reserve b ⟨k, a, fa, fc, tc, cc⟩
  | .commit k => commit b k
  | .release k => release b k
def run (tc cc : Option Nat) (b : Book) : List Event → Book
  | [] => b
  | e :: es => run tc cc (step tc cc b e) es

/-- C2 for committed + pending amounts/counts, with conservative bootstrap. -/
theorem run_bounded (tc cc : Option Nat) (b : Book) (es : List Event)
    (h : bounded tc cc b) : bounded tc cc (run tc cc b es) := by
  induction es generalizing b with
  | nil => exact h
  | cons e es ih =>
    apply ih
    cases e with
    | reserve k a fa fc => exact reserve_bounded b ⟨k, a, fa, fc, tc, cc⟩ h
    | commit k => exact commit_bounded b k tc cc h
    | release k => exact release_bounded b k tc cc h

def unique (b : Book) : Prop := ∀ k, multiplicity b.entries k ≤ 1

theorem absent_multiplicity (es : List Entry) (k : Nat)
    (h : es.any (fun e => e.signature == k) = false) : multiplicity es k = 0 := by
  induction es with
  | nil => rfl
  | cons e es ih =>
    cases he : e.signature == k <;> simp_all [multiplicity, List.any_cons]

theorem reserve_unique (b : Book) (i : Mandate.Counter.Input) (h : unique b) :
    unique (reserve b i) := by
  unfold reserve
  split <;> try exact h
  split <;> try exact h
  split <;> try exact h
  rename_i hf _ _
  have hz := absent_multiplicity b.entries i.signature (by simpa using hf)
  intro k
  by_cases hk : k = i.signature
  · subst k
    simpa [multiplicity] using Nat.succ_le_succ (Nat.le_of_eq hz)
  · simpa [multiplicity, Ne.symm hk] using h k

/-- C1 net accounting: no signature occurs twice among committed + pending. -/
theorem run_unique (tc cc : Option Nat) (b : Book) (es : List Event)
    (h : unique b) : unique (run tc cc b es) := by
  induction es generalizing b with
  | nil => exact h
  | cons e es ih =>
    apply ih
    cases e with
    | reserve k a fa fc => exact reserve_unique b ⟨k, a, fa, fc, tc, cc⟩ h
    | commit k => intro j; simpa [step, commit, commit_multiplicity] using h j
    | release k => intro j; exact Nat.le_trans (release_multiplicity_le b.entries k j) (h j)

/-- A legal release of a committed signature is ignored by the CALLER protocol. -/
theorem release_committed_unchanged (b : Book) (k : Nat)
    (h : ∀ e ∈ b.entries, e.signature = k → e.committed = true) : release b k = b := by
  have hf : releaseEntries b.entries k = b.entries := by
    apply List.filter_eq_self.mpr
    intro e he
    by_cases hk : e.signature = k
    · simp [h e he hk]
    · simp [hk]
  simp [release, hf]

/-- Explicit numeric statement of C2 for the act list, not just the Redis upper bound. -/
theorem run_liabilities_bounded (tc cc : Option Nat) (b : Book) (es : List Event)
    (h : bounded tc cc b) :
    exceeds tc (money (run tc cc b es).entries) = false ∧
    exceeds cc (run tc cc b es).entries.length = false := by
  have hb := run_bounded tc cc b es h
  exact ⟨exceeds_mono tc _ _ (by unfold amount; omega) hb.1,
    exceeds_mono cc _ _ (by unfold count; omega) hb.2⟩
end Mandate.Counter.Protocol
