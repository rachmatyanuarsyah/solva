-- 0006_catalog_pricing.sql — R1a slice 1: Katalog & UOM + Pricing
--
-- Kontrak: docs/contracts/r1a/01-erd-katalog-pricing.md (R1a-01).
-- FR-034, FR-035, FR-036, FR-038, FR-040, FR-041 (FR-042 snapshot ada di slice Order).
--
-- Aturan yang ditegakkan di DATABASE (bukan hanya aplikasi):
--   * Semua tabel company-scoped: FK komposit (tenant_id, company_id, …) — ADR-008, L-3.
--   * UNIQUE (tenant_id, company_id, id) di setiap tabel — L-7.
--   * SKU unik per company (FR-035, OD-02); barcode unik per company bila diisi.
--   * Satu base UOM per SKU; konversi pembelian > 0 dan ≠ base UOM, ditegakkan FK +
--     CHECK yang ikut berubah bila base UOM SKU diganti (FR-038).
--   * Media dan varian wajib milik produk yang sama dengan SKU-nya.
--   * Rentang efektif price_list_items tidak tumpang tindih — exclusion constraint (3.1.5.1).
--   * Maksimal satu price list ACTIVE default (channel NULL) dan satu ACTIVE per channel.
--   * Mata uang price list = 'IDR' (base currency v1, companies_currency_ck).
--   * RLS fail-closed (ADR-0029); WITH CHECK juga membatasi company bila konteks
--     company di-set (lebih ketat dari pola 0001) + grant app_rw (B3).
--   * Riwayat harga tidak dapat dihapus lewat CASCADE (INV-P2).
--   * created_by uuid NOT NULL pada tabel daftar tertutup L-10 (perluasan R1a).
--
-- Forward-only, idempotent (IF NOT EXISTS / DROP … IF EXISTS sebelum CREATE).

\set ON_ERROR_STOP on

-- btree_gist dibutuhkan exclusion constraint (uuid =, tstzrange &&).
-- Ekstensi "trusted" sejak PG13: dapat dipasang oleh owner database.
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ---------------------------------------------------------------------------
-- UOM
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS uoms (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uoms_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT uoms_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT uoms_code_uq UNIQUE (tenant_id, company_id, code),
  CONSTRAINT uoms_code_ck CHECK (code ~ '^[A-Z0-9_]{1,16}$'),
  CONSTRAINT uoms_status_ck CHECK (status IN ('ACTIVE', 'INACTIVE'))
);

-- ---------------------------------------------------------------------------
-- Kategori & brand
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS categories (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  parent_id uuid,
  name text NOT NULL,
  slug text NOT NULL,
  description text,
  sort_order integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'ACTIVE',
  deleted_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT categories_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT categories_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT categories_parent_fk FOREIGN KEY (tenant_id, company_id, parent_id)
    REFERENCES categories (tenant_id, company_id, id),
  CONSTRAINT categories_not_self_parent_ck CHECK (parent_id IS NULL OR parent_id <> id),
  CONSTRAINT categories_slug_ck CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  CONSTRAINT categories_status_ck CHECK (status IN ('ACTIVE', 'INACTIVE'))
);
-- Slug unik per company di antara baris yang belum dihapus (SEO 15.1).
CREATE UNIQUE INDEX IF NOT EXISTS categories_slug_uq
  ON categories (tenant_id, company_id, slug) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS brands (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  name text NOT NULL,
  slug text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  deleted_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT brands_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT brands_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT brands_slug_ck CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  CONSTRAINT brands_status_ck CHECK (status IN ('ACTIVE', 'INACTIVE'))
);
CREATE UNIQUE INDEX IF NOT EXISTS brands_slug_uq
  ON brands (tenant_id, company_id, slug) WHERE deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- Produk, varian, SKU
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS products (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  name text NOT NULL,
  slug text NOT NULL,
  description text,
  primary_category_id uuid,
  brand_id uuid,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  seo_title text,
  seo_description text,
  status text NOT NULL DEFAULT 'DRAFT',
  deleted_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT products_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT products_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT products_category_fk FOREIGN KEY (tenant_id, company_id, primary_category_id)
    REFERENCES categories (tenant_id, company_id, id),
  CONSTRAINT products_brand_fk FOREIGN KEY (tenant_id, company_id, brand_id)
    REFERENCES brands (tenant_id, company_id, id),
  CONSTRAINT products_slug_ck CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  CONSTRAINT products_attributes_ck CHECK (jsonb_typeof(attributes) = 'object'),
  CONSTRAINT products_status_ck CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED'))
);
CREATE UNIQUE INDEX IF NOT EXISTS products_slug_uq
  ON products (tenant_id, company_id, slug) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS products_status_idx
  ON products (tenant_id, company_id, status, created_at);

