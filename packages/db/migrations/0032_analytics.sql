-- 0032_analytics.sql — R1a slice S11 PR 1: tujuan analytics per storefront dan catatan consent.
--
-- Kontrak: docs/contracts/r1a/17-kontrak-analytics.md §2, §3, §8. FR-139, FR-140, DEC-R1A-125–141.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. analytics_settings: URL kebijakan privasi dan versi daftar penerima per storefront.
--   3. analytics_destinations: GA4/META/TIKTOK, secret terenkripsi, lingkungan.
--   4. consent_notices dan consent_records: bukti persetujuan, append kecuali withdrawn_at.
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
    RAISE EXCEPTION '0032: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 2. analytics_settings (17 §2.1)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS analytics_settings (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  privacy_policy_url text NOT NULL,
  -- Naik bila penerima bertambah atau URL berubah: pengunjung ditanya lagi [K].
  policy_version integer NOT NULL DEFAULT 1,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT analytics_settings_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT analytics_settings_storefront_uq UNIQUE (tenant_id, company_id, storefront_id),
  CONSTRAINT analytics_settings_storefront_fk FOREIGN KEY (tenant_id, company_id, storefront_id)
    REFERENCES storefronts (tenant_id, company_id, id),
  CONSTRAINT analytics_settings_url_ck CHECK (
    privacy_policy_url ~ '^https://[^[:space:]]+$' AND length(privacy_policy_url) <= 500
  ),
  CONSTRAINT analytics_settings_version_ck CHECK (policy_version >= 1)
);

-- Versi tidak pernah turun, dan storefront internal order manual tidak punya tujuan (17 §2.1).
CREATE OR REPLACE FUNCTION analytics_settings_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
       NEW.policy_version < OLD.policy_version
       OR (NEW.id, NEW.tenant_id, NEW.company_id, NEW.storefront_id)
          IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.storefront_id)
     ) THEN
    RAISE EXCEPTION 'analytics_settings: perubahan ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'analytics_settings_guard';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM storefronts s
     WHERE s.tenant_id = NEW.tenant_id AND s.company_id = NEW.company_id
       AND s.id = NEW.storefront_id AND s.kind = 'PUBLIC'
  ) THEN
    RAISE EXCEPTION 'analytics_settings: storefront bukan toko publik'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'analytics_settings_guard';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS analytics_settings_guard ON analytics_settings;
CREATE TRIGGER analytics_settings_guard
  BEFORE INSERT OR UPDATE ON analytics_settings
  FOR EACH ROW EXECUTE FUNCTION analytics_settings_guard();

-- ---------------------------------------------------------------------------
-- 3. analytics_destinations (17 §2.1, §2.2)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS analytics_destinations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  destination text NOT NULL,
  public_id text NOT NULL,
  -- AES-256-GCM dengan INTEGRATION_SECRET_KEY; kunci tidak pernah di database.
  secret_ciphertext bytea,
  secret_nonce bytea,
  secret_auth_tag bytea,
  secret_key_version smallint,
  secret_set_at timestamptz,
  test_event_code text,
  -- Lingkungan yang menyimpan baris ini; proses lingkungan lain mengabaikannya [K].
  environment text NOT NULL,
  browser_enabled boolean NOT NULL DEFAULT false,
  server_enabled boolean NOT NULL DEFAULT false,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT analytics_destinations_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT analytics_destinations_uq UNIQUE (tenant_id, company_id, storefront_id, destination),
  -- Tanpa URL kebijakan privasi tidak ada tujuan (17 §2.1).
  CONSTRAINT analytics_destinations_settings_fk FOREIGN KEY (tenant_id, company_id, storefront_id)
    REFERENCES analytics_settings (tenant_id, company_id, storefront_id),
  CONSTRAINT analytics_destinations_public_id_ck CHECK (
    CASE destination
      WHEN 'GA4' THEN public_id ~ '^G-[A-Z0-9]{4,20}$'
      WHEN 'META' THEN public_id ~ '^[0-9]{5,20}$'
      WHEN 'TIKTOK' THEN public_id ~ '^[A-Z0-9]{10,40}$'
      ELSE false
    END
  ),
  CONSTRAINT analytics_destinations_secret_ck CHECK (
    num_nonnulls(secret_ciphertext, secret_nonce, secret_auth_tag, secret_key_version,
                 secret_set_at) IN (0, 5)
    AND (secret_nonce IS NULL OR octet_length(secret_nonce) = 12)
    AND (secret_auth_tag IS NULL OR octet_length(secret_auth_tag) = 16)
  ),
  CONSTRAINT analytics_destinations_server_ck CHECK (
    NOT server_enabled OR secret_ciphertext IS NOT NULL
  ),
  CONSTRAINT analytics_destinations_environment_ck CHECK (
    environment IN ('production', 'staging', 'development', 'test')
  ),
  -- Di luar production Meta dan TikTok wajib memakai kode uji; di production dilarang [K].
  CONSTRAINT analytics_destinations_test_code_ck CHECK (
    CASE
      WHEN destination = 'GA4' OR environment = 'production' THEN test_event_code IS NULL
      ELSE (test_event_code IS NOT NULL OR NOT (browser_enabled OR server_enabled))
        AND (test_event_code IS NULL OR test_event_code ~ '^[A-Za-z0-9_-]{1,64}$')
    END
  )
);

