-- 0010_inventory_reversal_unique.sql — R1a S3a, pertahanan lapis kedua reversal
--
-- Engine posting (packages/domain/src/inventory/posting.ts) sudah menolak
-- reversal ganda dengan advisory lock per posting asal (review PR #97, B1/B1-bis).
-- Migration ini menambah jaminan di database: satu posting asal hanya boleh
-- punya SATU reversal, apa pun jalur penulisnya.
--
-- Index unik parsial pada (tenant_id, company_id, reversal_of_posting_id)
-- WHERE reversal_of_posting_id IS NOT NULL. Pelanggaran → 23505 dengan
-- constraint `inventory_postings_reversal_uq`, dipetakan domain ke
-- REVERSAL_NOT_ALLOWED (kontrak 05 §4).
--
-- Ini PENGETATAN, bukan pelonggaran (ADR-0043). Tidak menyentuh RLS, grant,
-- atau data. Forward-only, idempotent (IF NOT EXISTS).
--
-- Bila data lama sudah memuat reversal ganda, migration berhenti dengan pesan
-- jelas (tidak membuat index setengah jadi). Data itu harus ditelaah manusia;
-- agen tidak menghapus baris ledger.

\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
  dup int;
BEGIN
  SELECT count(*) INTO dup FROM (
    SELECT 1
      FROM inventory_postings
     WHERE reversal_of_posting_id IS NOT NULL
     GROUP BY tenant_id, company_id, reversal_of_posting_id
    HAVING count(*) > 1
  ) d;
  IF dup > 0 THEN
    RAISE EXCEPTION '0010: % posting asal punya lebih dari satu reversal; telaah manual sebelum migration', dup;
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS inventory_postings_reversal_uq
  ON inventory_postings (tenant_id, company_id, reversal_of_posting_id)
  WHERE reversal_of_posting_id IS NOT NULL;

COMMIT;
