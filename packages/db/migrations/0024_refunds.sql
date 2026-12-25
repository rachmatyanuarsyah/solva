-- 0024_refunds.sql — R1a slice S9: refund sebelum handover (persetujuan, pembayaran, rekening).
--
-- Kontrak: docs/contracts/r1a/12-kontrak-refund.md §2. FR-018, FR-082, FR-086,
-- DEC-R1A-52–61, DEF-R1A-97–102.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. payments: EXPIRED → REFUNDED (transisi + dua CHECK) dan event REFUND_PAID (12 §2.5).
--   3. refund_destinations, refund_proofs, refund_events append-only (12 §2.1–2.3).
--   4. refunds: kolom persetujuan/pembayaran, CHECK, dan penjaga transisi (12 §2.1).
--      refunds_immutable (S5) diganti refunds_guard.
--   5. Titipan REFUNDED dan notification_deliveries.refund_id (12 §2.6).
--   6. RLS FORCE + grant app_rw. Tanpa BYPASSRLS atau SECURITY DEFINER baru.
--   7. Index job order.complete (catatan S7b), di transaksi sendiri.
--
-- Forward-only, idempotent. Tanpa backfill: porsi ongkir refund lama (shipping_amount NULL)
-- dihitung domain saat disetujui (12 §2.4).

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0024: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 2. payments (12 §2.5, DEC-R1A-32, DEC-R1A-60)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION payments_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status, NEW.status) IN (
    ('PENDING', 'UNDER_REVIEW'), ('PENDING', 'EXPIRED'), ('PENDING', 'CANCELLED'),
    ('UNDER_REVIEW', 'PENDING'), ('UNDER_REVIEW', 'PAID'),
    ('EXPIRED', 'PAID'), ('EXPIRED', 'REFUNDED'),
    ('PAID', 'PARTIALLY_REFUNDED'), ('PAID', 'REFUNDED'), ('PARTIALLY_REFUNDED', 'REFUNDED')
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'payments: transisi % → % ditolak', OLD.status, NEW.status
    USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_transition';
END;
$$;

-- Hanya REFUNDED dari payment kedaluwarsa (tidak pernah lunas: paid_at NULL) yang dilonggarkan.
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_status_time_ck;
ALTER TABLE payments ADD CONSTRAINT payments_status_time_ck CHECK (
  (status NOT IN ('PAID', 'PARTIALLY_REFUNDED') OR paid_at IS NOT NULL)
  AND (status <> 'REFUNDED' OR paid_at IS NOT NULL OR expired_at IS NOT NULL)
  AND (status <> 'EXPIRED' OR expired_at IS NOT NULL)
  AND (status <> 'CANCELLED' OR cancelled_at IS NOT NULL)
);
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_paid_amount_ck;
ALTER TABLE payments ADD CONSTRAINT payments_paid_amount_ck CHECK (
  status NOT IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED')
  OR amount_received >= amount_due
  OR (status = 'REFUNDED' AND paid_at IS NULL AND expired_at IS NOT NULL)
);

ALTER TABLE payment_events DROP CONSTRAINT IF EXISTS payment_events_type_ck;
ALTER TABLE payment_events ADD CONSTRAINT payment_events_type_ck CHECK (event_type IN (
  'PROOF_SUBMITTED', 'PROOF_REJECTED', 'RECEIPT_RECORDED', 'PAID', 'PARTIALLY_RECEIVED',
  'REVIEW_SLA_BREACHED', 'EXPIRED', 'LATE_PAYMENT_RECOVERED', 'LATE_PAYMENT_REFUND',
  'CANCELLED', 'REFUND_PAID'
));

-- ---------------------------------------------------------------------------
-- 3. Tabel append-only refund (12 §2.1–2.3)
-- ---------------------------------------------------------------------------
-- Rekening tujuan customer: data finansial sensitif (security 12.x).
CREATE TABLE IF NOT EXISTS refund_destinations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  refund_id uuid NOT NULL,
  version integer NOT NULL,
  bank_name text NOT NULL,
  account_number text NOT NULL,
  account_holder text NOT NULL,
  set_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT refund_destinations_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT refund_destinations_refund_id_uq UNIQUE (tenant_id, company_id, refund_id, id),
  CONSTRAINT refund_destinations_version_uq UNIQUE (tenant_id, company_id, refund_id, version),
  CONSTRAINT refund_destinations_refund_fk FOREIGN KEY (tenant_id, company_id, refund_id)
    REFERENCES refunds (tenant_id, company_id, id),
  CONSTRAINT refund_destinations_version_ck CHECK (version >= 1),
  CONSTRAINT refund_destinations_bank_ck CHECK (char_length(btrim(bank_name)) BETWEEN 2 AND 60),
  CONSTRAINT refund_destinations_number_ck CHECK (account_number ~ '^[0-9]{5,34}$'),
  CONSTRAINT refund_destinations_holder_ck CHECK (
    char_length(btrim(account_holder)) BETWEEN 2 AND 120
  )
);

