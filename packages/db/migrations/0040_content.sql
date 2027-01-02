-- 0040 — konten CMS dan pengaturan SEO (kontrak R1a 20 §1, S2d PR 3; FR-130, FR-132).
--
-- 1. content_items: halaman dan artikel per storefront; slug dan peran terbit.
-- 2. content_revisions: isi yang tidak diubah sesudah dibuat.
-- 3. storefront_seo_settings: satu baris per storefront.
-- 4. redirects: path /blog/{slug} dan /halaman/{slug} ikut sah; content_item_id.
--
-- Tidak melonggarkan RLS atau FK komposit; tidak menambah SECURITY DEFINER.
-- Idempotent (IF NOT EXISTS / DROP ... IF EXISTS).

BEGIN;

CREATE TABLE IF NOT EXISTS content_items (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  kind text NOT NULL,
  status text NOT NULL DEFAULT 'DRAFT',
  -- Salinan dari revisi terbit: alamat publik hanya berubah lewat penerbitan.
  slug text,
  page_role text,
  draft_revision_id uuid,
  published_revision_id uuid,
  first_published_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT content_items_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT content_items_storefront_fk FOREIGN KEY (tenant_id, company_id, storefront_id)
    REFERENCES storefronts (tenant_id, company_id, id) ON DELETE CASCADE,
  CONSTRAINT content_items_kind_ck CHECK (kind IN ('PAGE', 'ARTICLE')),
  CONSTRAINT content_items_status_ck CHECK (status IN ('DRAFT', 'PUBLISHED', 'ARCHIVED')),
  CONSTRAINT content_items_role_ck CHECK (
    page_role IS NULL OR (kind = 'PAGE' AND page_role IN ('PRIVACY', 'RETURN', 'SHIPPING'))),
  CONSTRAINT content_items_slug_ck CHECK (slug IS NULL OR slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  CONSTRAINT content_items_published_ck CHECK (
    status = 'DRAFT'
    OR (published_revision_id IS NOT NULL AND slug IS NOT NULL AND first_published_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS content_items_slug_uq
  ON content_items (tenant_id, company_id, storefront_id, slug) WHERE status = 'PUBLISHED';
CREATE UNIQUE INDEX IF NOT EXISTS content_items_role_uq
  ON content_items (tenant_id, company_id, storefront_id, page_role)
  WHERE status = 'PUBLISHED' AND page_role IS NOT NULL;

CREATE TABLE IF NOT EXISTS content_revisions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  content_item_id uuid NOT NULL,
  slug text NOT NULL,
  page_role text,
  title text NOT NULL,
  summary text,
  body text NOT NULL,
  category_label text,
  author_name text,
  seo_title text,
  seo_description text,
  cover_asset_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT content_revisions_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT content_revisions_item_id_uq UNIQUE (tenant_id, company_id, content_item_id, id),
  CONSTRAINT content_revisions_item_fk FOREIGN KEY (tenant_id, company_id, content_item_id)
    REFERENCES content_items (tenant_id, company_id, id) ON DELETE CASCADE,
  CONSTRAINT content_revisions_cover_fk FOREIGN KEY (tenant_id, company_id, cover_asset_id)
    REFERENCES media_assets (tenant_id, company_id, id),
  CONSTRAINT content_revisions_role_ck CHECK (
    page_role IS NULL OR page_role IN ('PRIVACY', 'RETURN', 'SHIPPING')),
  CONSTRAINT content_revisions_slug_ck CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$')
);

-- Item hanya boleh menunjuk revisinya sendiri.
ALTER TABLE content_items DROP CONSTRAINT IF EXISTS content_items_draft_fk;
ALTER TABLE content_items ADD CONSTRAINT content_items_draft_fk
  FOREIGN KEY (tenant_id, company_id, id, draft_revision_id)
  REFERENCES content_revisions (tenant_id, company_id, content_item_id, id);
ALTER TABLE content_items DROP CONSTRAINT IF EXISTS content_items_revision_fk;
ALTER TABLE content_items ADD CONSTRAINT content_items_revision_fk
  FOREIGN KEY (tenant_id, company_id, id, published_revision_id)
  REFERENCES content_revisions (tenant_id, company_id, content_item_id, id);

CREATE TABLE IF NOT EXISTS storefront_seo_settings (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  home_title text,
  home_description text,
  block_ai_crawlers boolean NOT NULL DEFAULT false,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT storefront_seo_settings_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT storefront_seo_settings_storefront_uq UNIQUE (tenant_id, company_id, storefront_id),
  CONSTRAINT storefront_seo_settings_storefront_fk
    FOREIGN KEY (tenant_id, company_id, storefront_id)
    REFERENCES storefronts (tenant_id, company_id, id) ON DELETE CASCADE
);

ALTER TABLE redirects DROP CONSTRAINT IF EXISTS redirects_from_path_ck;
ALTER TABLE redirects ADD CONSTRAINT redirects_from_path_ck
  CHECK (from_path ~ '^/(produk|kategori|blog|halaman)/[a-z0-9]+(-[a-z0-9]+)*$');
ALTER TABLE redirects DROP CONSTRAINT IF EXISTS redirects_to_path_ck;
ALTER TABLE redirects ADD CONSTRAINT redirects_to_path_ck
  CHECK (to_path IS NULL OR to_path ~ '^/(produk|kategori|blog|halaman)/[a-z0-9]+(-[a-z0-9]+)*$');

-- Redirect konten mencatat pemiliknya, supaya penerbitan ulang tidak membelokkan alamat yang
-- sesudahnya dipakai konten lain.
ALTER TABLE redirects ADD COLUMN IF NOT EXISTS content_item_id uuid;
ALTER TABLE redirects DROP CONSTRAINT IF EXISTS redirects_content_fk;
ALTER TABLE redirects ADD CONSTRAINT redirects_content_fk
  FOREIGN KEY (tenant_id, company_id, content_item_id)
  REFERENCES content_items (tenant_id, company_id, id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS redirects_content_idx
  ON redirects (tenant_id, company_id, content_item_id) WHERE content_item_id IS NOT NULL;

DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
BEGIN
  FOREACH t IN ARRAY ARRAY['content_items', 'content_revisions', 'storefront_seo_settings'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format('CREATE POLICY %I ON %I USING %s WITH CHECK %s', t || '_tenant_isolation', t, pred, pred);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    REVOKE ALL ON TABLE content_items FROM app_rw;
    GRANT SELECT, INSERT ON content_items TO app_rw;
    GRANT UPDATE (status, slug, page_role, draft_revision_id, published_revision_id,
      first_published_at, updated_at) ON content_items TO app_rw;
    -- Revisi tidak diubah atau dihapus.
    REVOKE ALL ON TABLE content_revisions FROM app_rw;
    GRANT SELECT, INSERT ON content_revisions TO app_rw;
    REVOKE ALL ON TABLE storefront_seo_settings FROM app_rw;
    GRANT SELECT, INSERT ON storefront_seo_settings TO app_rw;
    GRANT UPDATE (home_title, home_description, block_ai_crawlers, updated_at)
      ON storefront_seo_settings TO app_rw;
  END IF;
END;
$$;

COMMIT;
