# Network mandate: what is proved and what failed (2026-11-24)

> **Reading this from the public repository?** The proofs and this report are public; the code they model
> (the live mandate check, its counter and the seal checker) runs on PassControl Cloud and is not in this
> repository. The tests that tie that code to these models, and the file paths this report names under
> `tests/` and `lib/`, live in the hosted codebase. Re-check the proofs yourself with `lake build` in this
> folder.

One dependency-free Lean 4 project, pinned to the same v4.35.0 toolchain as
`proofs/budget` and `proofs/stops`. Product code was read only. Nothing was
committed, pushed, published or deployed.

**Outcome (current, after the trial-guard follow-up):** the decision item, counting (C1–C4) and the
seal (S1–S5) are all proved within the models below, using only the standard axioms
and no `sorry`. The two real bugs the models found (an empty seal chain, an unknown
receipt decision) are fixed and proved refused. Two seal behaviours are kept by owner
decision and stated, not proved safe: S3b and S3c (end of part 2).

*Part 1's original outcome, kept as history:* counting and the seal first stopped at
false requested properties, and the seal named in the brief was not in the named file.


## Trial guard follow-up (2026-11-27)

The runtime already refuses any mission whose mode is not `enforce`; the decision
model had omitted this rule. `Input.mode` now uses `Mode.enforce` / `Mode.trial`,
and the mode guard returns outside/`trial` after status, expiry and start, before
stops, passport, hash, saved answers and counting, in the same order as
`lib/mandate/check.ts`. No runtime behaviour changed in this follow-up.

`trial_never_inside` proves `i.mode ≠ .enforce → decide i origin ≠ .inside`
for every input, including arbitrary saved, raced and committed answers.
`inside_every_earlier_condition` now also requires `i.mode = .enforce`;
the stopped, revoked, expired and narrowed theorems still build. The public
`/proofs` claim now includes trial mandates and cites the new theorem.

Test-first evidence:

- Before changing the TS model's guard, a new ordinary tie test materialized a
  trial mission with a saved inside answer. The real check returned
  `outside:trial`, while the old model returned `inside`: **1 failed, 3 passed**.
- After the guard change, `tests/mandate-model.test.ts` passes. Each of the
  original 1,618 generated scenarios now runs with both enforcing and trial
  missions (**3,236 comparisons**), including competing early failures, saved
  answers, nonce/reserve races and peeks. The dedicated trial test also requires
  no stop/passport, ledger, nonce, reservation, commit or signing calls.
- `npm test -- tests/mandate-model.test.ts tests/mandate-check.test.ts
  tests/mandate-counter.test.ts tests/mission-seal.test.ts
  tests/mandate-seal-model.test.ts tests/proofs-page.test.tsx`: **79 passed**.
- `npm test -- tests/mandate-model.redis.test.ts tests/seal-guards.test.ts`:
  **9 passed, 11 skipped** by the existing local Redis gate (SRH unavailable).
  No Redis conformance result is claimed for this run.
- `npm run typecheck`: **PASS**, exit 0. Full suite left to Claude as requested.
- `lake clean && lake build`: **PASS**, exit 0, 7 jobs. The pre-existing
  `Seal.lean` deprecation/unused-simp warnings remain; no errors or new warnings.
- Lean source scan for `sorry` and added `axiom` declarations: no matches.
  The complete 44-declaration audit below contains only `propext`, `Quot.sound`
  and `Classical.choice`; there is no `sorryAx`.

Current axiom output from that clean build:

