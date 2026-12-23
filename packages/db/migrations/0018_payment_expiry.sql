-- 0018_payment_expiry.sql — R1a slice S5b: expiry, late payment, pembatalan, alert rasio
--
-- Kontrak: docs/contracts/r1a/10-kontrak-pembayaran.md §6. FR-059 (sebagian), FR-060, FR-061,
-- 3.1.3.4, 3.1.8.3. DEC-R1A-32.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. Indeks payments untuk job expiry (PENDING lewat batas waktu) dan penutupan jendela late
--      payment (EXPIRED belum tertutup).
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
CREATE INDEX IF NOT EXISTS payments_expired_idx
  ON payments (tenant_id, company_id, expired_at)
  WHERE status = 'EXPIRED';
-- Alert rasio (10 §6.4): hitung per storefront per jendela waktu.
CREATE INDEX IF NOT EXISTS orders_storefront_placed_idx
  ON orders (tenant_id, company_id, storefront_id, placed_at);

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
