-- 0029_reconciliation.sql — R1a slice S10b: rekonsiliasi dan rebuild proyeksi.
--
-- Kontrak: docs/contracts/r1a/15-kontrak-rekonsiliasi.md §2. FR-094, DEC-R1A-96–106.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. inventory_reconciliation_runs dan _exceptions: antrean, hasil akhir tidak dapat diubah.
--   3. inventory_projection_rebuilds: catatan rebuild, batas pemeriksaan R-06.
--   4. refunds.deposit_amount: porsi CUSTOMER_DEPOSIT di P-04, diisi dari jurnal untuk baris lama.
--   5. RLS FORCE + grant app_rw. Tanpa BYPASSRLS atau SECURITY DEFINER baru.
--
-- Forward-only, idempotent. Persetujuan refund oleh server versi lama setelah migration ini
-- ditolak refunds_deposit_amount_ck tanpa menulis apa pun; ulangi setelah server diperbarui.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0029: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 2. Run dan selisih (15 §2–§4)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_reconciliation_runs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  trigger text NOT NULL,
  -- RUNNING juga berarti menunggu: attempts = 0.
  status text NOT NULL DEFAULT 'RUNNING',
  scheduled_for timestamptz,
  requested_by uuid,
  -- Waktu permintaan; urutan antrean.
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  claimed_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  finished_at timestamptz,
  checked_pools integer,
  exception_count integer,
  exceptions_by_check jsonb,
  error_code text,
  CONSTRAINT inventory_reconciliation_runs_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id),
  CONSTRAINT inventory_reconciliation_runs_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT inventory_reconciliation_runs_schedule_uq
    UNIQUE (tenant_id, company_id, scheduled_for),
  CONSTRAINT inventory_reconciliation_runs_trigger_ck CHECK (
    trigger IN ('SCHEDULED', 'MANUAL', 'REBUILD')
    AND (trigger = 'SCHEDULED') = (scheduled_for IS NOT NULL)
    AND (trigger = 'SCHEDULED') = (requested_by IS NULL)
  ),
  CONSTRAINT inventory_reconciliation_runs_attempts_ck CHECK (
    attempts >= 0 AND (attempts = 0) = (claimed_until IS NULL)
  ),
  CONSTRAINT inventory_reconciliation_runs_status_ck CHECK (
    status IN ('RUNNING', 'PASSED', 'FAILED')
  ),
  CONSTRAINT inventory_reconciliation_runs_result_ck CHECK (
    CASE status
      WHEN 'RUNNING' THEN finished_at IS NULL AND exception_count IS NULL
                      AND exceptions_by_check IS NULL AND checked_pools IS NULL
                      AND error_code IS NULL
      WHEN 'PASSED' THEN finished_at IS NOT NULL AND exception_count = 0
                      AND exceptions_by_check IS NOT NULL AND checked_pools IS NOT NULL
                      AND error_code IS NULL
      -- FAILED: ada selisih, atau pemeriksaannya sendiri tidak selesai.
      WHEN 'FAILED' THEN finished_at IS NOT NULL AND (
        (error_code IS NULL AND exception_count > 0 AND exceptions_by_check IS NOT NULL
          AND checked_pools IS NOT NULL)
        OR (error_code = 'INTERNAL' AND exception_count IS NULL AND exceptions_by_check IS NULL
          AND checked_pools IS NULL))
      ELSE false
    END
  )
);
CREATE INDEX IF NOT EXISTS inventory_reconciliation_runs_queue_idx
  ON inventory_reconciliation_runs (tenant_id, company_id, started_at) WHERE status = 'RUNNING';
CREATE INDEX IF NOT EXISTS inventory_reconciliation_runs_history_idx
  ON inventory_reconciliation_runs (tenant_id, company_id, started_at DESC, id DESC);