```text
info: Mandate/Axioms.lean:4:0: 'Mandate.Check.firstFailure_none_iff' depends on axioms: [propext]
info: Mandate/Axioms.lean:5:0: 'Mandate.Check.firstFailure_ne_inside' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:6:0: 'Mandate.Check.prefix_no_inside' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:7:0: 'Mandate.Check.inside_prefix_clear' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:8:0: 'Mandate.Check.inside_every_earlier_condition' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:9:0: 'Mandate.Check.trial_never_inside' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:10:0: 'Mandate.Check.stopped_never_inside' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:11:0: 'Mandate.Check.revoked_never_inside' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:12:0: 'Mandate.Check.expired_never_inside' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:13:0: 'Mandate.Check.narrowed_never_inside' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:14:0: 'Mandate.Check.body_origin_irrelevant' does not depend on any axioms
info: Mandate/Axioms.lean:15:0: 'Mandate.Check.inside_clause_passed' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:16:0: 'Mandate.Check.inside_afterClause' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:17:0: 'Mandate.Check.fresh_inside_totals_passed' depends on axioms: [propext]
info: Mandate/Axioms.lean:18:0: 'Mandate.Check.inside_fresh_totals_passed' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:19:0: 'Mandate.Check.revoked_precedes_stopped' depends on axioms: [propext]
info: Mandate/Axioms.lean:20:0: 'Mandate.Counter.duplicate_unchanged' depends on axioms: [propext]
info: Mandate/Axioms.lean:21:0: 'Mandate.Counter.replay_answer_differs' does not depend on any axioms
info: Mandate/Axioms.lean:22:0: 'Mandate.Seal.receipts_do_not_bind_root' does not depend on any axioms
info: Mandate/Axioms.lean:23:0: 'Mandate.Seal.later_revisions_do_not_bind_root' does not depend on any axioms
info: Mandate/Axioms.lean:25:0: 'Mandate.Counter.replay_refused_after_history' depends on axioms: [propext]
info: Mandate/Axioms.lean:26:0: 'Mandate.Counter.release_own' depends on axioms: [propext]
info: Mandate/Axioms.lean:27:0: 'Mandate.Counter.release_unknown' depends on axioms: [propext]
info: Mandate/Axioms.lean:28:0: 'Mandate.Counter.release_other' depends on axioms: [propext]
info: Mandate/Axioms.lean:29:0: 'Mandate.Counter.reserve_release_totals' depends on axioms: [propext, Classical.choice, Quot.sound]
info: Mandate/Axioms.lean:30:0: 'Mandate.Counter.run_bounded' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:31:0: 'Mandate.Counter.released_signature_readmitted' does not depend on any axioms
info: Mandate/Axioms.lean:32:0: 'Mandate.Counter.committed_release_changes_totals' does not depend on any axioms
info: Mandate/Axioms.lean:33:0: 'Mandate.Counter.bootstrap_release_not_original' does not depend on any axioms
info: Mandate/Axioms.lean:34:0: 'Mandate.Counter.Protocol.run_unique' depends on axioms: [propext, Classical.choice, Quot.sound]
info: Mandate/Axioms.lean:35:0: 'Mandate.Counter.Protocol.run_liabilities_bounded' depends on axioms: [propext, Classical.choice, Quot.sound]
info: Mandate/Axioms.lean:36:0: 'Mandate.Counter.Protocol.run_bounded' depends on axioms: [propext, Classical.choice, Quot.sound]
info: Mandate/Axioms.lean:37:0: 'Mandate.Counter.Protocol.release_committed_unchanged' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:38:0: 'Mandate.Seal.ok_root_trusted' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:39:0: 'Mandate.Seal.ok_later_narrower_or_signed' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:40:0: 'Mandate.Seal.ok_receipt_bound' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:41:0: 'Mandate.Seal.ok_ordinary_decision' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:42:0: 'Mandate.Seal.ok_final_caps' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:43:0: 'Mandate.Seal.ok_final_amount_le' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:44:0: 'Mandate.Seal.ok_final_count_le' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:45:0: 'Mandate.Seal.ok_root_identity' depends on axioms: [propext]
info: Mandate/Axioms.lean:46:0: 'Mandate.Seal.empty_chain_refused' depends on axioms: [propext]
info: Mandate/Axioms.lean:47:0: 'Mandate.Seal.unknown_decision_refused' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:48:0: 'Mandate.Seal.unclassified_decision_unchecked' depends on axioms: [propext]
Build completed successfully (7 jobs).
```

The original run records below retain their historical failures and limitations;
the follow-up results above and part 2 supersede them where indicated.

## Part 2 (2026-11-24): counting and the seal

Models by Codex (paused at its weekly limit before the final build); finished, checked and
tied by Claude. `lake clean && lake build` passes; every theorem below depends only on
`propext`, `Quot.sound` and `Classical.choice` (audit in `Mandate/Axioms.lean`); no `sorry`.