CREATE TABLE IF NOT EXISTS refund_proofs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  refund_id uuid NOT NULL,
  object_key text NOT NULL,
  sha256 text NOT NULL,
  content_type text NOT NULL,
  size_bytes integer NOT NULL,
  uploaded_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT refund_proofs_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT refund_proofs_refund_id_uq UNIQUE (tenant_id, company_id, refund_id, id),
  CONSTRAINT refund_proofs_object_key_uq UNIQUE (object_key),
  CONSTRAINT refund_proofs_refund_fk FOREIGN KEY (tenant_id, company_id, refund_id)
    REFERENCES refunds (tenant_id, company_id, id),
  CONSTRAINT refund_proofs_object_key_ck CHECK (
    object_key = format('refund-proofs/%s/%s/%s/%s', tenant_id, company_id, refund_id, id)
  ),
  CONSTRAINT refund_proofs_sha256_ck CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT refund_proofs_content_type_ck CHECK (
    content_type IN ('image/jpeg', 'image/png', 'application/pdf')
  ),
  CONSTRAINT refund_proofs_size_ck CHECK (size_bytes BETWEEN 1 AND 5242880)
);
CREATE INDEX IF NOT EXISTS refund_proofs_sha256_idx
  ON refund_proofs (tenant_id, company_id, sha256);

CREATE TABLE IF NOT EXISTS refund_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  refund_id uuid NOT NULL,
  event_type text NOT NULL,
  from_status text,
  to_status text,
  actor_type text NOT NULL,
  actor_id uuid,
  reason text,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT refund_events_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT refund_events_refund_fk FOREIGN KEY (tenant_id, company_id, refund_id)
    REFERENCES refunds (tenant_id, company_id, id),
  CONSTRAINT refund_events_type_ck CHECK (
    (event_type = 'DESTINATION_SET' AND from_status IS NULL AND to_status IS NULL)
    OR (event_type = 'STATUS' AND from_status IS NOT NULL AND to_status IS NOT NULL
        AND (from_status, to_status) IN (
          ('REQUESTED', 'APPROVED'), ('APPROVED', 'PAID'), ('APPROVED', 'FAILED'),
          ('FAILED', 'APPROVED')
        ))
  ),
  CONSTRAINT refund_events_actor_ck CHECK (
    (actor_type = 'USER' AND actor_id IS NOT NULL)
    OR (actor_type = 'SYSTEM' AND actor_id IS NULL)
  ),
  CONSTRAINT refund_events_reason_ck CHECK (
    (to_status IS NOT DISTINCT FROM 'FAILED') = (reason IS NOT NULL)
    AND (reason IS NULL OR char_length(btrim(reason)) BETWEEN 3 AND 500)
  ),
  CONSTRAINT refund_events_data_ck CHECK (jsonb_typeof(data) = 'object')
);
CREATE INDEX IF NOT EXISTS refund_events_refund_idx
  ON refund_events (tenant_id, company_id, refund_id, occurred_at);

