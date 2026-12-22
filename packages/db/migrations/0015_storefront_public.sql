-- 0015_storefront_public.sql — R1a slice S2a: storefront publik
--
-- Kontrak: docs/contracts/r1a/08-erd-storefront.md §1, §2.
-- FR-021 (sebagian), FR-023 (sebagian), FR-024, FR-131, FR-132. ADR-012, ADR-015, ADR-023.
-- DEC-R1A-17, DEC-R1A-18 (SECURITY DEFINER baru, disetujui pemilik produk 2026-12-22).
--
-- Isi:
--   1. Ekstensi unaccent + pg_trgm, pembungkus IMMUTABLE storefront_unaccent(text).
--   2. products.search_document (FTS simple, bobot A/B/C) + trigger + backfill + index.
--   3. Tabel redirects (milik CMS & SEO) dengan RLS FORCE.
--   4. pricing_sku_has_price(...) — SECURITY INVOKER, paritas dengan resolvePricesInTx.
--   5. resolve_storefront_by_host_v2(text) — resolver dengan status tenant (DEC-R1A-18).
--   6. outbox_pending_tenants(int) — ID tenant dengan event jatuh tempo (DEC-R1A-17).
--
-- Tidak melonggarkan RLS atau FK komposit. resolve_storefront_by_host (0001) tidak diubah.
-- Forward-only, idempotent.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0015: migrator % wajib superuser atau BYPASSRLS (ekstensi + backfill products)',
      current_user;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 1. Ekstensi pencarian (ADR-023)
-- ---------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS unaccent WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

-- unaccent(text) hanya STABLE (bergantung search_path kamus), jadi tidak dapat dipakai di
-- index. Pembungkus menyebut fungsi dan kamus lengkap dengan schema sehingga hasilnya tetap
-- walau search_path berubah (restore, reindex).
CREATE OR REPLACE FUNCTION public.storefront_unaccent(text)
RETURNS text
LANGUAGE sql
IMMUTABLE PARALLEL SAFE STRICT
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT public.unaccent('public.unaccent'::regdictionary, $1)
$$;

-- ---------------------------------------------------------------------------
-- 2. products.search_document (08 §2.1)
-- Kolom turunan: trigger selalu menghitung ulang, termasuk saat search_document ditulis
-- langsung, sehingga app_rw tidak dapat menyisipkan teks pencarian palsu.
-- ---------------------------------------------------------------------------
ALTER TABLE products ADD COLUMN IF NOT EXISTS search_document tsvector;

-- Dokumen pencarian satu produk: nama (A) > kategori utama + brand (B) > deskripsi (C).
-- STABLE karena membaca nama kategori/brand; dipanggil trigger dan backfill, bukan index.
CREATE OR REPLACE FUNCTION public.product_search_document(
  p_tenant_id uuid, p_company_id uuid, p_name text, p_description text,
  p_category_id uuid, p_brand_id uuid
)
RETURNS tsvector
LANGUAGE sql
STABLE PARALLEL SAFE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT
    setweight(to_tsvector('simple', storefront_unaccent(lower(coalesce(p_name, '')))), 'A')
    || setweight(to_tsvector('simple', storefront_unaccent(lower(concat_ws(' ',
         (SELECT c.name FROM categories c
           WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND c.id = p_category_id),
         (SELECT b.name FROM brands b
           WHERE b.tenant_id = p_tenant_id AND b.company_id = p_company_id AND b.id = p_brand_id)
       )))), 'B')
    || setweight(to_tsvector('simple', storefront_unaccent(lower(coalesce(p_description, '')))), 'C')
$$;

CREATE OR REPLACE FUNCTION products_search_document() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  NEW.search_document := product_search_document(
    NEW.tenant_id, NEW.company_id, NEW.name, NEW.description, NEW.primary_category_id, NEW.brand_id);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS products_search_document ON products;
CREATE TRIGGER products_search_document
  BEFORE INSERT OR UPDATE OF name, description, primary_category_id, brand_id, search_document
  ON products
  FOR EACH ROW EXECUTE FUNCTION products_search_document();

-- Ganti nama kategori/brand menyegarkan dokumen produk terkait (company yang sama).
CREATE OR REPLACE FUNCTION categories_refresh_search_document() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  UPDATE products p
     SET search_document = product_search_document(
           p.tenant_id, p.company_id, p.name, p.description, p.primary_category_id, p.brand_id)
   WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id
     AND p.primary_category_id = NEW.id;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION brands_refresh_search_document() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  UPDATE products p
     SET search_document = product_search_document(
           p.tenant_id, p.company_id, p.name, p.description, p.primary_category_id, p.brand_id)
   WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id
     AND p.brand_id = NEW.id;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS categories_refresh_search_document ON categories;
