-- 0014_manual_journals.sql — R1a slice S6b: jurnal MANUAL, reversal manual, tanggal akuntansi
--
-- Kontrak: docs/contracts/r1a/06-erd-akuntansi.md §7.1, §8; 07-kontrak-trpc-akuntansi.md §2.2, §4.
-- FR-112, FR-114, FR-119. DEC-R1A-13, DEF-R1A-47, DEF-R1A-49.
--
-- Isi:
--   1. Kolom baru journal_entries: submitted_at, decided_by, decided_at, decision_reason,
--      accounting_date (expand, NULL).
--   2. Backfill accounting_date jurnal POSTED yang ada (sebelum CHECK diperketat).
--   3. CHECK: status + CANCELLED, posted_ck + accounting_date, system_ck tanpa kolom keputusan,
--      manual_decision_ck baru.
--   4. journal_entries_guard: transisi MANUAL dan kolom beku dari PENDING_APPROVAL.
--   5. journal_entries_posting: isi accounting_date saat POSTED.
--   6. Unik reversal parsial (reversal REJECTED/CANCELLED tidak menghalangi pengajuan ulang).
--
-- Tidak mengubah RLS, FK komposit, atau grant. Forward-only, idempotent.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0014: migrator % wajib superuser atau BYPASSRLS (backfill journal_entries di bawah FORCE RLS)',
      current_user;
  END IF;
END;
$$;

-- Pra-syarat: belum ada jurnal MANUAL selain DRAFT (S6a tidak pernah menulis MANUAL), karena
-- CHECK keputusan di bawah tidak dapat dipenuhi baris lama tanpa submitted_at/decided_*.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM journal_entries WHERE entry_type = 'MANUAL' AND status <> 'DRAFT'
  ) AND NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'journal_entries_manual_decision_ck'
  ) THEN
    RAISE EXCEPTION '0014: ada jurnal MANUAL non-DRAFT sebelum 0014; periksa manual sebelum migrasi';
  END IF;
END;
$$;

-- 1. Kolom baru.
ALTER TABLE journal_entries
  ADD COLUMN IF NOT EXISTS submitted_at timestamptz,
  ADD COLUMN IF NOT EXISTS decided_by uuid,
  ADD COLUMN IF NOT EXISTS decided_at timestamptz,
  ADD COLUMN IF NOT EXISTS decision_reason text,
  ADD COLUMN IF NOT EXISTS accounting_date date;

-- 2. Backfill tanggal akuntansi. Semua posting yang ada bermode CURRENT (06 §8). Guard
--    append-only dimatikan sementara hanya untuk UPDATE ini (dalam transaksi migration).
ALTER TABLE journal_entries DISABLE TRIGGER journal_entries_guard;
ALTER TABLE journal_entries DISABLE TRIGGER journal_entries_posting;
ALTER TABLE journal_entries DISABLE TRIGGER journal_entry_balanced;
UPDATE journal_entries e
   SET accounting_date = (e.posted_at AT TIME ZONE c.timezone)::date
  FROM companies c
 WHERE c.tenant_id = e.tenant_id AND c.id = e.company_id
   AND e.status = 'POSTED' AND e.accounting_date IS NULL;
ALTER TABLE journal_entries ENABLE TRIGGER journal_entry_balanced;
ALTER TABLE journal_entries ENABLE TRIGGER journal_entries_posting;
ALTER TABLE journal_entries ENABLE TRIGGER journal_entries_guard;

-- 3. CHECK.
ALTER TABLE journal_entries DROP CONSTRAINT IF EXISTS journal_entries_status_ck;
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_status_ck
  CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'POSTED', 'REJECTED', 'CANCELLED'));

ALTER TABLE journal_entries DROP CONSTRAINT IF EXISTS journal_entries_posted_ck;
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_posted_ck CHECK (
  (status = 'POSTED') = (
    journal_number IS NOT NULL AND effective_period_id IS NOT NULL AND posted_at IS NOT NULL
    AND accounting_date IS NOT NULL
  )
);

