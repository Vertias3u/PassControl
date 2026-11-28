/- Stopped item. rootHash in sealMission is the hash of revision zero's parsed
   document, not an evidence commitment. Documents/hashes abstracted as Nat;
   no injectivity premise is necessary for this counterexample. -/
namespace Mandate.Seal
structure Evidence where
  rootDocument : Nat
  laterDocuments : List Nat
  receipts : List Nat

def root (hashMission : Nat → Nat) (e : Evidence) : Nat := hashMission e.rootDocument

theorem receipts_do_not_bind_root (hashMission : Nat → Nat) (e : Evidence)
    (receipts : List Nat) : root hashMission { e with receipts := receipts } = root hashMission e := rfl

theorem later_revisions_do_not_bind_root (hashMission : Nat → Nat) (e : Evidence)
    (later : List Nat) : root hashMission { e with laterDocuments := later } = root hashMission e := rfl
end Mandate.Seal

/- Executable verdict model. Helper functions are supplied, never evidence-owned
   verification or hashing. See REPORT for the helper boundary. -/
namespace Mandate.Seal
inductive Kind where
  | root | narrowed | widened
  deriving DecidableEq
inductive Comparison where
  | narrower | same | wider
  deriving DecidableEq
structure Revision where
  document : Nat
  kind : Kind
  number : Nat
  safeNumber : Bool
  signature : Nat
  ownerKey : Option Nat
structure Context where
  mission : Nat
  mode : Nat
  revision : Nat
  parentHash : Option Nat
  hash : Nat
structure Clause where
  key : Nat
  totalCap : Option Nat
  countCap : Option Nat
inductive Decision where
  | inside | shadowIn | outside | approved | shadowOut | na | unknown
  deriving DecidableEq
structure Receipt where
  mission : Nat
  hash : Nat
  decision : Decision
  sent : Bool
  cost : Nat
  isDoor : Bool
  validDoor : Bool
  agent : Nat
  signature : Nat
  fingerprint : Nat
  clauseKey : Nat
  currency : Nat
  amount : Nat
  claimed : Nat
  current : Nat
  changedReason : Bool
  /-- Clause, where/act, window, currency, safe sum and per-act guards. -/
  publicChecks : Bool
  clauseCaps : Clause
structure Functions where
  hash : Nat → Nat
  parse : Nat → Bool
  compare : Nat → Nat → Comparison
  verify : Nat → Context → Nat → Bool
  decide : Nat → Receipt → Option Bool
  publicHash : Nat → Nat
  agent : Nat → Nat
  clauses : Nat → List Clause
  money : Nat → Nat
structure Input where
  mission : Nat
  mode : Nat
  trusted : List Nat
  primaryKey : Nat
  revisions : List Revision
  receipts : List Receipt

def approved (f : Functions) (i : Input) (r : Revision) (parent : Option Nat) : Bool :=
  let key := r.ownerKey.getD i.primaryKey
  i.trusted.contains key && r.safeNumber &&
    f.verify key ⟨i.mission, i.mode, r.number, parent, f.hash r.document⟩ r.signature

def rootOK (f : Functions) (i : Input) : Bool :=
  match i.revisions with
  | [] => false  -- seal.ts: "no root revision" (guard added 2026-11-24)
  | r :: _ => f.parse r.document && (r.kind == .root) && approved f i r none

def links : List Revision → List (Revision × Revision)
  | [] => []
  | [_] => []
  | p :: r :: rest => (p, r) :: links (r :: rest)

def linkOK (f : Functions) (i : Input) (p r : Revision) : Bool :=
  f.parse r.document && (!r.safeNumber || r.number == p.number + 1) &&
    match f.compare p.document r.document with
    | .narrower => true
    | .same => false
    | .wider => (r.kind == .widened) && approved f i r (some (f.hash p.document))

def chainOK (f : Functions) (i : Input) : Bool :=
  rootOK f i && (links i.revisions).all (fun (p, r) => linkOK f i p r)

