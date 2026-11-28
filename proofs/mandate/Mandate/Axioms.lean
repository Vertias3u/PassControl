import Mandate.Check
import Mandate.Counter
import Mandate.Seal
#print axioms Mandate.Check.firstFailure_none_iff
#print axioms Mandate.Check.firstFailure_ne_inside
#print axioms Mandate.Check.prefix_no_inside
#print axioms Mandate.Check.inside_prefix_clear
#print axioms Mandate.Check.inside_every_earlier_condition
#print axioms Mandate.Check.trial_never_inside
#print axioms Mandate.Check.stopped_never_inside
#print axioms Mandate.Check.revoked_never_inside
#print axioms Mandate.Check.expired_never_inside
#print axioms Mandate.Check.narrowed_never_inside
#print axioms Mandate.Check.body_origin_irrelevant
#print axioms Mandate.Check.inside_clause_passed
#print axioms Mandate.Check.inside_afterClause
#print axioms Mandate.Check.fresh_inside_totals_passed
#print axioms Mandate.Check.inside_fresh_totals_passed
#print axioms Mandate.Check.revoked_precedes_stopped
#print axioms Mandate.Counter.duplicate_unchanged
#print axioms Mandate.Counter.replay_answer_differs
#print axioms Mandate.Seal.receipts_do_not_bind_root
#print axioms Mandate.Seal.later_revisions_do_not_bind_root
-- Part 2 (2026-11-24): counting C1–C4 and seal S1–S5, plus the counterexamples kept on record.
#print axioms Mandate.Counter.replay_refused_after_history
#print axioms Mandate.Counter.release_own
#print axioms Mandate.Counter.release_unknown
#print axioms Mandate.Counter.release_other
#print axioms Mandate.Counter.reserve_release_totals
#print axioms Mandate.Counter.run_bounded
#print axioms Mandate.Counter.released_signature_readmitted
#print axioms Mandate.Counter.committed_release_changes_totals
#print axioms Mandate.Counter.bootstrap_release_not_original
#print axioms Mandate.Counter.Protocol.run_unique
#print axioms Mandate.Counter.Protocol.run_liabilities_bounded
#print axioms Mandate.Counter.Protocol.run_bounded
#print axioms Mandate.Counter.Protocol.release_committed_unchanged
#print axioms Mandate.Seal.ok_root_trusted
#print axioms Mandate.Seal.ok_later_narrower_or_signed
#print axioms Mandate.Seal.ok_receipt_bound
#print axioms Mandate.Seal.ok_ordinary_decision
#print axioms Mandate.Seal.ok_final_caps
#print axioms Mandate.Seal.ok_final_amount_le
#print axioms Mandate.Seal.ok_final_count_le
#print axioms Mandate.Seal.ok_root_identity
#print axioms Mandate.Seal.empty_chain_refused
#print axioms Mandate.Seal.unknown_decision_refused
#print axioms Mandate.Seal.unclassified_decision_unchecked