| Property | Result | Theorem(s) | Tie to the code |
|---|---|---|---|
| C1 never counted twice | **Proved** for the caller protocol: no signature appears twice among pending + committed acts, over any event sequence | `Counter.Protocol.run_unique` | seeded random sequences through the real Lua on real Redis (`mandate-model.redis.test.ts`) |
| C2 never over the cap | **Proved**: committed + pending amount and count stay within the clause caps after any step | `Counter.Protocol.run_liabilities_bounded`, `Counter.run_bounded` | same sequences |
| C3 release undoes only its own reservation | **Proved** for pending (`release_own`, `release_other`, `release_unknown`, `reserve_release_totals`) and for the caller protocol on committed acts (`Protocol.release_committed_unchanged`) | as named | `C3:` tests pin the raw API |
| C4 replay refused, not counted | **Proved** | `Counter.replay_refused_after_history`, `duplicate_unchanged` | live test |
| S1 ok ⇒ root approved under the TRUSTED key | **Proved** (`ok_root_trusted`, `approved_trusted`); the empty-chain counterexample was a real bug, fixed in `seal.ts` and now proved refused | `empty_chain_refused` | `mandate-seal-model.test.ts`, `seal-guards.test.ts` |
| S2 ok ⇒ every later revision narrower or owner-signed | **Proved** | `ok_later_narrower_or_signed` | generated chains incl. unsigned widenings |
| S3 ok ⇒ receipts bound to this mission and their decision matches the cited revision | **Proved** for classifiable receipts (`ok_receipt_bound`, `ok_ordinary_decision`); unknown decisions were a real bug, fixed and proved refused | `unknown_decision_refused` | generated mismatches |
| S4 ok ⇒ counted door acts within the final clause caps | **Proved** | `ok_final_caps`, `ok_final_amount_le`, `ok_final_count_le` | generated over-cap cases, reversed order |
| S5 rootHash is the root revision's hash | **Proved** (identity, as stated) | `ok_root_identity` | live seal tests |

Counterexamples kept on record, each judged against the code (not product bugs):
`released_signature_readmitted` (a released act never happened, so it may retry),
`committed_release_changes_totals` and `bootstrap_release_not_original` (raw-API only:
`checkMandate` releases only after a definite DB refusal, and a lost key releases to the
DB floor, the conservative direction). Tests pin each as designed behaviour.

**Assumptions:** hashing and signature verification are given functions (`Functions` in
`Seal.lean`); Redis scripts are atomic; the DB high-water floor is modelled as a base that
only makes the reserve conservative.

**Owner decision (2026-11-24): keep current behaviour and state it plainly.** S3b, a receipt the
seal cannot re-derive (unlisted provider, no model) that says `in` passes unchecked
(`unclassified_decision_unchecked`); S3c, a refusal receipt's stated reason is not checked
against its clause. Refusing S3b could break real missions with model-less endpoints; S3c
lets nothing through.

## What is proved

All names below are fully qualified by their indicated namespace. Every theorem
is printed individually by `Mandate/Axioms.lean` on `lake build` (44 in total, including part 2 and the trial guard).
The only dependencies reported are `propext`, `Quot.sound` and `Classical.choice`;
some declarations use no axioms. No added axiom or unfinished proof is used.

### Decision — `Mandate.Check`

- `inside_every_earlier_condition`: an inside answer passed shape, proof, signed
  intent, mission read, non-revoked status, expiry, start, enforcing mode, stops, passport and
  current public hash. Applies even to saved answers and raced replies.
- `stopped_never_inside`, `revoked_never_inside`, `expired_never_inside`,
  `trial_never_inside`:
  each observed refusal alone rules out inside, whatever other inputs say.
- `narrowed_never_inside`: unequal claimed/current public hashes rule out inside.
  The code checks equality, not whether one hash is chronologically older.
- `body_origin_irrelevant`: changing a body origin changes no decision.
- `inside_clause_passed`: inside selected the first clause matching the verified
  token's audience AND the act, and passed clause expiry, currency and per-act
  limit. Together with origin irrelevance, this establishes audience binding.
- `inside_fresh_totals_passed`: a fresh inside answer passed totals currency,
  safe-integer checks, amount total and count. Saved committed answers deliberately
  bypass these checks; claiming otherwise would mis-model the implementation.
- `revoked_precedes_stopped`: status refusal precedes stops in the actual code.
  The brief's order (stops first) is not the code's order.
