-- 0033_order_attributions.sql — R1a slice S11 PR 2b: sumber kunjungan dan persetujuan per order.
--
-- Kontrak: docs/contracts/r1a/17-kontrak-analytics.md §1, §4.3, §5.5. FR-138, FR-139.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. order_attributions: satu baris per order storefront; nilai hanya dapat dikosongkan.
--   3. RLS FORCE + grant app_rw. Tanpa BYPASSRLS atau SECURITY DEFINER baru.
--
-- Forward-only, idempotent.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0033: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 2. order_attributions (17 §4.3)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_attributions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  order_id uuid NOT NULL,
  -- Keadaan consent_records saat checkout; bukan isi cookie [K].
  consent_state jsonb NOT NULL,
  -- NULL bila tidak menyetujui apa pun saat checkout.
  subject_ref uuid,
  -- Ditarik sesudah checkout; persetujuan baru tidak menghidupkan order lama [K].
  analytics_withdrawn_at timestamptz,
  marketing_withdrawn_at timestamptz,
  -- Analytics atau Pemasaran.
  utm_source text,
  utm_medium text,
  utm_campaign text,
  utm_content text,
  utm_term text,
  landing_path text,
  referrer text,
  -- Analytics.
  ga_client_id text,
  ga_session_id text,
  -- Pemasaran.
  gclid text,
  fbclid text,
  ttclid text,
  fbp text,
  fbc text,
  ttp text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT order_attributions_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT order_attributions_order_uq UNIQUE (tenant_id, company_id, order_id),
  CONSTRAINT order_attributions_order_fk FOREIGN KEY (tenant_id, company_id, order_id)
    REFERENCES orders (tenant_id, company_id, id),
  CONSTRAINT order_attributions_storefront_fk FOREIGN KEY (tenant_id, company_id, storefront_id)
    REFERENCES storefronts (tenant_id, company_id, id),
  CONSTRAINT order_attributions_state_ck CHECK (
    coalesce(
      jsonb_typeof(consent_state) = 'object'
      AND consent_state - ARRAY['analytics', 'marketing'] = '{}'::jsonb
      AND jsonb_typeof(consent_state -> 'analytics') = 'boolean'
      AND jsonb_typeof(consent_state -> 'marketing') = 'boolean',
      false
    )
  ),
  CONSTRAINT order_attributions_subject_ck CHECK (
    (subject_ref IS NOT NULL)
      = (consent_state @> '{"analytics": true}' OR consent_state @> '{"marketing": true}')
  ),
  CONSTRAINT order_attributions_withdrawn_ck CHECK (
    (analytics_withdrawn_at IS NULL OR consent_state @> '{"analytics": true}')
    AND (marketing_withdrawn_at IS NULL OR consent_state @> '{"marketing": true}')
  ),
  -- Setiap kolom hanya terisi selama persetujuan kategorinya berlaku [K].
  CONSTRAINT order_attributions_analytics_ck CHECK (
    num_nonnulls(ga_client_id, ga_session_id) = 0
    OR (consent_state @> '{"analytics": true}' AND analytics_withdrawn_at IS NULL)
  ),
  CONSTRAINT order_attributions_marketing_ck CHECK (
    num_nonnulls(gclid, fbclid, ttclid, fbp, fbc, ttp, user_agent) = 0
    OR (consent_state @> '{"marketing": true}' AND marketing_withdrawn_at IS NULL)
  ),
  CONSTRAINT order_attributions_source_ck CHECK (
    num_nonnulls(utm_source, utm_medium, utm_campaign, utm_content, utm_term, landing_path,
                 referrer) = 0
    OR (consent_state @> '{"analytics": true}' AND analytics_withdrawn_at IS NULL)
    OR (consent_state @> '{"marketing": true}' AND marketing_withdrawn_at IS NULL)
  ),
  -- Path pesanan dapat memuat token [K].
  CONSTRAINT order_attributions_path_ck CHECK (
    landing_path IS NULL
    OR (landing_path LIKE '/%' AND landing_path !~* 'pesanan' AND landing_path !~ '[?#]')
  ),
  CONSTRAINT order_attributions_length_ck CHECK (
    greatest(length(utm_source), length(utm_medium), length(utm_campaign), length(utm_content),
             length(utm_term)) <= 150
    AND greatest(length(landing_path), length(referrer)) <= 300
    AND greatest(length(gclid), length(fbclid), length(ttclid), length(fbc)) <= 600
    AND greatest(length(fbp), length(ttp), length(ga_client_id), length(ga_session_id)) <= 100
    AND length(user_agent) <= 1000
  )
);
-- Penarikan mengosongkan semua order milik subjek yang sama (17 §5.5).
CREATE INDEX IF NOT EXISTS order_attributions_subject_idx
  ON order_attributions (tenant_id, company_id, storefront_id, subject_ref)
  WHERE subject_ref IS NOT NULL;

-- Sesudah ditulis: nilai hanya dapat dikosongkan, dan penarikan tidak dapat dibatalkan [K].
CREATE OR REPLACE FUNCTION order_attributions_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  k text;
  was jsonb := to_jsonb(OLD);
  now_ jsonb;
  erasable text[] := ARRAY['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term',
    'landing_path', 'referrer', 'ga_client_id', 'ga_session_id', 'gclid', 'fbclid', 'ttclid', 'fbp',
    'fbc', 'ttp', 'user_agent'];
  once text[] := ARRAY['analytics_withdrawn_at', 'marketing_withdrawn_at'];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    now_ := to_jsonb(NEW);
    FOR k IN SELECT jsonb_object_keys(was) LOOP
      CONTINUE WHEN now_ -> k IS NOT DISTINCT FROM was -> k;
      CONTINUE WHEN k = ANY (erasable) AND now_ -> k = 'null'::jsonb;
      CONTINUE WHEN k = ANY (once) AND was -> k = 'null'::jsonb;
      RAISE EXCEPTION 'order_attributions: perubahan % ditolak', k
        USING ERRCODE = 'check_violation', CONSTRAINT = 'order_attributions_guard';
    END LOOP;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'order_attributions: % ditolak', TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'order_attributions_guard';
END;
$$;
DROP TRIGGER IF EXISTS order_attributions_guard ON order_attributions;
CREATE TRIGGER order_attributions_guard
  BEFORE UPDATE OR DELETE ON order_attributions
  FOR EACH ROW EXECUTE FUNCTION order_attributions_guard();

-- ---------------------------------------------------------------------------
-- 3. RLS (ADR-0029, WITH CHECK = USING) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text := 'order_attributions';
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
BEGIN
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
  EXECUTE format('CREATE POLICY %I ON %I USING %s WITH CHECK %s', t || '_tenant_isolation', t, pred, pred);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    REVOKE ALL ON TABLE public.order_attributions FROM app_rw;
    GRANT SELECT, INSERT ON TABLE public.order_attributions TO app_rw;
    GRANT UPDATE (analytics_withdrawn_at, marketing_withdrawn_at, utm_source, utm_medium,
                  utm_campaign, utm_content, utm_term, landing_path, referrer, ga_client_id,
                  ga_session_id, gclid, fbclid, ttclid, fbp, fbc, ttp, user_agent)
      ON order_attributions TO app_rw;
  END IF;
END;
$$;

COMMIT;