CREATE OR REPLACE FUNCTION inventory_reconciliation_runs_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['status', 'claimed_until', 'attempts', 'finished_at', 'checked_pools',
                          'exception_count', 'exceptions_by_check', 'error_code'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'RUNNING' AND NEW.attempts = 0 THEN
      RETURN NEW;
    END IF;
  ELSIF TG_OP = 'UPDATE' AND OLD.status = 'RUNNING' AND NEW.attempts >= OLD.attempts
        AND (to_jsonb(NEW) - mutable) IS NOT DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'inventory_reconciliation_runs: % ditolak', TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_reconciliation_runs_guard';
END;
$$;
DROP TRIGGER IF EXISTS inventory_reconciliation_runs_guard ON inventory_reconciliation_runs;
CREATE TRIGGER inventory_reconciliation_runs_guard
  BEFORE INSERT OR UPDATE OR DELETE ON inventory_reconciliation_runs
  FOR EACH ROW EXECUTE FUNCTION inventory_reconciliation_runs_guard();

CREATE TABLE IF NOT EXISTS inventory_reconciliation_exceptions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  -- Urutan tampil di dalam run.
  position integer NOT NULL,
  check_code text NOT NULL,
  warehouse_id uuid,
  sku_id uuid,
  expected numeric NOT NULL,
  actual numeric NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT inventory_reconciliation_exceptions_tenant_company_id_uq
    UNIQUE (tenant_id, company_id, id),
  CONSTRAINT inventory_reconciliation_exceptions_position_uq
    UNIQUE (tenant_id, company_id, run_id, position),
  CONSTRAINT inventory_reconciliation_exceptions_run_fk FOREIGN KEY (tenant_id, company_id, run_id)
    REFERENCES inventory_reconciliation_runs (tenant_id, company_id, id),
  CONSTRAINT inventory_reconciliation_exceptions_warehouse_fk
    FOREIGN KEY (tenant_id, company_id, warehouse_id)
    REFERENCES warehouses (tenant_id, company_id, id),
  CONSTRAINT inventory_reconciliation_exceptions_sku_fk FOREIGN KEY (tenant_id, company_id, sku_id)
    REFERENCES skus (tenant_id, company_id, id),
  CONSTRAINT inventory_reconciliation_exceptions_code_ck CHECK (
    check_code IN ('R-01', 'R-02', 'R-03', 'R-04', 'R-05', 'R-06', 'R-07', 'R-08', 'R-09', 'R-11')
  ),
  -- R-11 per purpose; selebihnya per pool.
  CONSTRAINT inventory_reconciliation_exceptions_pool_ck CHECK (
    CASE WHEN check_code = 'R-11'
      THEN warehouse_id IS NULL AND sku_id IS NULL AND detail ? 'purpose'
      ELSE warehouse_id IS NOT NULL AND sku_id IS NOT NULL END
  ),
  CONSTRAINT inventory_reconciliation_exceptions_position_ck CHECK (position >= 1)
);
DROP TRIGGER IF EXISTS inventory_reconciliation_exceptions_append_only
  ON inventory_reconciliation_exceptions;
CREATE TRIGGER inventory_reconciliation_exceptions_append_only
  BEFORE UPDATE OR DELETE ON inventory_reconciliation_exceptions
  FOR EACH ROW EXECUTE FUNCTION inventory_append_only();

-- ---------------------------------------------------------------------------
-- 3. Catatan rebuild (15 §3, §5)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_projection_rebuilds (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  -- Baris ledger biaya terakhir pool saat rebuild; R-06 memeriksa saldo berjalan sesudahnya.
  last_cost_ledger_id bigint,
  before jsonb NOT NULL,
  after jsonb NOT NULL,
  reason text NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT inventory_projection_rebuilds_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT inventory_projection_rebuilds_pool_fk
    FOREIGN KEY (tenant_id, company_id, warehouse_id, sku_id)
    REFERENCES inventory_balances (tenant_id, company_id, warehouse_id, sku_id),
  CONSTRAINT inventory_projection_rebuilds_ledger_fk
    FOREIGN KEY (tenant_id, company_id, last_cost_ledger_id)
    REFERENCES inventory_cost_ledger (tenant_id, company_id, id),
  CONSTRAINT inventory_projection_rebuilds_reason_ck CHECK (
    char_length(btrim(reason)) BETWEEN 3 AND 500
  )
);
CREATE INDEX IF NOT EXISTS inventory_projection_rebuilds_pool_idx
  ON inventory_projection_rebuilds (tenant_id, company_id, warehouse_id, sku_id);
DROP TRIGGER IF EXISTS inventory_projection_rebuilds_append_only ON inventory_projection_rebuilds;
CREATE TRIGGER inventory_projection_rebuilds_append_only
  BEFORE UPDATE OR DELETE ON inventory_projection_rebuilds
  FOR EACH ROW EXECUTE FUNCTION inventory_append_only();

-- ---------------------------------------------------------------------------
-- 4. refunds.deposit_amount (15 §2)
-- ---------------------------------------------------------------------------
ALTER TABLE refunds ADD COLUMN IF NOT EXISTS deposit_amount numeric(19, 4);