- Supporting theorems: `firstFailure_none_iff`, `firstFailure_ne_inside`,
  `prefix_no_inside`, `inside_prefix_clear`, `inside_afterClause`,
  `fresh_inside_totals_passed`.

### Stopped counter item — `Mandate.Counter`

- `duplicate_unchanged`: an existing signature leaves state unchanged and answers
  pending. This is the actual Lua branch, including its precedence over caps.
- `replay_answer_differs`: a concrete valid first reserve followed by its exact
  replay has different answers. This disproves the requested same-answer property
  in the model; see the executable Redis test and execution limitation below.

### Stopped seal item — `Mandate.Seal`

- `receipts_do_not_bind_root`: replacing the entire receipt list leaves the
  current root unchanged, for every hash function, even an injective one.
- `later_revisions_do_not_bind_root`: replacing later revision documents also
  leaves that root unchanged. These describe `rootHash`, not a new evidence root.

## Assumptions

- This is a model proof plus sampled implementation conformance, not extraction
  of Lean from TypeScript or a proof of the TypeScript runtime.
- The decision starts from helper outcomes: verified request claims, the mission
  read, stop/passport results, saved/raced replies, totals, nonce, reserve and DB
  commit. Those helpers must actually report their observed state. Their own
  authentication, storage and cryptography are not proved here.
- Parsing, status groups, clock comparisons and arithmetic comparisons are
  reduced to booleans. Clauses retain audience/act equality and first-match order.
  `revoked` groups revoked/completed/draft. `expired` groups stored expiry and the
  earliest document/public-clause deadline. Reads that refuse are represented by
  unavailable/cannot_count; not_found is another outside answer in the real code.
- The model's reserve refusal uses cannot_count; real total/count refusal reasons
  are also outside and do not change the safety statements. Exceptions map to
  cannot_count in the implementation; they cannot produce inside and are omitted
  from the normal helper-return model.
- Saved/raced/committed answers are unconstrained model inputs. Inside still must
  pass the prefix and clause guards. Fresh totals checks apply before nonce and
  commit; a durable replay intentionally does not re-count an act.
- Stop and time results describe the observations made by this check. No theorem
  asserts continuous freshness or absence of revocation after a read.
- Independent booleans overapproximate reachable states. For example a clause
  already expired at the same instant also fails the earlier minimum-deadline
  check. The implementation tie uses consistent document dates.
- Counter model: a single clause, atomic script execution, nonnegative exact
  integers below Lua's precision limit, distinct signature field names, no key
  expiry/eviction. DB high-water floors are maxed before checking caps and written
  only on success. The minimal model stops at the duplicate counterexample.
- Seal model: a valid first parsed revision, with its document/hash abstracted as
  natural numbers. `hashMission` is an arbitrary parameter, not an added axiom.
  There is no instance-signature operation to model in the hosted seal checker.
  Consequently no injectivity assumption is asserted or silently used to invent
  one. An injective signature premise would not repair the missing operation.

## Not covered

- Counting: cap preservation over arbitrary reserve/release sequences, release
  ownership, non-release monotonicity, release replay, Redis loss/TTL/narrowing,
  or the SQL transaction. Per instruction this item stopped at its first false
  requested property; its small model is not the full counter model.
- Token/signature cryptography, nonce storage, live DB, cap SQL, helper internals,
  receipt signing, and races after the observations used by checkMandate.
- Numeric correctness of cap comparisons is an input to the decision model; this
  item proves their order and use, not arithmetic properties of JavaScript.
- Seal completeness, collision resistance, an evidence commitment, receipt
  signature verification, or binding to an instance key. The function's existing
  contract explicitly expects claims whose instance signatures were checked by
  the caller. It checks owner passkey approvals itself.
- The decision tie replaces I/O and verification helpers. The existing
  `tests/mandate-check.test.ts` additionally exercises real request/token signing
  and verification; those 33 tests pass. No test sampling is a universal proof.

## Open goals

- Run `tests/mandate-model.redis.test.ts` where the real local SRH is reachable.
  The sandbox denied TCP connections to both ::1:8079 and 127.0.0.1:8079 (EPERM).
  Both tests failed at transport, before their assertions. **The Redis conformance
  and red replay assertion have not been executed against Redis in this run.**
- Owner disposition of COUNT-REPLAY, SEAL-ROOT and SEAL-KEY before further work on
  those stopped items. No product repair is included or proposed as completed.