ALTER TABLE journal_entries DROP CONSTRAINT IF EXISTS journal_entries_system_ck;
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_system_ck CHECK (
  entry_type <> 'SYSTEM' OR (
    status = 'POSTED' AND source_type IS NOT NULL AND source_id IS NOT NULL
    AND coalesce(source_version, 0) >= 1
    AND posting_purpose IS NOT NULL AND policy_version_id IS NOT NULL
    AND coalesce(request_hash, '') ~ '^[0-9a-f]{64}$'
    AND idempotency_key IS NULL AND submitted_by IS NULL AND approved_by IS NULL AND approval_flag IS NULL
    AND submitted_at IS NULL AND decided_by IS NULL AND decided_at IS NULL AND decision_reason IS NULL
  )
);

ALTER TABLE journal_entries DROP CONSTRAINT IF EXISTS journal_entries_decision_reason_ck;
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_decision_reason_ck
  CHECK (decision_reason IS NULL OR char_length(btrim(decision_reason)) BETWEEN 1 AND 500);

ALTER TABLE journal_entries DROP CONSTRAINT IF EXISTS journal_entries_manual_decision_ck;
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_manual_decision_ck CHECK (
  entry_type <> 'MANUAL' OR (
    (status NOT IN ('PENDING_APPROVAL', 'POSTED', 'REJECTED') OR submitted_at IS NOT NULL)
    AND (status NOT IN ('POSTED', 'REJECTED', 'CANCELLED') OR (decided_by IS NOT NULL AND decided_at IS NOT NULL))
    AND (status NOT IN ('REJECTED', 'CANCELLED') OR decision_reason IS NOT NULL)
    AND (status <> 'CANCELLED' OR decided_by = created_by)
    AND (status <> 'POSTED' OR decided_by = approved_by)
    AND (status <> 'DRAFT' OR (
      submitted_by IS NULL AND submitted_at IS NULL AND approved_by IS NULL AND approval_flag IS NULL
      AND decided_by IS NULL AND decided_at IS NULL AND decision_reason IS NULL
    ))
  )
);

-- MANUAL selalu lahir sebagai DRAFT; status berikutnya hanya lewat UPDATE (guard di bawah).
CREATE OR REPLACE FUNCTION journal_entries_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.entry_type = 'MANUAL' AND NEW.status <> 'DRAFT' THEN
    RAISE EXCEPTION 'jurnal MANUAL wajib dibuat sebagai DRAFT (bukan %)', NEW.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_manual_transition';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS journal_entries_insert_guard ON journal_entries;
CREATE TRIGGER journal_entries_insert_guard BEFORE INSERT ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION journal_entries_insert_guard();

-- 4. Guard: POSTED/REJECTED/CANCELLED/SYSTEM beku; transisi MANUAL (06 §7.1).
--    PENDING_APPROVAL → PENDING_APPROVAL tidak sah: service tidak pernah meng-UPDATE jurnal
--    PENDING tanpa transisi (keputusan selalu mengubah status).
CREATE OR REPLACE FUNCTION journal_entries_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.status IN ('POSTED', 'REJECTED', 'CANCELLED') OR OLD.entry_type = 'SYSTEM'
     OR NEW.entry_type IS DISTINCT FROM OLD.entry_type OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION 'journal_entries %: % ditolak (append-only)', OLD.id, TG_OP
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_append_only';
  END IF;
  IF OLD.status = 'PENDING_APPROVAL' AND (
       NEW.description IS DISTINCT FROM OLD.description
    OR NEW.document_date IS DISTINCT FROM OLD.document_date
    OR NEW.reversal_of_entry_id IS DISTINCT FROM OLD.reversal_of_entry_id
    OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by
    OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at
    OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
    OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
    OR NEW.correlation_id IS DISTINCT FROM OLD.correlation_id
  ) THEN
    RAISE EXCEPTION 'journal_entries %: header PENDING_APPROVAL beku', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_append_only';
  END IF;
  IF NOT (
    (OLD.status = 'DRAFT' AND NEW.status IN ('DRAFT', 'PENDING_APPROVAL', 'CANCELLED'))
    OR (OLD.status = 'PENDING_APPROVAL' AND NEW.status IN ('POSTED', 'REJECTED'))
  ) THEN
    RAISE EXCEPTION 'journal_entries %: transisi % → % ditolak', OLD.id, OLD.status, NEW.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_manual_transition';
  END IF;
  RETURN NEW;