CREATE TRIGGER categories_refresh_search_document
  AFTER UPDATE OF name ON categories
  FOR EACH ROW WHEN (NEW.name IS DISTINCT FROM OLD.name)
  EXECUTE FUNCTION categories_refresh_search_document();

DROP TRIGGER IF EXISTS brands_refresh_search_document ON brands;
CREATE TRIGGER brands_refresh_search_document
  AFTER UPDATE OF name ON brands
  FOR EACH ROW WHEN (NEW.name IS DISTINCT FROM OLD.name)
  EXECUTE FUNCTION brands_refresh_search_document();

-- Backfill (migrator superuser melewati RLS). Hanya baris yang belum terisi: idempotent.
UPDATE products p
   SET search_document = product_search_document(
         p.tenant_id, p.company_id, p.name, p.description, p.primary_category_id, p.brand_id)
 WHERE p.search_document IS NULL;

CREATE INDEX IF NOT EXISTS products_search_document_idx
  ON products USING gin (search_document);
CREATE INDEX IF NOT EXISTS products_name_trgm_idx
  ON products USING gin (storefront_unaccent(lower(name)) gin_trgm_ops);

-- ---------------------------------------------------------------------------
-- 3. redirects (08 §2.2, data-model 9.x) — ditulis port CMS & SEO, bukan trigger
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS redirects (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  from_path text NOT NULL,
  to_path text,
  status_code smallint NOT NULL,
  source text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT redirects_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT redirects_storefront_fk FOREIGN KEY (tenant_id, company_id, storefront_id)
    REFERENCES storefronts (tenant_id, company_id, id) ON DELETE CASCADE,
  CONSTRAINT redirects_from_uq UNIQUE (tenant_id, company_id, storefront_id, from_path),
  -- R1a: hanya path produk/kategori (MANUAL dengan pola lain dibuka di R2, FR-134).
  CONSTRAINT redirects_from_path_ck
    CHECK (from_path ~ '^/(produk|kategori)/[a-z0-9]+(-[a-z0-9]+)*$'),
  CONSTRAINT redirects_to_path_ck
    CHECK (to_path IS NULL OR to_path ~ '^/(produk|kategori)/[a-z0-9]+(-[a-z0-9]+)*$'),
  CONSTRAINT redirects_status_ck CHECK (
    (status_code = 301 AND to_path IS NOT NULL) OR (status_code = 410 AND to_path IS NULL)
  ),
  CONSTRAINT redirects_not_self_ck CHECK (to_path IS DISTINCT FROM from_path),
  CONSTRAINT redirects_source_ck CHECK (source IN ('AUTO_SLUG', 'AUTO_DELETE', 'MANUAL'))
);
-- Perataan rantai mencari baris yang menuju path tertentu.
CREATE INDEX IF NOT EXISTS redirects_to_path_idx
  ON redirects (tenant_id, company_id, storefront_id, to_path) WHERE to_path IS NOT NULL;

DO $$
DECLARE
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
BEGIN
  ALTER TABLE redirects ENABLE ROW LEVEL SECURITY;
  ALTER TABLE redirects FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS redirects_tenant_isolation ON redirects;
  EXECUTE format('CREATE POLICY redirects_tenant_isolation ON redirects USING %s WITH CHECK %s', pred, pred);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.redirects TO app_rw;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. pricing_sku_has_price (08 §1) — milik pricing; SECURITY INVOKER (tunduk RLS pemanggil)
-- ---------------------------------------------------------------------------
-- Sama dengan "sellable" di resolvePricesInTx (pricing.ts): SKU ACTIVE tidak dihapus,
-- produk ACTIVE tidak dihapus, lalu harga dari list channel → list default → base_price.
-- Uji kasus SQL: AT-SF-M4 (0015 test). Uji paritas dengan TS: AT-SF-11 (PR domain S2a).
CREATE OR REPLACE FUNCTION public.pricing_sku_has_price(
  p_tenant_id uuid, p_company_id uuid, p_sku_id uuid, p_channel_id uuid, p_at timestamptz
)
RETURNS boolean
LANGUAGE sql
STABLE PARALLEL SAFE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM skus s
      JOIN products p ON p.tenant_id = s.tenant_id AND p.company_id = s.company_id
                     AND p.id = s.product_id
     WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.id = p_sku_id
       AND s.status = 'ACTIVE' AND s.deleted_at IS NULL
       AND p.status = 'ACTIVE' AND p.deleted_at IS NULL
       AND (
         s.base_price IS NOT NULL
         OR EXISTS (
           SELECT 1
             FROM price_lists l
             JOIN price_list_items i ON i.tenant_id = l.tenant_id AND i.company_id = l.company_id
                                    AND i.price_list_id = l.id
            WHERE l.tenant_id = s.tenant_id AND l.company_id = s.company_id
              AND l.status = 'ACTIVE'
              AND (l.channel_id IS NULL OR (p_channel_id IS NOT NULL AND l.channel_id = p_channel_id))
              AND i.sku_id = s.id AND i.min_qty <= 1
              AND i.effective_from <= p_at
              AND (i.effective_until IS NULL OR i.effective_until > p_at)
         )
       )
  )
