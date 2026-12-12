-- ============================================================================
-- PassControl — an index under the checkpoint receipt foreign key.
--
-- 0126 gave checkpoint_receipt_ids a two-column foreign key (seq, leaf_index) to
-- checkpoint_leaves with no index leading with it, so deleting or checking a parent
-- leaf reads the whole child table. The 0086 rule (tests/foreign-key-indexes.db.test.ts)
-- is that every public foreign key has one. Performance only: no data or access change.

create index if not exists checkpoint_receipt_ids_seq_leaf_index_idx
  on public.checkpoint_receipt_ids (seq, leaf_index);
