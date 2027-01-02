-- 0039 — media dan rendition gambar (kontrak R1a 20 §1, S2d PR 1; FR-133).
--
-- 1. media_assets: satu unggahan; asli di bucket privat.
-- 2. media_renditions: WebP/AVIF publik buatan worker (tanpa created_by).
-- 3. product_media: media_asset_id; tepat satu dari object_key (lama) atau media_asset_id.
-- 4. app_rw: UPDATE media_assets hanya kolom pengolahan.
--
-- Tabel konten CMS menyusul di PR 3 (migration tersendiri).
-- Tidak melonggarkan RLS atau FK komposit; tidak menambah SECURITY DEFINER.
-- Idempotent (IF NOT EXISTS / CREATE OR REPLACE).

BEGIN;

CREATE TABLE IF NOT EXISTS media_assets (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  purpose text NOT NULL,
  object_key text NOT NULL,
  content_type text NOT NULL,
  size_bytes integer NOT NULL,
  width integer NOT NULL,
  height integer NOT NULL,
  sha256 char(64) NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  failure_reason text,
  attempts smallint NOT NULL DEFAULT 0,
  claimed_until timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT media_assets_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT media_assets_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT media_assets_purpose_ck CHECK (purpose IN ('PRODUCT', 'CONTENT')),
  CONSTRAINT media_assets_type_ck CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  CONSTRAINT media_assets_size_ck CHECK (size_bytes BETWEEN 1 AND 5242880),
  CONSTRAINT media_assets_dim_ck CHECK (
    width > 0 AND height > 0 AND width::bigint * height::bigint <= 24000000),
  CONSTRAINT media_assets_status_ck CHECK (status IN ('PENDING', 'READY', 'FAILED')),
  CONSTRAINT media_assets_reason_ck CHECK (
    (status = 'FAILED') = (failure_reason IS NOT NULL)
    AND (failure_reason IS NULL
         OR failure_reason IN ('UNREADABLE', 'PROCESSING_FAILED', 'TAKEDOWN')))
);
-- Berkas identik dengan tujuan sama tidak disimpan dua kali; unggahan yang gagal boleh diulang.
CREATE UNIQUE INDEX IF NOT EXISTS media_assets_content_uq
  ON media_assets (tenant_id, company_id, purpose, sha256) WHERE status <> 'FAILED';
CREATE INDEX IF NOT EXISTS media_assets_pending_idx
  ON media_assets (tenant_id, company_id, created_at) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS media_renditions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  format text NOT NULL,
  width integer NOT NULL,
  height integer NOT NULL,
  size_bytes integer NOT NULL,
  object_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  CONSTRAINT media_renditions_uq UNIQUE (tenant_id, company_id, asset_id, format, width),
  CONSTRAINT media_renditions_asset_fk FOREIGN KEY (tenant_id, company_id, asset_id)
    REFERENCES media_assets (tenant_id, company_id, id) ON DELETE CASCADE,
  CONSTRAINT media_renditions_format_ck CHECK (format IN ('webp', 'avif')),
  CONSTRAINT media_renditions_dim_ck CHECK (width > 0 AND height > 0 AND size_bytes > 0),
  -- Kunci publik tidak memuat tenant atau company (kontrak 20 §2.3).
  CONSTRAINT media_renditions_key_ck CHECK (
    object_key = 'media/' || asset_id::text || '/' || width::text || '.' || format)
);

ALTER TABLE product_media ADD COLUMN IF NOT EXISTS media_asset_id uuid;
ALTER TABLE product_media ALTER COLUMN object_key DROP NOT NULL;
ALTER TABLE product_media DROP CONSTRAINT IF EXISTS product_media_source_ck;
ALTER TABLE product_media ADD CONSTRAINT product_media_source_ck
  CHECK (num_nonnulls(object_key, media_asset_id) = 1);
ALTER TABLE product_media DROP CONSTRAINT IF EXISTS product_media_asset_fk;
ALTER TABLE product_media ADD CONSTRAINT product_media_asset_fk
  FOREIGN KEY (tenant_id, company_id, media_asset_id)
  REFERENCES media_assets (tenant_id, company_id, id);
CREATE INDEX IF NOT EXISTS product_media_asset_idx
  ON product_media (tenant_id, company_id, media_asset_id) WHERE media_asset_id IS NOT NULL;

DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
BEGIN
  FOREACH t IN ARRAY ARRAY['media_assets', 'media_renditions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format('CREATE POLICY %I ON %I USING %s WITH CHECK %s', t || '_tenant_isolation', t, pred, pred);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    REVOKE ALL ON TABLE media_assets FROM app_rw;
    GRANT SELECT, INSERT ON media_assets TO app_rw;
    GRANT UPDATE (status, failure_reason, attempts, claimed_until, updated_at)
      ON media_assets TO app_rw;
    REVOKE ALL ON TABLE media_renditions FROM app_rw;
    GRANT SELECT, INSERT, DELETE ON media_renditions TO app_rw;
  END IF;
END;
$$;

COMMIT;