/-- Last hash wins, as with Map.set; no injectivity is assumed. -/
def lookup (f : Functions) (rs : List Revision) (hash : Nat) : Option Nat :=
  (rs.reverse.find? (fun r => f.parse r.document && f.hash r.document == hash)).map
    (fun r => r.document)

def bound (f : Functions) (i : Input) (r : Receipt) : Bool :=
  r.mission == i.mission && (lookup f i.revisions r.hash).isSome

def under (cap : Option Nat) (n : Nat) : Bool :=
  match cap with | none => true | some c => n <= c
structure Totals where
  amount : Nat := 0
  count : Nat := 0
  currency : Option Nat := none
structure Accounting where
  totals : Nat → Totals := fun _ => {}
  seen : List (Nat × Nat) := []
  spent : Nat := 0
  ok : Bool := true

def ordinaryOK (derived : Option Bool) (r : Receipt) : Bool :=
  !(r.decision == .outside && r.sent) &&
    match derived with
    | none => true
    | some inside =>
      if r.decision == .inside || r.decision == .shadowIn then inside
      else if r.decision == .outside || r.decision == .approved || r.decision == .shadowOut
        then !inside
      else true

def account (f : Functions) (i : Input) (s : Accounting) (r : Receipt) : Accounting :=
  match lookup f i.revisions r.hash with
  | none => { s with ok := false }
  | some doc =>
    if r.mission != i.mission then { s with ok := false }
    -- seal.ts refuses a decision the gateway never writes (guard added 2026-11-24).
    else if r.decision == .unknown then { s with ok := false }
    else if !r.isDoor then
      { s with spent := s.spent + (if r.sent then r.cost else 0),
               ok := s.ok && ordinaryOK (f.decide doc r) r }
    else if !r.validDoor || r.agent != f.agent doc then { s with ok := false }
    else if r.decision == .outside then
      { s with ok := s.ok && r.current == f.publicHash doc &&
          (!r.changedReason || r.claimed != r.current) }
    else match s.seen.lookup r.signature with
    | some fingerprint => { s with ok := s.ok && fingerprint == r.fingerprint }
    | none =>
      let seen := (r.signature, r.fingerprint) :: s.seen
      if !r.publicChecks || r.decision != .inside || r.claimed != r.current then
        { s with seen, ok := false }
      else
        let prior := s.totals r.clauseKey
        let next : Totals := ⟨prior.amount + r.amount, prior.count + 1, some r.currency⟩
        { s with
          seen := seen
          totals := fun k => if k = r.clauseKey then next else s.totals k
          ok := s.ok && (prior.currency.isNone || prior.currency == some r.currency) &&
            under r.clauseCaps.totalCap next.amount && under r.clauseCaps.countCap next.count }

def accounting (f : Functions) (i : Input) : Accounting :=
  i.receipts.foldl (account f i) ({} : Accounting)

def finalDocument (i : Input) : Option Nat := i.revisions.getLast? |>.map (·.document)
def identityHash (f : Functions) (i : Input) : Option Nat :=
  match i.revisions with
  | [] => none
  | r :: _ => if f.parse r.document then some (f.hash r.document) else none

def capsOK (f : Functions) (i : Input) : Bool :=
  match finalDocument i with
  | none => true
  | some doc =>
    (f.clauses doc).all (fun c => under c.totalCap ((accounting f i).totals c.key).amount &&
      under c.countCap ((accounting f i).totals c.key).count) &&
    (accounting f i).spent <= f.money doc

def ok (f : Functions) (i : Input) : Bool :=
  chainOK f i && i.receipts.all (bound f i) && (accounting f i).ok && capsOK f i

theorem and_parts {a b : Bool} (h : (a && b) = true) : a = true ∧ b = true := by
  simpa only [Bool.and_eq_true] using h

theorem ok_chain (f : Functions) (i : Input) (h : ok f i = true) : chainOK f i = true :=
  (and_parts (and_parts (and_parts h).1).1).1