CREATE OR REPLACE FUNCTION refund_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%: append-only, % ditolak', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = TG_TABLE_NAME || '_append_only';
END;
$$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['refund_destinations', 'refund_proofs', 'refund_events'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_append_only', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION refund_append_only()',
      t || '_append_only', t
    );
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. refunds (12 §2.1, [K])
-- ---------------------------------------------------------------------------
-- Penjaga lama dilepas sebelum kolom dan CHECK baru; penggantinya di bawah, transaksi yang sama.
DROP TRIGGER IF EXISTS refunds_immutable ON refunds;
DROP FUNCTION IF EXISTS refunds_immutable();

ALTER TABLE refunds
  ADD COLUMN IF NOT EXISTS shipping_amount numeric(19, 4),
  ADD COLUMN IF NOT EXISTS destination_id uuid,
  ADD COLUMN IF NOT EXISTS approved_by uuid REFERENCES users (id),
  ADD COLUMN IF NOT EXISTS approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS approval_flag text,
  ADD COLUMN IF NOT EXISTS approval_journal_id uuid,
  ADD COLUMN IF NOT EXISTS cash_bank_account_id uuid,
  ADD COLUMN IF NOT EXISTS transferred_on date,
  ADD COLUMN IF NOT EXISTS proof_id uuid,
  ADD COLUMN IF NOT EXISTS duplicate_override_reason text,
  ADD COLUMN IF NOT EXISTS paid_by uuid REFERENCES users (id),
  ADD COLUMN IF NOT EXISTS paid_at timestamptz,
  ADD COLUMN IF NOT EXISTS payment_flag text,
  ADD COLUMN IF NOT EXISTS payment_journal_id uuid,
  ADD COLUMN IF NOT EXISTS failure_reason text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE refunds DROP CONSTRAINT IF EXISTS refunds_status_ck;
