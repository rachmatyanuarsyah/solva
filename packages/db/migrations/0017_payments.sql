-- 0017_payments.sql — R1a slice S5a: bukti transfer, receipt, event payment, refund REQUESTED
--
-- Kontrak: docs/contracts/r1a/10-kontrak-pembayaran.md §2. FR-030, FR-065, FR-066, FR-068–FR-070.
-- DEC-R1A-24..32, ADR-0047.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. payments: amount_received, under_review_since, paid_at/expired_at/cancelled_at;
--      UNIQUE (tenant, company, id, order_id) untuk FK refund.
--   3. payment_proofs (kunci object dibuat server, maks. 10 per payment, satu SUBMITTED).
--   4. payment_receipts (append-only, satu per bukti, rupiah bulat).
--   5. payment_events (append-only, satu REVIEW_SLA_BREACHED per periode review).
--   6. refunds (REQUESTED saja; total ≤ amount_received; satu refund penutup per payment).
--   7. Penjaga transisi payments (3.1.9.4) dan orders (§2.6); payments_immutable diperluas.
--   8. scheduled_job_companies() — SECURITY DEFINER milik role sempit solva_scheduler
--      (DEC-R1A-29; wajib approval pemilik di PR, AGENTS §6).
--   9. RLS FORCE + grant app_rw (UPDATE per kolom pada orders, payments, payment_proofs).
--
-- Nama constraint/trigger dikunci: dipetakan ke kode error di domain S5a.
-- Trigger memakai ERRCODE check_violation + CONSTRAINT <nama>.
-- Forward-only, idempotent (IF NOT EXISTS / DROP … IF EXISTS / CREATE OR REPLACE).

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0017: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. payments: kolom S5 (10 §2.1)
-- ---------------------------------------------------------------------------
ALTER TABLE payments ADD COLUMN IF NOT EXISTS amount_received numeric(19, 4) NOT NULL DEFAULT 0;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS under_review_since timestamptz;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS paid_at timestamptz;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS expired_at timestamptz;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_received_ck') THEN
    ALTER TABLE payments ADD CONSTRAINT payments_received_ck CHECK (amount_received >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_under_review_ck') THEN
    ALTER TABLE payments ADD CONSTRAINT payments_under_review_ck CHECK (
      (status = 'UNDER_REVIEW') = (under_review_since IS NOT NULL)
    );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_status_time_ck') THEN
    ALTER TABLE payments ADD CONSTRAINT payments_status_time_ck CHECK (
      (status NOT IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED') OR paid_at IS NOT NULL)
      AND (status <> 'EXPIRED' OR expired_at IS NOT NULL)
      AND (status <> 'CANCELLED' OR cancelled_at IS NOT NULL)
    );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_paid_amount_ck') THEN
    ALTER TABLE payments ADD CONSTRAINT payments_paid_amount_ck CHECK (
      status NOT IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED') OR amount_received >= amount_due
    );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'payments_under_review_idx') THEN
    CREATE INDEX payments_under_review_idx ON payments (tenant_id, company_id, under_review_since)
      WHERE status = 'UNDER_REVIEW';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payments_tenant_company_id_order_uq') THEN
    ALTER TABLE payments
      ADD CONSTRAINT payments_tenant_company_id_order_uq UNIQUE (tenant_id, company_id, id, order_id);
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. payment_proofs (10 §2.2)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payment_proofs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  object_key text NOT NULL,
  sha256 text NOT NULL,
  content_type text NOT NULL,
  size_bytes integer NOT NULL,
  uploaded_by text NOT NULL,
  uploaded_by_user_id uuid REFERENCES users (id),
  status text NOT NULL DEFAULT 'SUBMITTED',
  reject_reason text,
  reviewed_by_user_id uuid REFERENCES users (id),
  reviewed_at timestamptz,
  duplicate_override_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_proofs_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT payment_proofs_payment_id_uq UNIQUE (tenant_id, company_id, payment_id, id),
  CONSTRAINT payment_proofs_object_key_uq UNIQUE (object_key),
  CONSTRAINT payment_proofs_payment_fk FOREIGN KEY (tenant_id, company_id, payment_id)
    REFERENCES payments (tenant_id, company_id, id),
  -- Kunci object dibuat server dari id; klien tidak dapat memilih kunci (10 §2.2).
  CONSTRAINT payment_proofs_object_key_ck CHECK (
    object_key = format('proofs/%s/%s/%s/%s', tenant_id, company_id, payment_id, id)
  ),
  CONSTRAINT payment_proofs_sha256_ck CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT payment_proofs_content_type_ck CHECK (
    content_type IN ('image/jpeg', 'image/png', 'application/pdf')
  ),
  CONSTRAINT payment_proofs_size_ck CHECK (size_bytes BETWEEN 1 AND 5242880),
  CONSTRAINT payment_proofs_uploader_ck CHECK (
    (uploaded_by = 'CUSTOMER' AND uploaded_by_user_id IS NULL)
    OR (uploaded_by = 'USER' AND uploaded_by_user_id IS NOT NULL)
  ),
  CONSTRAINT payment_proofs_status_ck CHECK (status IN ('SUBMITTED', 'ACCEPTED', 'REJECTED')),
  CONSTRAINT payment_proofs_review_ck CHECK (
    (status = 'SUBMITTED' AND reviewed_at IS NULL AND reviewed_by_user_id IS NULL
      AND reject_reason IS NULL)
    OR (status = 'ACCEPTED' AND reviewed_at IS NOT NULL AND reviewed_by_user_id IS NOT NULL
      AND reject_reason IS NULL)
    OR (status = 'REJECTED' AND reviewed_at IS NOT NULL AND reject_reason IS NOT NULL
      AND char_length(btrim(reject_reason)) BETWEEN 3 AND 500
      -- Penolakan tanpa reviewer hanya untuk penolakan sistem (10 §2.2).
      AND (reviewed_by_user_id IS NOT NULL OR reject_reason IN ('ORDER_CANCELLED', 'PAYMENT_CLOSED')))
  ),
  CONSTRAINT payment_proofs_override_ck CHECK (
    duplicate_override_reason IS NULL
    OR (status = 'ACCEPTED' AND char_length(btrim(duplicate_override_reason)) BETWEEN 10 AND 500)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS payment_proofs_one_submitted_uq
  ON payment_proofs (tenant_id, company_id, payment_id) WHERE status = 'SUBMITTED';
CREATE INDEX IF NOT EXISTS payment_proofs_submitted_idx
  ON payment_proofs (tenant_id, company_id, created_at, id) WHERE status = 'SUBMITTED';
CREATE INDEX IF NOT EXISTS payment_proofs_sha256_idx
  ON payment_proofs (tenant_id, company_id, sha256);

-- Maks. 10 bukti per payment (10 §11). Payment dikunci agar dua insert paralel tidak
-- melewati batas.
CREATE OR REPLACE FUNCTION payment_proofs_limit() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  n integer;
BEGIN
  -- Kunci + hitung hanya aman di READ COMMITTED (snapshot baru per statement).
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'payment_proofs: wajib READ COMMITTED'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_proofs_limit';
  END IF;
  PERFORM 1 FROM payments
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.payment_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_proofs: payment tidak ditemukan'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_proofs_limit';
  END IF;
  SELECT count(*) INTO n FROM payment_proofs
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
     AND payment_id = NEW.payment_id;
  IF n >= 10 THEN
    RAISE EXCEPTION 'payment_proofs: maksimal 10 bukti per payment'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_proofs_limit';
  END IF;
  IF NEW.status <> 'SUBMITTED' THEN
    RAISE EXCEPTION 'payment_proofs: bukti baru wajib SUBMITTED'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_proofs_limit';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS payment_proofs_limit ON payment_proofs;
CREATE TRIGGER payment_proofs_limit
  BEFORE INSERT ON payment_proofs
  FOR EACH ROW EXECUTE FUNCTION payment_proofs_limit();

-- Hanya status review yang berubah, sekali, dari SUBMITTED.
CREATE OR REPLACE FUNCTION payment_proofs_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY[
    'status', 'reject_reason', 'reviewed_by_user_id', 'reviewed_at',
    'duplicate_override_reason', 'updated_at'
  ];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment_proofs: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_proofs_immutable';
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'payment_proofs: hanya hasil review yang dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_proofs_immutable';
  END IF;
  IF OLD.status <> 'SUBMITTED' THEN
    RAISE EXCEPTION 'payment_proofs: bukti % sudah direview', OLD.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_proofs_immutable';
  END IF;
  -- Bukti ACCEPTED wajib punya receipt (receipt di-insert lebih dulu, 10 §5 butir 7).
  IF NEW.status = 'ACCEPTED' AND NOT EXISTS (
    SELECT 1 FROM payment_receipts r
     WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id AND r.proof_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'payment_proofs: bukti diterima tanpa receipt'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_proofs_accept_receipt';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS payment_proofs_immutable ON payment_proofs;
CREATE TRIGGER payment_proofs_immutable
  BEFORE UPDATE OR DELETE ON payment_proofs
  FOR EACH ROW EXECUTE FUNCTION payment_proofs_immutable();

-- ---------------------------------------------------------------------------
-- 4. payment_receipts (10 §2.3), append-only
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payment_receipts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  proof_id uuid NOT NULL,
  amount numeric(19, 4) NOT NULL,
  cash_bank_account_id uuid NOT NULL,
  transfer_date date NOT NULL,
  sender_name text NOT NULL,
  checklist jsonb NOT NULL,
  late_payment boolean NOT NULL DEFAULT false,
  journal_entry_id uuid NOT NULL,
  recorded_by_user_id uuid NOT NULL REFERENCES users (id),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_receipts_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT payment_receipts_payment_id_uq UNIQUE (tenant_id, company_id, payment_id, id),
  -- Satu receipt per bukti; bukti wajib milik payment yang sama ([K], 10 §2.3).
  CONSTRAINT payment_receipts_proof_uq UNIQUE (tenant_id, company_id, proof_id),
  CONSTRAINT payment_receipts_payment_fk FOREIGN KEY (tenant_id, company_id, payment_id)
    REFERENCES payments (tenant_id, company_id, id),
  CONSTRAINT payment_receipts_proof_fk FOREIGN KEY (tenant_id, company_id, payment_id, proof_id)
    REFERENCES payment_proofs (tenant_id, company_id, payment_id, id),
  CONSTRAINT payment_receipts_cash_bank_fk FOREIGN KEY (tenant_id, company_id, cash_bank_account_id)
    REFERENCES cash_bank_accounts (tenant_id, company_id, id),
  CONSTRAINT payment_receipts_journal_fk FOREIGN KEY (tenant_id, company_id, journal_entry_id)
    REFERENCES journal_entries (tenant_id, company_id, id),
  CONSTRAINT payment_receipts_journal_uq UNIQUE (tenant_id, company_id, journal_entry_id),
  -- Rupiah bulat, > 0, ≤ 1.000.000.000 (10 §11).
  CONSTRAINT payment_receipts_amount_ck CHECK (
    amount > 0 AND amount <= 1000000000 AND amount = trunc(amount)
  ),
  CONSTRAINT payment_receipts_sender_ck CHECK (char_length(btrim(sender_name)) BETWEEN 1 AND 120),
  CONSTRAINT payment_receipts_checklist_ck CHECK (
    checklist = '{"amount": true, "date": true, "account": true, "sender": true}'::jsonb
  )
);

-- Receipt hanya dari bukti SUBMITTED milik payment UNDER_REVIEW/EXPIRED ([K], 10 §2.3, §5).
CREATE OR REPLACE FUNCTION payment_receipts_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  proof_status text;
  pay_status text;
BEGIN
  SELECT status INTO pay_status FROM payments
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.payment_id
   FOR UPDATE;
  SELECT status INTO proof_status FROM payment_proofs
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.proof_id
     AND payment_id = NEW.payment_id
   FOR UPDATE;
  IF proof_status IS DISTINCT FROM 'SUBMITTED' THEN
    RAISE EXCEPTION 'payment_receipts: bukti wajib SUBMITTED (status %)', proof_status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_receipts_guard';
  END IF;
  IF pay_status IS NULL OR pay_status NOT IN ('UNDER_REVIEW', 'EXPIRED') THEN
    RAISE EXCEPTION 'payment_receipts: payment % tidak menerima receipt', pay_status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_receipts_guard';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS payment_receipts_guard ON payment_receipts;
CREATE TRIGGER payment_receipts_guard
  BEFORE INSERT ON payment_receipts
  FOR EACH ROW EXECUTE FUNCTION payment_receipts_guard();

CREATE OR REPLACE FUNCTION payment_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% bersifat append-only: % ditolak', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_append_only';
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. payment_events (10 §2.4), append-only
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payment_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  event_type text NOT NULL,
  from_status text,
  to_status text,
  review_period_start timestamptz,
  actor_type text NOT NULL,
  actor_id uuid,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_events_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT payment_events_payment_fk FOREIGN KEY (tenant_id, company_id, payment_id)
    REFERENCES payments (tenant_id, company_id, id),
  CONSTRAINT payment_events_type_ck CHECK (event_type IN (
    'PROOF_SUBMITTED', 'PROOF_REJECTED', 'RECEIPT_RECORDED', 'PAID', 'PARTIALLY_RECEIVED',
    'REVIEW_SLA_BREACHED', 'EXPIRED', 'LATE_PAYMENT_RECOVERED', 'LATE_PAYMENT_REFUND',
    'CANCELLED'
  )),
  CONSTRAINT payment_events_actor_ck CHECK (
    (actor_type IN ('USER') AND actor_id IS NOT NULL)
    OR (actor_type IN ('SYSTEM', 'CUSTOMER') AND actor_id IS NULL)
  ),
  CONSTRAINT payment_events_sla_ck CHECK (
    (event_type = 'REVIEW_SLA_BREACHED') = (review_period_start IS NOT NULL)
  ),
  CONSTRAINT payment_events_data_ck CHECK (jsonb_typeof(data) = 'object'),
  CONSTRAINT payment_events_status_ck CHECK (
    (from_status IS NULL OR from_status IN (
      'PENDING', 'UNDER_REVIEW', 'PAID', 'EXPIRED', 'CANCELLED', 'PARTIALLY_REFUNDED', 'REFUNDED'
    ))
    AND (to_status IS NULL OR to_status IN (
      'PENDING', 'UNDER_REVIEW', 'PAID', 'EXPIRED', 'CANCELLED', 'PARTIALLY_REFUNDED', 'REFUNDED'
    ))
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS payment_events_sla_uq
  ON payment_events (tenant_id, company_id, payment_id, review_period_start)
  WHERE event_type = 'REVIEW_SLA_BREACHED';
CREATE INDEX IF NOT EXISTS payment_events_payment_idx
  ON payment_events (tenant_id, company_id, payment_id, occurred_at);

-- ---------------------------------------------------------------------------
-- 6. refunds (10 §2.5, DEC-R1A-26)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS refunds (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  order_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  amount numeric(19, 4) NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'REQUESTED',
  source_receipt_id uuid,
  created_actor_type text NOT NULL,
  created_by_user_id uuid REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT refunds_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT refunds_payment_fk FOREIGN KEY (tenant_id, company_id, payment_id, order_id)
    REFERENCES payments (tenant_id, company_id, id, order_id),
  CONSTRAINT refunds_receipt_fk FOREIGN KEY (tenant_id, company_id, payment_id, source_receipt_id)
    REFERENCES payment_receipts (tenant_id, company_id, payment_id, id),
  CONSTRAINT refunds_amount_ck CHECK (amount > 0 AND amount = trunc(amount)),
  CONSTRAINT refunds_reason_ck CHECK (reason IN (
    'OVERPAYMENT', 'LATE_PAYMENT_UNRESERVABLE', 'LATE_PAYMENT_OUT_OF_WINDOW', 'ORDER_CANCELLED'
  )),
  -- S9 memperluas daftar status.
  CONSTRAINT refunds_status_ck CHECK (status = ANY (ARRAY['REQUESTED']::text[])),
  CONSTRAINT refunds_source_ck CHECK ((reason = 'OVERPAYMENT') = (source_receipt_id IS NOT NULL)),
  CONSTRAINT refunds_actor_ck CHECK (
    (created_actor_type = 'USER' AND created_by_user_id IS NOT NULL)
    OR (created_actor_type IN ('SYSTEM', 'CUSTOMER') AND created_by_user_id IS NULL)
  )
);

-- Refund penutup paling banyak satu per payment (10 §2.5).
CREATE UNIQUE INDEX IF NOT EXISTS refunds_closing_uq
  ON refunds (tenant_id, company_id, payment_id)
  WHERE reason IN ('LATE_PAYMENT_UNRESERVABLE', 'LATE_PAYMENT_OUT_OF_WINDOW', 'ORDER_CANCELLED');
CREATE INDEX IF NOT EXISTS refunds_payment_idx ON refunds (tenant_id, company_id, payment_id);
CREATE UNIQUE INDEX IF NOT EXISTS refunds_overpayment_uq
  ON refunds (tenant_id, company_id, source_receipt_id) WHERE source_receipt_id IS NOT NULL;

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
  -- S9: perluas ke semua refund aktif (bukan hanya REQUESTED) saat status bertambah.
  SELECT coalesce(sum(amount), 0) INTO total FROM refunds
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
     AND payment_id = NEW.payment_id AND status = 'REQUESTED';
  IF total + NEW.amount > received THEN
    RAISE EXCEPTION 'refunds: total refund % melebihi penerimaan %', total + NEW.amount, received
      USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_within_received';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS refunds_within_received ON refunds;
CREATE TRIGGER refunds_within_received
  BEFORE INSERT ON refunds
  FOR EACH ROW EXECUTE FUNCTION refunds_within_received();

-- S5: refund tidak berubah setelah dibuat (S9 mengganti fungsi ini untuk persetujuan).
CREATE OR REPLACE FUNCTION refunds_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'refunds: % ditolak (perubahan refund dibangun di S9)', TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'refunds_immutable';
END;
$$;

DROP TRIGGER IF EXISTS refunds_immutable ON refunds;
CREATE TRIGGER refunds_immutable
  BEFORE UPDATE OR DELETE ON refunds
  FOR EACH ROW EXECUTE FUNCTION refunds_immutable();

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payment_receipts', 'payment_events'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_append_only', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION payment_append_only()',
      t || '_append_only', t
    );
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. Penjaga transisi (10 §2.1, §2.6, [K])
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION payments_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payments: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.company_id <> OLD.company_id
     OR NEW.order_id <> OLD.order_id OR NEW.method <> OLD.method
     OR NEW.amount_due <> OLD.amount_due OR NEW.unique_code_mode <> OLD.unique_code_mode
     OR NEW.unique_code IS DISTINCT FROM OLD.unique_code OR NEW.created_at <> OLD.created_at
     OR NEW.deadline_at <> OLD.deadline_at THEN
    RAISE EXCEPTION 'payments: hanya status dan kolom penerimaan yang dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  -- amount_received selalu = jumlah receipt (receipt di-insert lebih dulu, 10 §5).
  IF NEW.amount_received <> OLD.amount_received AND NEW.amount_received <> (
    SELECT coalesce(sum(r.amount), 0) FROM payment_receipts r
     WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id AND r.payment_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'payments: amount_received wajib sama dengan jumlah receipt'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  -- Waktu review dan transisi hanya berubah bersama status yang sesuai.
  IF NEW.under_review_since IS DISTINCT FROM OLD.under_review_since AND NEW.status = OLD.status THEN
    RAISE EXCEPTION 'payments: under_review_since hanya berubah bersama status'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  IF (NEW.paid_at IS DISTINCT FROM OLD.paid_at AND NEW.status <> 'PAID')
     OR (NEW.expired_at IS DISTINCT FROM OLD.expired_at AND NEW.status <> 'EXPIRED')
     OR (NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at AND NEW.status <> 'CANCELLED')
     OR (NEW.status <> OLD.status AND NEW.status = 'PAID' AND NEW.paid_at IS NOT DISTINCT FROM OLD.paid_at)
     OR (NEW.status <> OLD.status AND NEW.status = 'EXPIRED' AND NEW.expired_at IS NOT DISTINCT FROM OLD.expired_at)
     OR (NEW.status <> OLD.status AND NEW.status = 'CANCELLED' AND NEW.cancelled_at IS NOT DISTINCT FROM OLD.cancelled_at) THEN
    RAISE EXCEPTION 'payments: waktu transisi hanya disetel bersama transisinya'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  IF NEW.under_review_since IS DISTINCT FROM OLD.under_review_since
     AND NEW.under_review_since > now() THEN
    RAISE EXCEPTION 'payments: under_review_since tidak boleh di masa depan'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  IF OLD.partially_received AND NOT NEW.partially_received THEN
    RAISE EXCEPTION 'payments: partially_received tidak dapat dikembalikan ke false'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  IF (OLD.paid_at IS NOT NULL AND NEW.paid_at IS DISTINCT FROM OLD.paid_at)
     OR (OLD.expired_at IS NOT NULL AND NEW.expired_at IS DISTINCT FROM OLD.expired_at)
     OR (OLD.cancelled_at IS NOT NULL AND NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at) THEN
    RAISE EXCEPTION 'payments: waktu transisi hanya disetel sekali'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  RETURN NEW;
END;
$$;

-- 3.1.9.4. EXPIRED → REFUNDED ditambahkan S9 (DEC-R1A-32).
CREATE OR REPLACE FUNCTION payments_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status, NEW.status) IN (
    ('PENDING', 'UNDER_REVIEW'), ('PENDING', 'EXPIRED'), ('PENDING', 'CANCELLED'),
    ('UNDER_REVIEW', 'PENDING'), ('UNDER_REVIEW', 'PAID'),
    ('EXPIRED', 'PAID'),
    ('PAID', 'PARTIALLY_REFUNDED'), ('PAID', 'REFUNDED'), ('PARTIALLY_REFUNDED', 'REFUNDED')
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'payments: transisi % → % ditolak', OLD.status, NEW.status
    USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_transition';
END;
$$;

DROP TRIGGER IF EXISTS payments_transition ON payments;
CREATE TRIGGER payments_transition
  BEFORE UPDATE OF status ON payments
  FOR EACH ROW EXECUTE FUNCTION payments_transition();

-- 10 §2.6. CONFIRMED → IN_FULFILLMENT (S7) dan DRAFT → PLACED | CANCELLED (S5c)
-- ditambahkan migration slice itu.
CREATE OR REPLACE FUNCTION orders_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status, NEW.status) IN (
    ('PLACED', 'CONFIRMED'), ('PLACED', 'EXPIRED'), ('PLACED', 'CANCELLED'),
    ('EXPIRED', 'CONFIRMED'),
    ('CONFIRMED', 'CANCELLED')
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'orders: transisi % → % ditolak', OLD.status, NEW.status
    USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_transition';
END;
$$;

DROP TRIGGER IF EXISTS orders_transition ON orders;
CREATE TRIGGER orders_transition
  BEFORE UPDATE OF status ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_transition();

-- ---------------------------------------------------------------------------
-- 8. scheduled_job_companies() (10 §2.7, DEC-R1A-29)
-- ---------------------------------------------------------------------------
-- Migrator wajib superuser untuk bagian ini (CREATE ROLE, ALTER … OWNER TO); guard di atas
-- menerima BYPASSRLS non-superuser seperti 0015, tetapi deployment memakai superuser.
-- Pemilik: solva_scheduler — NOLOGIN, tanpa BYPASSRLS, hanya SELECT kolom status
-- tenants/companies. Tidak ada role yang menjadi anggota solva_scheduler.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'solva_scheduler') THEN
    CREATE ROLE solva_scheduler NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  ELSE
    ALTER ROLE solva_scheduler NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END;
$$;

GRANT USAGE ON SCHEMA public TO solva_scheduler;
REVOKE ALL ON tenants, companies FROM solva_scheduler;
GRANT SELECT (id, status) ON tenants TO solva_scheduler;
GRANT SELECT (id, tenant_id, status) ON companies TO solva_scheduler;

-- companies memakai RLS FORCE: policy baca khusus role ini (bukan role aplikasi).
DROP POLICY IF EXISTS companies_scheduler_read ON companies;
CREATE POLICY companies_scheduler_read ON companies
  FOR SELECT TO solva_scheduler USING (true);

CREATE OR REPLACE FUNCTION scheduled_job_companies(
  p_after_tenant uuid, p_after_company uuid, p_limit integer
)
RETURNS TABLE (tenant_id uuid, company_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT c.tenant_id, c.id
    FROM companies c
    JOIN tenants t ON t.id = c.tenant_id
   WHERE c.status = 'ACTIVE'
     -- Tenant SUSPENDED (dan PROVISIONING/CLOSED) tidak menjalankan job.
     AND t.status IN ('ACTIVE', 'OFFBOARDING')
     AND (
       p_after_tenant IS NULL
       OR (c.tenant_id, c.id) > (p_after_tenant, coalesce(p_after_company, '00000000-0000-0000-0000-000000000000'::uuid))
     )
   ORDER BY c.tenant_id, c.id
   LIMIT least(greatest(coalesce(p_limit, 100), 1), 500)
$$;

ALTER FUNCTION scheduled_job_companies(uuid, uuid, integer) OWNER TO solva_scheduler;
REVOKE ALL ON FUNCTION scheduled_job_companies(uuid, uuid, integer) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    GRANT EXECUTE ON FUNCTION scheduled_job_companies(uuid, uuid, integer) TO app_rw;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 9. RLS (ADR-0029, WITH CHECK = USING sesuai 0008) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
  tbls text[] := ARRAY['payment_proofs', 'payment_receipts', 'payment_events', 'refunds'];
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
    -- UPDATE per kolom (10 §2.1, §2.2, §2.6); trigger menjaga transisi dan nilai.
    GRANT UPDATE (status, reject_reason, reviewed_by_user_id, reviewed_at,
                  duplicate_override_reason, updated_at)
      ON payment_proofs TO app_rw;
    GRANT UPDATE (status, amount_received, under_review_since, partially_received,
                  paid_at, expired_at, cancelled_at, updated_at)
      ON payments TO app_rw;
    GRANT UPDATE (status, updated_at, access_token_hash) ON orders TO app_rw;
  END IF;
END;
$$;

COMMIT;