/-- S1 for a present root: selected key is CALLER-trusted and verifies full context. -/
theorem ok_root_trusted (f : Functions) (i : Input) (r : Revision) (rs : List Revision)
    (chain : i.revisions = r :: rs) (h : ok f i = true) :
    let key := r.ownerKey.getD i.primaryKey
    key ∈ i.trusted ∧
      f.verify key ⟨i.mission, i.mode, r.number, none, f.hash r.document⟩ r.signature = true := by
  have hr := (and_parts (ok_chain f i h)).1
  simp [rootOK, chain, approved] at hr
  exact ⟨hr.2.1.1, hr.2.2⟩

/-- S2: adjacent later revision narrows or has a trusted transition approval. -/
theorem ok_later_narrower_or_signed (f : Functions) (i : Input) (p r : Revision)
    (member : (p, r) ∈ links i.revisions) (h : ok f i = true) :
    f.compare p.document r.document = .narrower ∨
      approved f i r (some (f.hash p.document)) = true := by
  have all := (and_parts (ok_chain f i h)).2
  have hl := (List.all_eq_true.mp all) (p, r) member
  cases he : f.compare p.document r.document <;> simp_all [linkOK]

/-- S3 binding for EVERY receipt, including duplicates and refusals. -/
theorem ok_receipt_bound (f : Functions) (i : Input) (r : Receipt)
    (member : r ∈ i.receipts) (h : ok f i = true) :
    r.mission = i.mission ∧ (lookup f i.revisions r.hash).isSome = true := by
  have all := (and_parts (and_parts (and_parts h).1).1).2
  simpa [bound] using (List.all_eq_true.mp all) r member

/-- S4 covers final clauses that EXIST, with deduplicated totals keyed by (where,act). -/
theorem ok_final_caps (f : Functions) (i : Input) (doc : Nat) (c : Clause)
    (last : finalDocument i = some doc) (member : c ∈ f.clauses doc)
    (h : ok f i = true) :
    under c.totalCap ((accounting f i).totals c.key).amount = true ∧
    under c.countCap ((accounting f i).totals c.key).count = true := by
  have hc : capsOK f i = true := (and_parts h).2
  simp only [capsOK, last, Bool.and_eq_true] at hc
  exact and_parts ((List.all_eq_true.mp hc.1) c member)

/-- S5: identity hash for a present, accepted root. -/
theorem ok_root_identity (f : Functions) (i : Input) (r : Revision) (rs : List Revision)
    (chain : i.revisions = r :: rs) (h : ok f i = true) :
    identityHash f i = some (f.hash r.document) := by
  have hr := (and_parts (ok_chain f i h)).1
  simp only [rootOK, chain, Bool.and_eq_true] at hr
  have hp : f.parse r.document = true := hr.1.1
  simp [identityHash, chain, hp]

theorem unclassified_decision_unchecked (r : Receipt)
    (h : r.sent = false) : ordinaryOK none r = true := by simp [ordinaryOK, h]

/-- Formerly a counterexample (the code accepted it); fixed in seal.ts 2026-11-24. -/
theorem unknown_decision_refused (f : Functions) (i : Input) (s : Accounting) (r : Receipt)
    (h : r.decision = .unknown) (hm : r.mission = i.mission) : (account f i s r).ok = false := by
  unfold account
  split <;> simp_all

/-- Formerly a counterexample (empty chains were ok); fixed in seal.ts 2026-11-24. -/
theorem empty_chain_refused (f : Functions) (mission mode primary : Nat) (trusted : List Nat)
    (receipts : List Receipt) :
    ok f ⟨mission, mode, trusted, primary, [], receipts⟩ = false := by
  simp [ok, chainOK, rootOK]
end Mandate.Seal

namespace Mandate.Seal

theorem approved_trusted (f : Functions) (i : Input) (r : Revision) (p : Option Nat)
    (h : approved f i r p = true) :
    r.ownerKey.getD i.primaryKey ∈ i.trusted ∧
      f.verify (r.ownerKey.getD i.primaryKey)
        ⟨i.mission, i.mode, r.number, p, f.hash r.document⟩ r.signature = true := by
  simp only [approved, Bool.and_eq_true, List.contains_iff_mem] at h
  exact ⟨h.1.1, h.2⟩