END;
$$;

-- 5. Posting: isi accounting_date (fungsi 0012 + satu blok).
CREATE OR REPLACE FUNCTION journal_entries_posting() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  st text;
  bad text;
BEGIN
  -- Nilai klien diabaikan: hanya trigger yang menentukan transaksi pemosting.
  NEW.posted_txid := NULL;
  IF NEW.status = 'POSTED' AND (TG_OP = 'INSERT' OR OLD.status <> 'POSTED') THEN
    NEW.posted_txid := pg_current_xact_id();
    IF NEW.entry_type = 'MANUAL' AND TG_OP = 'UPDATE' THEN
      -- Ditegakkan ulang saat posting (06 §7): akun masih detail ACTIVE dan bukan control.
      SELECT a.code INTO bad FROM journal_lines l JOIN accounts a
        ON a.tenant_id = l.tenant_id AND a.company_id = l.company_id AND a.id = l.account_id
       WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id AND l.journal_entry_id = NEW.id
         AND (a.is_header OR a.status <> 'ACTIVE')
       LIMIT 1;
      IF bad IS NOT NULL THEN
        RAISE EXCEPTION 'akun % bukan akun detail ACTIVE', bad
          USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_line_account_postable';
      END IF;
      SELECT a.code INTO bad FROM journal_lines l
        JOIN accounts a ON a.tenant_id = l.tenant_id AND a.company_id = l.company_id AND a.id = l.account_id
        JOIN account_mappings m ON m.tenant_id = l.tenant_id AND m.company_id = l.company_id
                               AND m.account_id = l.account_id AND m.valid_to IS NULL
        JOIN accounting_purposes() p ON p.purpose = m.purpose AND p.is_control
       WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id AND l.journal_entry_id = NEW.id
       LIMIT 1;
      IF bad IS NOT NULL THEN
        RAISE EXCEPTION 'akun % adalah control account', bad
          USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_line_control_locked';
      END IF;
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    NEW.posted_txid := OLD.posted_txid;
  END IF;
  IF NEW.status = 'POSTED' AND (TG_OP = 'INSERT' OR OLD.status <> 'POSTED') THEN
    -- Tanggal akuntansi (06 §8, DEF-R1A-49): default tanggal posted_at di zona waktu company;
    -- pengecualian ADR-017 (saldo awal, cut-off) mengisinya eksplisit dari service.
    IF NEW.accounting_date IS NULL THEN
      SELECT (NEW.posted_at AT TIME ZONE c.timezone)::date INTO NEW.accounting_date
        FROM companies c WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.company_id;
    END IF;
    SELECT status INTO st FROM accounting_periods
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.effective_period_id
     FOR SHARE;
    IF st IS DISTINCT FROM 'OPEN' THEN
      RAISE EXCEPTION 'periode % tidak OPEN', NEW.effective_period_id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_period_open';
    END IF;
    UPDATE companies SET fiscal_year_locked_at = now()
     WHERE tenant_id = NEW.tenant_id AND id = NEW.company_id AND fiscal_year_locked_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;

-- 6. Unik reversal parsial (DEF-R1A-47).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes WHERE indexname = 'journal_entries_reversal_uq'
       AND indexdef LIKE '%REJECTED%'
  ) THEN
    DROP INDEX IF EXISTS journal_entries_reversal_uq;
  END IF;
END;
$$;
CREATE UNIQUE INDEX IF NOT EXISTS journal_entries_reversal_uq
  ON journal_entries (tenant_id, company_id, reversal_of_entry_id)
  WHERE reversal_of_entry_id IS NOT NULL AND status NOT IN ('REJECTED', 'CANCELLED');

CREATE INDEX IF NOT EXISTS journal_entries_accounting_date_idx
  ON journal_entries (tenant_id, company_id, accounting_date, posted_at, journal_number)
  WHERE status = 'POSTED';

COMMIT;