ALTER TABLE refunds ADD CONSTRAINT refunds_status_ck CHECK (
  status IN ('REQUESTED', 'APPROVED', 'PAID', 'FAILED', 'CANCELLED')
);

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT * FROM (VALUES
      ('refunds_shipping_ck',
       'CHECK (shipping_amount IS NULL OR (shipping_amount >= 0 AND shipping_amount <= amount))'),
      ('refunds_flags_ck',
       'CHECK ((approval_flag IS NULL OR (approval_flag = ''SELF_APPROVED'' AND approved_by IS NOT NULL))
         AND (payment_flag IS NULL OR (payment_flag = ''SELF_APPROVED'' AND paid_by IS NOT NULL)))'),
      ('refunds_approved_ck',
       'CHECK (CASE WHEN status IN (''APPROVED'', ''PAID'', ''FAILED'')
          THEN shipping_amount IS NOT NULL AND destination_id IS NOT NULL AND approved_by IS NOT NULL
               AND approved_at IS NOT NULL AND approval_journal_id IS NOT NULL
          ELSE destination_id IS NULL AND approved_by IS NULL AND approved_at IS NULL
               AND approval_journal_id IS NULL END)'),
      ('refunds_paid_ck',
       'CHECK (CASE WHEN status = ''PAID''
          THEN cash_bank_account_id IS NOT NULL AND transferred_on IS NOT NULL
               AND proof_id IS NOT NULL AND paid_by IS NOT NULL AND paid_at IS NOT NULL
               AND payment_journal_id IS NOT NULL
          ELSE cash_bank_account_id IS NULL AND transferred_on IS NULL AND proof_id IS NULL
               AND paid_by IS NULL AND paid_at IS NULL AND payment_journal_id IS NULL
               AND duplicate_override_reason IS NULL END)'),
      ('refunds_duplicate_ck',
       'CHECK (duplicate_override_reason IS NULL
          OR char_length(btrim(duplicate_override_reason)) BETWEEN 3 AND 500)'),
      ('refunds_failure_ck',
       'CHECK ((status = ''FAILED'') = (failure_reason IS NOT NULL)
          AND (failure_reason IS NULL OR char_length(btrim(failure_reason)) BETWEEN 3 AND 500))'),
      -- Target FK notifikasi: refund milik order yang sama.
      ('refunds_order_uq', 'UNIQUE (tenant_id, company_id, id, order_id)'),
      ('refunds_destination_fk',
       'FOREIGN KEY (tenant_id, company_id, id, destination_id)
          REFERENCES refund_destinations (tenant_id, company_id, refund_id, id)'),
      ('refunds_proof_fk',
       'FOREIGN KEY (tenant_id, company_id, id, proof_id)
          REFERENCES refund_proofs (tenant_id, company_id, refund_id, id)'),
      ('refunds_approval_journal_fk',
       'FOREIGN KEY (tenant_id, company_id, approval_journal_id)
          REFERENCES journal_entries (tenant_id, company_id, id)'),
      ('refunds_payment_journal_fk',
       'FOREIGN KEY (tenant_id, company_id, payment_journal_id)
          REFERENCES journal_entries (tenant_id, company_id, id)'),
      ('refunds_cash_bank_fk',
       'FOREIGN KEY (tenant_id, company_id, cash_bank_account_id)
          REFERENCES cash_bank_accounts (tenant_id, company_id, id)')
    ) AS x(name, def)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conname = c.name AND conrelid = 'refunds'::regclass
    ) THEN
      EXECUTE format('ALTER TABLE refunds ADD CONSTRAINT %I %s', c.name, c.def);
    END IF;
  END LOOP;
END;
$$;

CREATE INDEX IF NOT EXISTS refunds_order_idx ON refunds (tenant_id, company_id, order_id);
-- Antrean "Perlu diproses": terlama dulu (12 §3).
CREATE INDEX IF NOT EXISTS refunds_open_idx
  ON refunds (tenant_id, company_id, created_at, id) WHERE status <> 'PAID';
CREATE INDEX IF NOT EXISTS refunds_created_idx
  ON refunds (tenant_id, company_id, created_at DESC, id DESC);

-- SUM(refund aktif) ≤ amount_received ([K]). Payment dikunci sebelum menjumlah.
CREATE OR REPLACE FUNCTION refunds_within_received() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  received numeric;
  total numeric;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'refunds: wajib READ COMMITTED'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_within_received';
  END IF;
  SELECT amount_received INTO received FROM payments
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.payment_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'refunds: payment tidak ditemukan'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_within_received';
  END IF;
  SELECT coalesce(sum(amount), 0) INTO total FROM refunds
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
     AND payment_id = NEW.payment_id AND status <> 'CANCELLED';
  IF total + NEW.amount > received THEN
    RAISE EXCEPTION 'refunds: total refund % melebihi penerimaan %', total + NEW.amount, received
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_within_received';
  END IF;
  RETURN NEW;
END;
$$;

-- Penjaga refund: transisi, kolom per transisi, dan aturan dua orang (12 §2.1, §4.1).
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
          mutable := array_append(mutable, 'approval_journal_id');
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

DROP TRIGGER IF EXISTS refunds_guard ON refunds;
CREATE TRIGGER refunds_guard
  BEFORE INSERT OR UPDATE OR DELETE ON refunds
  FOR EACH ROW EXECUTE FUNCTION refunds_guard();

-- Rekening hanya diisi saat REQUESTED/FAILED; bukti hanya saat APPROVED, maksimal 10 sejak
-- persetujuan terakhir (12 §2.2–2.3). Refund dikunci supaya hitungan tidak balapan.
CREATE OR REPLACE FUNCTION refund_children_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n integer;
BEGIN
  SELECT status, approved_at INTO r FROM refunds
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.refund_id
   FOR UPDATE;
  IF TG_TABLE_NAME = 'refund_destinations' THEN
    IF r.status IS NULL OR r.status NOT IN ('REQUESTED', 'FAILED') THEN
      RAISE EXCEPTION 'refund_destinations: refund % tidak menerima rekening', r.status
        USING ERRCODE = 'check_violation', CONSTRAINT = 'refund_destinations_guard';
    END IF;
    RETURN NEW;
  END IF;
  IF r.status IS DISTINCT FROM 'APPROVED' THEN
    RAISE EXCEPTION 'refund_proofs: refund % tidak menerima bukti', r.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refund_proofs_guard';
  END IF;
  SELECT count(*) INTO n FROM refund_proofs
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
     AND refund_id = NEW.refund_id AND created_at >= r.approved_at;
  IF n >= 10 THEN
    RAISE EXCEPTION 'refund_proofs: maksimal 10 bukti per persetujuan'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refund_proofs_limit';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS refund_destinations_guard ON refund_destinations;
CREATE TRIGGER refund_destinations_guard
  BEFORE INSERT ON refund_destinations
  FOR EACH ROW EXECUTE FUNCTION refund_children_guard();
DROP TRIGGER IF EXISTS refund_proofs_guard ON refund_proofs;
CREATE TRIGGER refund_proofs_guard
  BEFORE INSERT ON refund_proofs
  FOR EACH ROW EXECUTE FUNCTION refund_children_guard();

-- ---------------------------------------------------------------------------
-- 5. Titipan REFUNDED dan notifikasi (12 §2.6)
-- ---------------------------------------------------------------------------
ALTER TABLE shipping_pass_through_entries
  DROP CONSTRAINT IF EXISTS shipping_pass_through_entries_refunded_ck;
ALTER TABLE shipping_pass_through_entries
  ADD CONSTRAINT shipping_pass_through_entries_refunded_ck CHECK (
    entry_type <> 'REFUNDED' OR (source_type = 'REFUND' AND shipment_id IS NULL)
  );

ALTER TABLE notification_deliveries ADD COLUMN IF NOT EXISTS refund_id uuid;
ALTER TABLE notification_deliveries DROP CONSTRAINT IF EXISTS notification_deliveries_refund_fk;
ALTER TABLE notification_deliveries ADD CONSTRAINT notification_deliveries_refund_fk
  FOREIGN KEY (tenant_id, company_id, refund_id, order_id)
  REFERENCES refunds (tenant_id, company_id, id, order_id);
ALTER TABLE notification_deliveries DROP CONSTRAINT IF EXISTS notification_deliveries_refund_ck;
ALTER TABLE notification_deliveries ADD CONSTRAINT notification_deliveries_refund_ck CHECK (
  (template_key = 'refund_paid') = (refund_id IS NOT NULL)
  -- FK komposit tidak diperiksa bila order_id NULL.
  AND (refund_id IS NULL OR order_id IS NOT NULL)
);

-- ---------------------------------------------------------------------------
-- 6. RLS (ADR-0029, WITH CHECK = USING) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
  tbls text[] := ARRAY['refund_destinations', 'refund_proofs', 'refund_events'];
BEGIN
  FOREACH t IN ARRAY tbls LOOP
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
    REVOKE UPDATE, DELETE ON refunds FROM app_rw;
    GRANT UPDATE (status, shipping_amount, destination_id, approved_by, approved_at,
                  approval_flag, approval_journal_id, cash_bank_account_id, transferred_on,
                  proof_id, duplicate_override_reason, paid_by, paid_at, payment_flag,
                  payment_journal_id, failure_reason, updated_at) ON refunds TO app_rw;
  END IF;
END;
$$;

COMMIT;

-- ---------------------------------------------------------------------------
-- 7. Job order.complete (11 §8.6): kandidat FULFILLED per company, urut id.
--    Transaksi sendiri: aplikasi mengunci orders lalu payments, kebalikan dari urutan di atas.
-- ---------------------------------------------------------------------------
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS orders_fulfilled_idx
  ON orders (tenant_id, company_id, id) WHERE status = 'FULFILLED';
COMMIT;