theorem account_ok_before (f : Functions) (i : Input) (s : Accounting) (r : Receipt)
    (h : (account f i s r).ok = true) : s.ok = true := by
  unfold account at h
  repeat' first | split at h | dsimp only at h
  all_goals simp_all [Bool.and_eq_true]

theorem account_ordinary_passed (f : Functions) (i : Input) (s : Accounting)
    (r : Receipt) (doc : Nat) (lookupDoc : lookup f i.revisions r.hash = some doc)
    (door : r.isDoor = false) (h : (account f i s r).ok = true) :
    ordinaryOK (f.decide doc r) r = true := by
  by_cases hm : r.mission = i.mission
  · by_cases hu : r.decision = .unknown
    · simp [account, lookupDoc, hm, hu] at h
    · have h' := h
      simp only [account, lookupDoc, hm, hu, door, bne_self_eq_false, Bool.false_eq_true,
        if_false, Bool.not_false, beq_self_eq_true, decide_false, ite_false, reduceCtorEq] at h'
      simp_all [Bool.and_eq_true]
  · simp [account, lookupDoc, hm] at h

/-- Sticky problems: final ok implies every earlier ordinary receipt passed. -/
theorem fold_ordinary_passed (f : Functions) (i : Input) (es : List Receipt)
    (s : Accounting) (r : Receipt) (doc : Nat) (member : r ∈ es)
    (lookupDoc : lookup f i.revisions r.hash = some doc) (door : r.isDoor = false)
    (h : (es.foldl (account f i) s).ok = true) : ordinaryOK (f.decide doc r) r = true := by
  induction es generalizing s with
  | nil => simp at member
  | cons a es ih =>
    have before : (account f i s a).ok = true := by
      have sticky : ∀ (rest : List Receipt) (state : Accounting),
          (rest.foldl (account f i) state).ok = true → state.ok = true := by
        intro rest
        induction rest with
        | nil => intro state hs; exact hs
        | cons x xs hi => intro state hs; exact account_ok_before f i state x (hi _ hs)
      exact sticky es _ h
    rcases List.mem_cons.mp member with eq | tail
    · subst a; exact account_ordinary_passed f i s r doc lookupDoc door before
    · exact ih _ tail h

/-- S3 decision agreement for classifiable ordinary receipts with known decisions. -/
theorem ok_ordinary_decision (f : Functions) (i : Input) (r : Receipt) (doc : Nat)
    (inside : Bool) (member : r ∈ i.receipts)
    (lookupDoc : lookup f i.revisions r.hash = some doc) (door : r.isDoor = false)
    (derived : f.decide doc r = some inside) (known : r.decision ≠ .unknown)
    (h : ok f i = true) :
    ((r.decision = .inside ∨ r.decision = .shadowIn) → inside = true) ∧
    ((r.decision = .outside ∨ r.decision = .approved ∨ r.decision = .shadowOut) → inside = false) := by
  have ha : (accounting f i).ok = true := (and_parts (and_parts h).1).2
  have hp := fold_ordinary_passed f i i.receipts {} r doc member lookupDoc door ha
  rw [derived] at hp
  cases hd : r.decision <;> cases inside <;> simp_all [ordinaryOK]

/-- S4 in the usual arithmetic notation. -/
theorem ok_final_amount_le (f : Functions) (i : Input) (doc : Nat) (c : Clause) (cap : Nat)
    (last : finalDocument i = some doc) (member : c ∈ f.clauses doc)
    (limit : c.totalCap = some cap) (h : ok f i = true) :
    ((accounting f i).totals c.key).amount ≤ cap := by
  have hc := (ok_final_caps f i doc c last member h).1
  simpa [under, limit] using hc

theorem ok_final_count_le (f : Functions) (i : Input) (doc : Nat) (c : Clause) (cap : Nat)
    (last : finalDocument i = some doc) (member : c ∈ f.clauses doc)
    (limit : c.countCap = some cap) (h : ok f i = true) :
    ((accounting f i).totals c.key).count ≤ cap := by
  have hc := (ok_final_caps f i doc c last member h).2
  simpa [under, limit] using hc
end Mandate.Seal