$$;

-- ---------------------------------------------------------------------------
-- 5–6. SECURITY DEFINER baru (DEC-R1A-17, DEC-R1A-18) — pola 0001/0007
-- ---------------------------------------------------------------------------
-- Dimiliki solva_resolver (NOLOGIN BYPASSRLS); search_path terkunci dengan pg_temp terakhir;
-- EXECUTE dicabut dari PUBLIC dan hanya diberikan ke app_rw. Daftar tertutup di
-- packages/db/scripts/schema-lint.mjs (S5).

-- 5. Resolver dengan status tenant. Sama dengan resolve_storefront_by_host (0001) kecuali
--    filter tenant: SUSPENDED/OFFBOARDING ikut dikembalikan supaya storefront dapat membalas
--    503 (3.1.3.1). Konteks dari baris storefronts (ADR-012).
CREATE OR REPLACE FUNCTION resolve_storefront_by_host_v2(p_host text)
RETURNS TABLE (
  tenant_id uuid, company_id uuid, storefront_id uuid, channel_id uuid,
  is_primary boolean, tenant_status text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT s.tenant_id, s.company_id, s.id, s.channel_id, d.is_primary, t.status
    FROM storefront_domains d
    JOIN storefronts s ON s.tenant_id = d.tenant_id
                      AND s.company_id = d.company_id
                      AND s.id = d.storefront_id
    JOIN companies c   ON c.tenant_id = s.tenant_id AND c.id = s.company_id
    JOIN tenants t     ON t.id = s.tenant_id
   WHERE d.domain = lower(p_host)
     AND d.status = 'ACTIVE'
     AND s.status = 'ACTIVE'
     AND c.status = 'ACTIVE'
     AND t.status IN ('ACTIVE', 'SUSPENDED', 'OFFBOARDING');
$$;

-- 6. Tenant yang punya event outbox jatuh tempo. Hanya ID tenant; isi event tetap dibaca
--    worker sebagai app_rw dengan app.tenant_id terpasang (RLS aktif). Urut event jatuh
--    tempo tertua per tenant, supaya tenant dengan retry FAILED berulang tidak membuat tenant
--    lain kelaparan saat jumlah tenant > p_limit.
CREATE OR REPLACE FUNCTION outbox_pending_tenants(p_limit integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT o.tenant_id
    FROM outbox_events o
   WHERE o.status IN ('PENDING', 'FAILED')
     AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= now())
   GROUP BY o.tenant_id
   ORDER BY min(coalesce(o.next_attempt_at, o.recorded_at)), o.tenant_id
   LIMIT least(greatest(coalesce(p_limit, 1), 1), 1000);
$$;

-- Owner fungsi butuh SELECT pada yang dibacanya (BYPASSRLS bukan hak tabel). Resolver v2
-- membaca tabel yang sama dengan 0001 (grant 0001 ditegaskan ulang). Outbox: hanya empat
-- kolom yang dipakai fungsi, bukan payload.
GRANT USAGE ON SCHEMA public TO solva_resolver;
GRANT SELECT ON storefront_domains, storefronts, companies, tenants TO solva_resolver;
GRANT SELECT (tenant_id, status, next_attempt_at, recorded_at) ON outbox_events TO solva_resolver;

ALTER FUNCTION resolve_storefront_by_host_v2(text) OWNER TO solva_resolver;
ALTER FUNCTION outbox_pending_tenants(integer) OWNER TO solva_resolver;
REVOKE ALL ON FUNCTION resolve_storefront_by_host_v2(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION outbox_pending_tenants(integer) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    GRANT EXECUTE ON FUNCTION resolve_storefront_by_host_v2(text) TO app_rw;
    GRANT EXECUTE ON FUNCTION outbox_pending_tenants(integer) TO app_rw;
  END IF;
END;
$$;

COMMIT;