-- Kategori tambahan (many-to-many); kategori utama tetap di products.primary_category_id.
CREATE TABLE IF NOT EXISTS product_categories (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  product_id uuid NOT NULL,
  category_id uuid NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_categories_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT product_categories_uq UNIQUE (tenant_id, company_id, product_id, category_id),
  CONSTRAINT product_categories_product_fk FOREIGN KEY (tenant_id, company_id, product_id)
    REFERENCES products (tenant_id, company_id, id) ON DELETE CASCADE,
  CONSTRAINT product_categories_category_fk FOREIGN KEY (tenant_id, company_id, category_id)
    REFERENCES categories (tenant_id, company_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS product_categories_category_idx
  ON product_categories (tenant_id, company_id, category_id);

CREATE TABLE IF NOT EXISTS product_variants (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  product_id uuid NOT NULL,
  name text NOT NULL,
  option_values jsonb NOT NULL DEFAULT '{}'::jsonb,
  sort_order integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_variants_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT product_variants_product_fk FOREIGN KEY (tenant_id, company_id, product_id)
    REFERENCES products (tenant_id, company_id, id) ON DELETE CASCADE,
  -- FK komposit ke SKU harus bisa memastikan varian milik produk yang sama.
  CONSTRAINT product_variants_product_id_uq UNIQUE (tenant_id, company_id, product_id, id),
  CONSTRAINT product_variants_options_ck CHECK (jsonb_typeof(option_values) = 'object'),
  CONSTRAINT product_variants_status_ck CHECK (status IN ('ACTIVE', 'INACTIVE'))
);

CREATE TABLE IF NOT EXISTS skus (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  product_id uuid NOT NULL,
  variant_id uuid,
  sku_code text NOT NULL,
  name text NOT NULL,
  base_uom_id uuid NOT NULL,
  track_inventory boolean NOT NULL DEFAULT true,
  base_price numeric(19, 4),
  tax_category text NOT NULL DEFAULT 'STANDARD',
  weight_grams numeric(20, 6),
  length_mm numeric(20, 6),
  width_mm numeric(20, 6),
  height_mm numeric(20, 6),
  status text NOT NULL DEFAULT 'ACTIVE',
  deleted_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT skus_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  -- Target FK komposit: media milik produk yang sama; konversi mengikuti base UOM.
  CONSTRAINT skus_product_id_uq UNIQUE (tenant_id, company_id, product_id, id),
  CONSTRAINT skus_base_uom_uq UNIQUE (tenant_id, company_id, id, base_uom_id),
  CONSTRAINT skus_product_fk FOREIGN KEY (tenant_id, company_id, product_id)
    REFERENCES products (tenant_id, company_id, id),
  -- Varian wajib milik produk yang sama dengan SKU.
  CONSTRAINT skus_variant_fk FOREIGN KEY (tenant_id, company_id, product_id, variant_id)
    REFERENCES product_variants (tenant_id, company_id, product_id, id),
  CONSTRAINT skus_base_uom_fk FOREIGN KEY (tenant_id, company_id, base_uom_id)
    REFERENCES uoms (tenant_id, company_id, id),
  -- FR-035 / OD-02: SKU unik per company — termasuk SKU yang dihapus (kode tidak dipakai ulang).
  CONSTRAINT skus_code_uq UNIQUE (tenant_id, company_id, sku_code),
  CONSTRAINT skus_code_ck CHECK (sku_code ~ '^[A-Za-z0-9._-]{1,64}$'),
  CONSTRAINT skus_base_price_ck CHECK (base_price IS NULL OR base_price >= 0),
  CONSTRAINT skus_tax_category_ck CHECK (tax_category IN ('STANDARD', 'EXEMPT')),
  CONSTRAINT skus_dimensions_ck CHECK (
    coalesce(weight_grams, 0) >= 0 AND coalesce(length_mm, 0) >= 0
    AND coalesce(width_mm, 0) >= 0 AND coalesce(height_mm, 0) >= 0
  ),
  CONSTRAINT skus_status_ck CHECK (status IN ('ACTIVE', 'INACTIVE'))
);
CREATE INDEX IF NOT EXISTS skus_product_idx ON skus (tenant_id, company_id, product_id);

-- Barcode: unik per company bila diisi (3.1.4).
CREATE TABLE IF NOT EXISTS sku_barcodes (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  barcode text NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sku_barcodes_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT sku_barcodes_sku_fk FOREIGN KEY (tenant_id, company_id, sku_id)
    REFERENCES skus (tenant_id, company_id, id) ON DELETE CASCADE,
  CONSTRAINT sku_barcodes_uq UNIQUE (tenant_id, company_id, barcode),
  CONSTRAINT sku_barcodes_ck CHECK (barcode ~ '^[A-Za-z0-9-]{4,64}$')
);

-- Konversi UOM pembelian default per SKU (FR-038). Baris PO tetap menyimpan
-- snapshot purchase_uom + conversion_to_base miliknya sendiri.
CREATE TABLE IF NOT EXISTS sku_uom_conversions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  -- Salinan base UOM SKU, dijaga FK ON UPDATE CASCADE: bila base UOM SKU diganti,
  -- kolom ini ikut berubah dan CHECK di bawah menolak konversi ke base UOM sendiri.
  base_uom_id uuid NOT NULL,
  uom_id uuid NOT NULL,
  conversion_to_base numeric(20, 6) NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sku_uom_conversions_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT sku_uom_conversions_sku_fk FOREIGN KEY (tenant_id, company_id, sku_id, base_uom_id)
    REFERENCES skus (tenant_id, company_id, id, base_uom_id) ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT sku_uom_conversions_uom_fk FOREIGN KEY (tenant_id, company_id, uom_id)
    REFERENCES uoms (tenant_id, company_id, id),
  CONSTRAINT sku_uom_conversions_uq UNIQUE (tenant_id, company_id, sku_id, uom_id),
  CONSTRAINT sku_uom_conversions_positive_ck CHECK (conversion_to_base > 0),
  CONSTRAINT sku_uom_conversions_not_base_ck CHECK (uom_id <> base_uom_id)
);

-- Media produk. alt_text wajib (FR-133). Rendisi (WebP/AVIF) milik CMS
-- (media_assets/media_renditions, slice CMS) dan dirujuk lewat object_key.
CREATE TABLE IF NOT EXISTS product_media (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  product_id uuid NOT NULL,
  sku_id uuid,
  object_key text NOT NULL,
  alt_text text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_media_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT product_media_product_fk FOREIGN KEY (tenant_id, company_id, product_id)
    REFERENCES products (tenant_id, company_id, id) ON DELETE CASCADE,
  -- SKU (bila diisi) wajib milik produk yang sama.
  CONSTRAINT product_media_sku_fk FOREIGN KEY (tenant_id, company_id, product_id, sku_id)
    REFERENCES skus (tenant_id, company_id, product_id, id) ON DELETE CASCADE,
  CONSTRAINT product_media_alt_ck CHECK (length(btrim(alt_text)) > 0)
);
CREATE INDEX IF NOT EXISTS product_media_product_idx
  ON product_media (tenant_id, company_id, product_id, sort_order);

-- ---------------------------------------------------------------------------
-- Pricing
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS price_lists (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  channel_id uuid,
  name text NOT NULL,
  currency char(3) NOT NULL DEFAULT 'IDR',
  rounding_rule text NOT NULL DEFAULT 'CEIL_100',
  status text NOT NULL DEFAULT 'DRAFT',
  activated_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT price_lists_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT price_lists_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT price_lists_channel_fk FOREIGN KEY (tenant_id, company_id, channel_id)
    REFERENCES channels (tenant_id, company_id, id),
  CONSTRAINT price_lists_currency_ck CHECK (currency = 'IDR'),
  CONSTRAINT price_lists_rounding_ck CHECK (
    rounding_rule IN ('NONE', 'CEIL_100', 'CEIL_500', 'CEIL_1000', 'CHARM_900')
  ),
  CONSTRAINT price_lists_status_ck CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
  -- DRAFT boleh langsung ARCHIVED tanpa pernah aktif; ACTIVE wajib punya activated_at.
  CONSTRAINT price_lists_activated_ck CHECK (status <> 'ACTIVE' OR activated_at IS NOT NULL)
);
-- Maksimal satu price list ACTIVE default per company, dan satu ACTIVE per channel.
CREATE UNIQUE INDEX IF NOT EXISTS price_lists_active_default_uq
  ON price_lists (tenant_id, company_id) WHERE status = 'ACTIVE' AND channel_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS price_lists_active_channel_uq
  ON price_lists (tenant_id, company_id, channel_id) WHERE status = 'ACTIVE' AND channel_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS price_list_items (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  price_list_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  price numeric(19, 4) NOT NULL,
  min_qty numeric(20, 6) NOT NULL DEFAULT 1,
  effective_from timestamptz NOT NULL,
  effective_until timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT price_list_items_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT price_list_items_list_fk FOREIGN KEY (tenant_id, company_id, price_list_id)
    REFERENCES price_lists (tenant_id, company_id, id) ON DELETE RESTRICT,
  CONSTRAINT price_list_items_sku_fk FOREIGN KEY (tenant_id, company_id, sku_id)
    REFERENCES skus (tenant_id, company_id, id),
  CONSTRAINT price_list_items_price_ck CHECK (price >= 0),
  -- R1a: tier (min_qty > 1) baru R2 (FR-045). Dilonggarkan lewat migration R2.
  CONSTRAINT price_list_items_min_qty_ck CHECK (min_qty = 1),
  CONSTRAINT price_list_items_range_ck CHECK (effective_until IS NULL OR effective_until > effective_from),
  -- 3.1.5.1: rentang efektif (price_list_id, sku_id, min_qty) tidak boleh tumpang tindih.
  CONSTRAINT price_list_items_no_overlap EXCLUDE USING gist (
    tenant_id WITH =, company_id WITH =, price_list_id WITH =, sku_id WITH =, min_qty WITH =,
    tstzrange(effective_from, effective_until, '[)') WITH &&
  )
);
CREATE INDEX IF NOT EXISTS price_list_items_lookup_idx
  ON price_list_items (tenant_id, company_id, price_list_id, sku_id, effective_from);
CREATE INDEX IF NOT EXISTS price_list_items_sku_idx
  ON price_list_items (tenant_id, company_id, sku_id);

-- ---------------------------------------------------------------------------
-- RLS (ADR-0029): pola company-scoped yang sama dengan 0001.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  tbls text[] := ARRAY[
    'uoms', 'categories', 'brands', 'products', 'product_categories',
    'product_variants', 'skus', 'sku_barcodes', 'sku_uom_conversions',
    'product_media', 'price_lists', 'price_list_items'
  ];
BEGIN
  FOREACH t IN ARRAY tbls LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid)) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))',
      t || '_tenant_isolation', t
    );
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO app_rw', t);
    END IF;
  END LOOP;
END;
$$;

-- INV-P2: riwayat harga append-or-close. app_rw tidak boleh menghapus item harga
-- (perubahan = tutup effective_until + item baru). Price list DRAFT yang salah
-- diarsipkan, bukan dihapus.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    REVOKE DELETE ON TABLE public.price_list_items FROM app_rw;
    REVOKE DELETE ON TABLE public.price_lists FROM app_rw;
  END IF;
END;
$$;