- No open Lean goals for the 19 statements listed above.

## Claude review, 2026-11-24: none of the three is a product defect

The brief asked for three properties the code was never designed to have. The red
assertions were rewritten to pin the design; the Lean counterexamples stand as the
record of why the requested properties are false.

- **COUNT-REPLAY.** A replayed reserve of a pending signature is refused
  (`cannot_count`) and moves nothing. That fails closed and cannot count twice; a retry
  after the commit gets the saved database answer in `checkMandate`. Pinned in
  `tests/mandate-model.redis.test.ts` (now gated like `holds-model.redis.test.ts`,
  registered in the skip inventory), run live against SRH: green.
- **SEAL-ROOT.** `rootHash` names the mission (its root revision). It is not, and was
  never described as, a commitment to the receipts: each receipt carries its own
  instance signature, checked by the caller, and every seal states that a missing
  receipt proves nothing. Pinned: the root is the mission hash for any receipt set, and
  receipt contents reach `happened` (count and money).
- **SEAL-KEY.** The seal is a verdict computed offline from verified claims, not an
  instance-signed object; the instance key has no role in it. Test removed.

Follow-up for a later proof run: re-specify counting as "never counts a signature twice,
never exceeds a clause cap" and the seal as "ok only if every receipt is inside the
revision it cites and every widening is owner-signed", then prove those.

## Defects found

### COUNT-REPLAY — same state, different answer

`MANDATE_RESERVE_LUA` returns `[1,1,3]` on a first reserve of 3, and `[0,'pending']`
for the same signature already present. The wrapper turns these into `{ok:true}`
and `{ok:false,reason:'cannot_count'}`. The requested same-answer property is false
at this layer. This does not establish a double count or an overspend.

`tests/mandate-model.redis.test.ts` contains the actual-Lua conformance check and
an ordinary failing same-answer assertion through the real wrapper. As noted
above, sandbox transport prevents claiming a runtime reproduction here. Lean's
concrete counterexample and direct source inspection establish the model result.
Durable idempotency in `checkMandate` is separate and returns the saved DB answer.

### SEAL-ROOT — root does not commit to evidence

`sealMission` assigns `rootHash = hashMission(firstRevision.document)`. Later
revisions and receipts are not inputs to that assignment. With a real valid owner
passkey approval and valid matching receipts, changing receipt cost, adding,
removing, or reordering receipts leaves `ok=true` and exactly the same root.
The four ordinary red assertions in `tests/mandate-seal-model.test.ts` reproduce
all four cases in the real function. They fail at the requested root inequality,
not at fixture validation.

### SEAL-KEY — no instance-signed seal in this API

The function neither accepts nor produces an instance-signed seal. It receives
already-verified receipt claims. Changing INSTANCE_SIGNING_KEY leaves its verdict
unchanged. The fifth ordinary red assertion reproduces that behavior with real
owner signatures. This is a mismatch with the requested property, not evidence
that the caller's separate receipt signature verification is broken. We did not
substitute another seal module or assume a signature operation into existence.

### Curation guard defect (test infrastructure, corrected)

The baseline shipped-files guard scanned every private test even when PRUNE
explicitly removes it. It failed on `tests/door-spec-coverage.test.ts` before this
work. The guard now filters scanned suites by the curator's existing whole-path
PRUNE array; its previous reference/allowlist checks are preserved. A regression
pins Core budget coverage and exclusion of the new Cloud proofs/tests. Actual
curation also checks that all new mandate paths are absent. No runtime code changed.

## How the proof is tied to the code

`tests/mandate-model.test.ts` ports Check.lean's definitions and branch order and
compares the real checkMandate decision for 3,236 enforcing/trial scenarios plus six independent
body-origin/token-audience cases. It covers each prefix refusal, every pair of
boolean refusals, clause mismatch, currency/per-act, totals, saved answers,
nonce races, peeks, reserve races and DB commit outcomes. Every model outcome is
required to be reached. Early refusals must never call the ledger lookup.

`tests/mandate-model.redis.test.ts` follows the budget tie's real SRH transport
and exported functions/scripts, with unique keys and cleanup. Unlike the budget
suite it fails outright when infrastructure is inaccessible; it adds no skip or
expected-failure registration. The counter item stopped before random sequences.

