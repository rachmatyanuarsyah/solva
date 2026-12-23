-- 0018_payment_expiry.sql — R1a slice S5b: expiry, late payment, pembatalan, alert rasio
--
-- Kontrak: docs/contracts/r1a/10-kontrak-pembayaran.md §6. FR-059 (sebagian), FR-060, FR-061,
-- 3.1.3.4, 3.1.8.3. DEC-R1A-32.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. Indeks job: expiry (PENDING lewat batas waktu), penutupan jendela late payment (EXPIRED
--      yang sudah menerima uang), alert rasio (expired_at, placed_at per storefront).
--      CREATE INDEX biasa di dalam transaksi (preseden 0017): menahan SHARE lock pada
--      payments/orders selama build; tabel masih kecil di R1a.
--   2b. Penjaga DB payment tertutup: payment_proofs_limit / payment_receipts_guard menolak
--      bukti/receipt baru bila refund penutup sudah ada.
--   3. scheduled_alert_state (10 §6.4): satu baris per (storefront, jenis alert), dikunci
--      FOR UPDATE agar alert paling banyak satu per 24 jam bergulir.
--   4. RLS FORCE + grant app_rw.
--
-- Tidak ada SECURITY DEFINER/BYPASSRLS baru. Forward-only, idempotent.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0018: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. Indeks job (10 §6.1)
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS payments_pending_deadline_idx
  ON payments (tenant_id, company_id, deadline_at)
  WHERE status = 'PENDING';
-- Penutupan jendela late payment (10 §6.1): hanya payment EXPIRED yang SUDAH menerima uang
-- perlu refund penutup. Payment EXPIRED tanpa penerimaan cukup disapu bila punya bukti
-- SUBMITTED (lewat payment_proofs_submitted_idx, 0017); selebihnya tidak pernah disentuh lagi,
-- jadi sapuan tidak tumbuh mengikuti semua payment EXPIRED.
CREATE INDEX IF NOT EXISTS payments_expired_received_idx
  ON payments (tenant_id, company_id, expired_at)
  WHERE status = 'EXPIRED' AND amount_received > 0;
-- Alert rasio (10 §6.4): pembilang = order yang payment-nya pernah kedaluwarsa di jendela
-- (termasuk yang kemudian pulih lewat late payment; expired_at tetap), penyebut = order
-- ditempatkan di jendela.
CREATE INDEX IF NOT EXISTS payments_expired_at_idx
  ON payments (tenant_id, company_id, expired_at)
  WHERE expired_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_storefront_placed_idx
  ON orders (tenant_id, company_id, storefront_id, placed_at);

-- ---------------------------------------------------------------------------
-- 2b. Payment tertutup di lapisan DB (10 §2.5): bukti dan receipt baru ditolak bila refund
--     penutup sudah ada. Fungsi 0017 diganti utuh (nama constraint tetap).
-- ---------------------------------------------------------------------------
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
  -- Payment tertutup (refund penutup ada, 10 §2.5) tidak menerima bukti lagi.
  IF EXISTS (
    SELECT 1 FROM refunds r
     WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id
       AND r.payment_id = NEW.payment_id
       AND r.reason IN ('LATE_PAYMENT_UNRESERVABLE', 'LATE_PAYMENT_OUT_OF_WINDOW', 'ORDER_CANCELLED')
  ) THEN
    RAISE EXCEPTION 'payment_proofs: payment sudah tertutup'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_proofs_limit';
  END IF;
  RETURN NEW;
END;
$$;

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
  -- Payment tertutup (refund penutup ada, 10 §2.5) tidak menerima receipt lagi.
  IF EXISTS (
    SELECT 1 FROM refunds r
     WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id
       AND r.payment_id = NEW.payment_id
       AND r.reason IN ('LATE_PAYMENT_UNRESERVABLE', 'LATE_PAYMENT_OUT_OF_WINDOW', 'ORDER_CANCELLED')
  ) THEN
    RAISE EXCEPTION 'payment_receipts: payment sudah tertutup'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_receipts_guard';
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. scheduled_alert_state (10 §6.4)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS scheduled_alert_state (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  alert_kind text NOT NULL,
  last_raised_at timestamptz,
  -- Diisi aplikasi (tanpa trigger), seperti last_raised_at.
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT scheduled_alert_state_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT scheduled_alert_state_key_uq UNIQUE (tenant_id, company_id, storefront_id, alert_kind),
  CONSTRAINT scheduled_alert_state_storefront_fk FOREIGN KEY (tenant_id, company_id, storefront_id)
    REFERENCES storefronts (tenant_id, company_id, id),
  CONSTRAINT scheduled_alert_state_kind_ck CHECK (alert_kind IN ('EXPIRED_RATIO_SPIKE'))
);

-- ---------------------------------------------------------------------------
-- 4. RLS (ADR-0029, WITH CHECK = USING sesuai 0008) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
BEGIN
  ALTER TABLE scheduled_alert_state ENABLE ROW LEVEL SECURITY;
  ALTER TABLE scheduled_alert_state FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS scheduled_alert_state_tenant_isolation ON scheduled_alert_state;
  EXECUTE format(
    'CREATE POLICY scheduled_alert_state_tenant_isolation ON scheduled_alert_state USING %s WITH CHECK %s',
    pred, pred
  );
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    REVOKE ALL ON TABLE public.scheduled_alert_state FROM app_rw;
    GRANT SELECT, INSERT ON TABLE public.scheduled_alert_state TO app_rw;
    GRANT UPDATE (last_raised_at, updated_at) ON scheduled_alert_state TO app_rw;
  END IF;
END;
$$;

COMMIT;
