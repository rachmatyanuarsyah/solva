-- 0034_analytics_deliveries.sql — R1a slice S11 PR 3: pengiriman purchase/refund dari server.
--
-- Kontrak: docs/contracts/r1a/17-kontrak-analytics.md §5. FR-137.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. analytics_destinations: kesehatan tujuan (jeda dan token bermasalah).
--   3. analytics_deliveries: satu baris per event per tujuan; payload tidak disimpan.
--   4. order_attributions: indeks penghapusan identitas 180 hari.
--   5. RLS FORCE + grant app_rw. Tanpa BYPASSRLS atau SECURITY DEFINER baru.
--
-- Forward-only, idempotent.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0034: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 2. Kesehatan tujuan (17 §5.1)
-- ---------------------------------------------------------------------------
ALTER TABLE analytics_destinations
  ADD COLUMN IF NOT EXISTS consecutive_failures integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS paused_until timestamptz,
  ADD COLUMN IF NOT EXISTS problem text;
ALTER TABLE analytics_destinations
  DROP CONSTRAINT IF EXISTS analytics_destinations_problem_ck,
  ADD CONSTRAINT analytics_destinations_problem_ck CHECK (
    problem IN ('TOKEN_REJECTED', 'SECRET_UNUSABLE')
  );

-- ---------------------------------------------------------------------------
-- 3. analytics_deliveries (17 §5.1)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS analytics_deliveries (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  order_id uuid NOT NULL,
  refund_id uuid,
  event_name text NOT NULL,
  event_id text NOT NULL,
  destination text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  skip_reason text,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Kode saja: teks platform dapat memuat isi permintaan [K].
  last_error text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT analytics_deliveries_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  -- Satu kali per tujuan, walau event diulang [K].
  CONSTRAINT analytics_deliveries_event_uq UNIQUE (tenant_id, company_id, event_id, destination),
  CONSTRAINT analytics_deliveries_order_fk FOREIGN KEY (tenant_id, company_id, order_id)
    REFERENCES orders (tenant_id, company_id, id),
  CONSTRAINT analytics_deliveries_refund_fk FOREIGN KEY (tenant_id, company_id, refund_id, order_id)
    REFERENCES refunds (tenant_id, company_id, id, order_id),
  CONSTRAINT analytics_deliveries_destination_fk
    FOREIGN KEY (tenant_id, company_id, storefront_id, destination)
    REFERENCES analytics_destinations (tenant_id, company_id, storefront_id, destination),
  CONSTRAINT analytics_deliveries_event_ck CHECK (
    CASE event_name
      WHEN 'purchase' THEN refund_id IS NULL AND event_id ~ '^purchase:SO-[0-9]{4}-[0-9]{6,}$'
      WHEN 'refund' THEN refund_id IS NOT NULL AND destination = 'GA4'
        AND event_id = 'refund:' || refund_id::text
      ELSE false
    END
  ),
  CONSTRAINT analytics_deliveries_status_ck CHECK (
    status IN ('PENDING', 'SENT', 'SKIPPED', 'FAILED')
    AND (status = 'SENT') = (sent_at IS NOT NULL)
    AND (status = 'SKIPPED') = (skip_reason IS NOT NULL)
    AND (status <> 'FAILED' OR last_error IS NOT NULL)
  ),
  CONSTRAINT analytics_deliveries_reason_ck CHECK (
    skip_reason IN ('NO_CONSENT', 'WITHDRAWN', 'NO_IDENTIFIER', 'EXPIRED', 'NOT_APPLICABLE',
                    'DISABLED', 'WRONG_ENVIRONMENT')
  ),
  CONSTRAINT analytics_deliveries_attempts_ck CHECK (attempts BETWEEN 0 AND 6),
  CONSTRAINT analytics_deliveries_error_ck CHECK (last_error ~ '^[A-Z0-9_]{1,64}$')
);
CREATE INDEX IF NOT EXISTS analytics_deliveries_due_idx
  ON analytics_deliveries (tenant_id, company_id, next_attempt_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS analytics_deliveries_order_idx
  ON analytics_deliveries (tenant_id, company_id, order_id);
CREATE INDEX IF NOT EXISTS analytics_deliveries_created_idx
  ON analytics_deliveries (tenant_id, company_id, created_at DESC);

CREATE OR REPLACE FUNCTION analytics_deliveries_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['status', 'skip_reason', 'attempts', 'next_attempt_at', 'last_error',
                          'sent_at', 'updated_at'];
  reopened boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'analytics_deliveries: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'analytics_deliveries_guard';
  END IF;
  -- Dibuka lagi: ulang manual, atau refund yang dilewati karena pembeliannya gagal (17 §5.4).
  reopened := NEW.status = 'PENDING' AND (
    OLD.status = 'FAILED'
    OR (OLD.status = 'SKIPPED' AND OLD.skip_reason = 'NOT_APPLICABLE' AND OLD.event_name = 'refund')
  );
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable)
     -- SENT dan SKIPPED lain final [K].
     OR (OLD.status <> 'PENDING' AND NOT reopened)
     OR (NEW.attempts < OLD.attempts AND NOT reopened)
  THEN
    RAISE EXCEPTION 'analytics_deliveries: perubahan % → % ditolak', OLD.status, NEW.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'analytics_deliveries_guard';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS analytics_deliveries_guard ON analytics_deliveries;
CREATE TRIGGER analytics_deliveries_guard
  BEFORE UPDATE OR DELETE ON analytics_deliveries
  FOR EACH ROW EXECUTE FUNCTION analytics_deliveries_guard();

-- ---------------------------------------------------------------------------
-- 4. Penghapusan identitas 180 hari (17 §5.5)
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS order_attributions_identity_idx
  ON order_attributions (tenant_id, company_id, created_at)
  WHERE num_nonnulls(ga_client_id, ga_session_id, gclid, fbclid, ttclid, fbp, fbc, ttp,
                     user_agent) > 0;

-- ---------------------------------------------------------------------------
-- 5. RLS (ADR-0029, WITH CHECK = USING) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text := 'analytics_deliveries';
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
BEGIN
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
  EXECUTE format('CREATE POLICY %I ON %I USING %s WITH CHECK %s', t || '_tenant_isolation', t, pred, pred);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    REVOKE ALL ON TABLE public.analytics_deliveries FROM app_rw;
    GRANT SELECT, INSERT ON TABLE public.analytics_deliveries TO app_rw;
    GRANT UPDATE (status, skip_reason, attempts, next_attempt_at, last_error, sent_at, updated_at)
      ON analytics_deliveries TO app_rw;
    GRANT UPDATE (consecutive_failures, paused_until, problem) ON analytics_destinations TO app_rw;
  END IF;
END;
$$;

COMMIT;