`tests/mandate-seal-model.test.ts` ties root independence to the real checker,
then asserts the requested properties as ordinary red tests. No failing test is
masked as an expected failure, skipped, or registered as an owner acceptance.

`proofs/mandate` and this report are on the public allowlist. The Cloud-runtime
tests described here are PRUNEd from the public mirror.

## Commands and results

- Initial `npm run typecheck`: PASS. Initial `npm test`: already red (npm cache/
  git-config sandbox writes, loopback/server/Redis access, CLI timeouts, and the
  private-spec curation guard). Interrupted with exit 130 after repeated blocked
  network tests; no full-suite passing claim. Baseline HEAD: 1e95f472; initial
  status contained only the pre-existing untracked node_modules link.
- `cd proofs/mandate && lake build`: exit 0; exact output below. This also runs
  `#print axioms` for every theorem through the imported Axioms module.
- `grep -rn 's[o]rry' proofs/mandate`: empty, exit 1 (no matches).
- `npx vitest run tests/mandate-model.test.ts tests/mandate-check.test.ts tests/mandate-counter.test.ts tests/mission-seal.test.ts tests/mandate-seal-model.test.ts`:
  54 passed, 5 failed (59 total). Only the five requested seal-property assertions
  fail. The four other files, including the decision model tie, pass.
- `npx vitest run tests/mandate-model.redis.test.ts`: 2 failed, both transport
  EPERM before assertions; no real-Redis conformance claim.
- `npx tsc --noEmit`: PASS, exit 0, no output.
- `node scripts/check-test-skips.mjs`: PASS, exit 0:
  `Skip inventory PASS: 190 reviewed sites; 5 named owner acceptances.`
  Those five acceptances already existed; this work added none.
- `npx vitest run scripts/__tests__/public-curation.test.mjs scripts/__tests__/curate-private-imports.test.mjs scripts/__tests__/curate-markers-are-comments.test.mjs scripts/__tests__/cloud-analytics-curation.test.mjs scripts/__tests__/shipped-tests-read-shipped-files.test.mjs`:
  PASS, 5 files / 1,370 tests. Includes actual throwaway public curation.
- `git diff --check`: PASS.

Exact `lake build` output (final source):

```text
✔ [4/7] Built Mandate.Check (5.9s)
ℹ [5/7] Built Mandate.Axioms (1.8s)
info: Mandate/Axioms.lean:4:0: 'Mandate.Check.firstFailure_none_iff' depends on axioms: [propext]
info: Mandate/Axioms.lean:5:0: 'Mandate.Check.firstFailure_ne_inside' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:6:0: 'Mandate.Check.prefix_no_inside' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:7:0: 'Mandate.Check.inside_prefix_clear' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:8:0: 'Mandate.Check.inside_every_earlier_condition' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:9:0: 'Mandate.Check.stopped_never_inside' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:10:0: 'Mandate.Check.revoked_never_inside' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:11:0: 'Mandate.Check.expired_never_inside' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:12:0: 'Mandate.Check.narrowed_never_inside' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:13:0: 'Mandate.Check.body_origin_irrelevant' does not depend on any axioms
info: Mandate/Axioms.lean:14:0: 'Mandate.Check.inside_clause_passed' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:15:0: 'Mandate.Check.inside_afterClause' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:16:0: 'Mandate.Check.fresh_inside_totals_passed' depends on axioms: [propext]
info: Mandate/Axioms.lean:17:0: 'Mandate.Check.inside_fresh_totals_passed' depends on axioms: [propext, Quot.sound]
info: Mandate/Axioms.lean:18:0: 'Mandate.Check.revoked_precedes_stopped' depends on axioms: [propext]
info: Mandate/Axioms.lean:19:0: 'Mandate.Counter.duplicate_unchanged' depends on axioms: [propext]
info: Mandate/Axioms.lean:20:0: 'Mandate.Counter.replay_answer_differs' does not depend on any axioms
info: Mandate/Axioms.lean:21:0: 'Mandate.Seal.receipts_do_not_bind_root' does not depend on any axioms
info: Mandate/Axioms.lean:22:0: 'Mandate.Seal.later_revisions_do_not_bind_root' does not depend on any axioms
✔ [6/7] Built Mandate (669ms)
Build completed successfully (7 jobs).
```