-- Fungsi 0024 ditambah satu kolom: ditulis hanya pada persetujuan pertama.
CREATE OR REPLACE FUNCTION refunds_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['updated_at'];
  setter uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'refunds: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_guard';
  END IF;
  -- Kolom persetujuan/pembayaran/kegagalan NULL saat REQUESTED dijaga CHECK.
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'REQUESTED' THEN
      RAISE EXCEPTION 'refunds: refund baru wajib REQUESTED'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_guard';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'PAID' THEN
    RAISE EXCEPTION 'refunds: refund PAID tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_guard';
  END IF;
  -- Porsi ongkir diisi sekali.
  IF OLD.shipping_amount IS NULL THEN
    mutable := array_append(mutable, 'shipping_amount');
  END IF;
  IF NEW.status <> OLD.status THEN
    mutable := array_append(mutable, 'status');
    CASE
      WHEN OLD.status IN ('REQUESTED', 'FAILED') AND NEW.status = 'APPROVED' THEN
        mutable := mutable || ARRAY['destination_id', 'approved_by', 'approved_at',
                                    'approval_flag', 'failure_reason'];
        IF OLD.approval_journal_id IS NULL THEN
          mutable := mutable || ARRAY['approval_journal_id', 'deposit_amount'];
        END IF;
      WHEN OLD.status = 'APPROVED' AND NEW.status = 'PAID' THEN
        mutable := mutable || ARRAY['cash_bank_account_id', 'transferred_on', 'proof_id',
                                    'duplicate_override_reason', 'paid_by', 'paid_at',
                                    'payment_flag', 'payment_journal_id'];
      WHEN OLD.status = 'APPROVED' AND NEW.status = 'FAILED' THEN
        mutable := array_append(mutable, 'failure_reason');
      ELSE
        RAISE EXCEPTION 'refunds: transisi % → % ditolak', OLD.status, NEW.status
          USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_guard';
    END CASE;
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'refunds: kolom di luar transisi tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_guard';
  END IF;
  IF NEW.status = OLD.status OR NEW.status = 'FAILED' THEN
    RETURN NEW;
  END IF;

  SELECT d.set_by INTO setter FROM refund_destinations d
   WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id
     AND d.refund_id = NEW.id AND d.id = NEW.destination_id;
  IF NEW.status = 'APPROVED' AND NEW.approval_flag IS NULL
     AND (NEW.approved_by = NEW.created_by_user_id OR NEW.approved_by = setter) THEN
    RAISE EXCEPTION 'refunds: penyetuju sama dengan pembuat atau pengisi rekening'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_two_person';
  END IF;
  IF NEW.status = 'PAID' AND NEW.payment_flag IS NULL AND NEW.paid_by = NEW.approved_by
     AND (NEW.created_by_user_id IS NULL OR NEW.approved_by = setter) THEN
    RAISE EXCEPTION 'refunds: pembayar sama dengan penyetuju'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_two_person';
  END IF;
  RETURN NEW;
END;
$$;


-- Baris PAID ditolak refunds_guard; trigger dimatikan hanya di transaksi ini.
ALTER TABLE refunds DISABLE TRIGGER refunds_guard;
UPDATE refunds r
   SET deposit_amount = coalesce((
     SELECT sum(l.debit - l.credit) FROM journal_lines l
      WHERE l.tenant_id = r.tenant_id AND l.company_id = r.company_id
        AND l.journal_entry_id = r.approval_journal_id
        AND l.posting_purpose_line = 'CUSTOMER_DEPOSIT'), 0)
 WHERE r.approval_journal_id IS NOT NULL AND r.deposit_amount IS NULL;
ALTER TABLE refunds ENABLE TRIGGER refunds_guard;

ALTER TABLE refunds DROP CONSTRAINT IF EXISTS refunds_deposit_amount_ck;
ALTER TABLE refunds ADD CONSTRAINT refunds_deposit_amount_ck CHECK (
  (deposit_amount IS NULL) = (approval_journal_id IS NULL)
);

-- ---------------------------------------------------------------------------
-- 5. RLS (ADR-0029, WITH CHECK = USING) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
BEGIN
  FOREACH t IN ARRAY ARRAY['inventory_reconciliation_runs', 'inventory_reconciliation_exceptions',
                           'inventory_projection_rebuilds'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format('CREATE POLICY %I ON %I USING %s WITH CHECK %s', t || '_tenant_isolation', t, pred, pred);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM app_rw', t);
      EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO app_rw', t);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    GRANT UPDATE (status, claimed_until, attempts, finished_at, checked_pools, exception_count,
                  exceptions_by_check, error_code) ON inventory_reconciliation_runs TO app_rw;
    GRANT UPDATE (deposit_amount) ON refunds TO app_rw;
  END IF;
END;
$$;

COMMIT;