-- ---------------------------------------------------------------------------
-- 4. consent_notices dan consent_records (17 §3.3)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS consent_notices (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  notice_hash text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT consent_notices_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT consent_notices_hash_uq UNIQUE (tenant_id, company_id, storefront_id, notice_hash),
  CONSTRAINT consent_notices_storefront_fk FOREIGN KEY (tenant_id, company_id, storefront_id)
    REFERENCES storefronts (tenant_id, company_id, id),
  -- Bukti: hash selalu milik teks yang tersimpan [K].
  CONSTRAINT consent_notices_hash_ck CHECK (
    notice_hash = encode(sha256(convert_to(body, 'UTF8')), 'hex') AND length(body) <= 10000
  )
);

CREATE TABLE IF NOT EXISTS consent_records (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  -- Acak, dibuat server; bukan id perangkat, customer, atau order.
  subject_ref uuid NOT NULL,
  categories jsonb NOT NULL,
  recipients text[] NOT NULL,
  policy_version text NOT NULL,
  notice_hash text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  withdrawn_at timestamptz,
  CONSTRAINT consent_records_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT consent_records_notice_fk
    FOREIGN KEY (tenant_id, company_id, storefront_id, notice_hash)
    REFERENCES consent_notices (tenant_id, company_id, storefront_id, notice_hash),
  CONSTRAINT consent_records_categories_ck CHECK (
    coalesce(
      jsonb_typeof(categories) = 'object'
      AND categories - ARRAY['analytics', 'marketing'] = '{}'::jsonb
      AND jsonb_typeof(categories -> 'analytics') = 'boolean'
      AND jsonb_typeof(categories -> 'marketing') = 'boolean',
      false
    )
  ),
  -- Menolak semua = tanpa penerima; menyetujui sesuatu = penerimanya disebut [K].
  CONSTRAINT consent_records_recipients_ck CHECK (
    recipients <@ ARRAY['GA4', 'META', 'TIKTOK']
    AND (cardinality(recipients) > 0)
        = (categories @> '{"analytics": true}' OR categories @> '{"marketing": true}')
  ),
  CONSTRAINT consent_records_version_ck CHECK (policy_version ~ '^[0-9]{1,6}\.[0-9]{1,9}$'),
  CONSTRAINT consent_records_withdrawn_ck CHECK (withdrawn_at >= granted_at)
);
-- Satu pilihan berlaku per subjek [K].
CREATE UNIQUE INDEX IF NOT EXISTS consent_records_current_uq
  ON consent_records (tenant_id, company_id, storefront_id, subject_ref)
  WHERE withdrawn_at IS NULL;
CREATE INDEX IF NOT EXISTS consent_records_time_idx
  ON consent_records (tenant_id, company_id, storefront_id, granted_at DESC);

CREATE OR REPLACE FUNCTION consent_records_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.withdrawn_at IS NULL THEN
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' AND OLD.withdrawn_at IS NULL AND NEW.withdrawn_at IS NOT NULL
        AND (to_jsonb(NEW) - 'withdrawn_at') IS NOT DISTINCT FROM (to_jsonb(OLD) - 'withdrawn_at')
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'consent_records: % ditolak', TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'consent_records_guard';
END;
$$;
DROP TRIGGER IF EXISTS consent_records_guard ON consent_records;
CREATE TRIGGER consent_records_guard
  BEFORE INSERT OR UPDATE OR DELETE ON consent_records
  FOR EACH ROW EXECUTE FUNCTION consent_records_guard();

CREATE OR REPLACE FUNCTION consent_notices_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'consent_notices: % ditolak', TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'consent_notices_guard';
END;
$$;
DROP TRIGGER IF EXISTS consent_notices_guard ON consent_notices;
CREATE TRIGGER consent_notices_guard
  BEFORE UPDATE OR DELETE ON consent_notices
  FOR EACH ROW EXECUTE FUNCTION consent_notices_guard();

-- ---------------------------------------------------------------------------
-- 5. RLS (ADR-0029, WITH CHECK = USING) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
BEGIN
  FOREACH t IN ARRAY ARRAY['analytics_settings', 'analytics_destinations', 'consent_notices',
                           'consent_records'] LOOP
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
    GRANT UPDATE (privacy_policy_url, policy_version, updated_at) ON analytics_settings TO app_rw;
    GRANT UPDATE (public_id, secret_ciphertext, secret_nonce, secret_auth_tag, secret_key_version,
                  secret_set_at, test_event_code, environment, browser_enabled, server_enabled,
                  updated_at) ON analytics_destinations TO app_rw;
    GRANT UPDATE (withdrawn_at) ON consent_records TO app_rw;
  END IF;
END;
$$;

COMMIT;
