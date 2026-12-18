-- ============================================================================
-- Uji negatif schema lint (R0-07) — L-1..L-9 sesuai KONTRAK 06-checklist-dor.md §5
--
-- Dijalankan pada database sekali-pakai yang sudah menerima migration 0001+0002.
-- Harapan: `schema-lint` keluar exit 1 dan melaporkan aturan yang tepat.
--
-- CATATAN PENTING — kenapa file ini ditulis ulang:
--   Versi sebelumnya menguji arti L-4/L-7 yang BERTABRAKAN dengan kontrak
--   (L-4 = kolom quantity, L-7 = RLS). Fixture yang menguji arti salah akan
--   "lulus" sambil membiarkan cacat nyata lolos. Fixture ini menguji arti
--   kontrak: L-4 = FK terpisah tenant_id → tenants(id); L-7 = UNIQUE
--   (tenant_id, company_id, id).
--
-- Setiap blok memicu SATU aturan. Dijalankan bersama, lint harus melaporkan
-- semuanya sekaligus (bukan berhenti di yang pertama).
-- ============================================================================
\set ON_ERROR_STOP on

-- ---------------------------------------------------------------------------
-- L-1 — tabel bisnis tanpa tenant_id
-- ---------------------------------------------------------------------------
CREATE TABLE bad_no_tenant (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- L-2 — tabel transaksi tanpa company_id
-- ---------------------------------------------------------------------------
CREATE TABLE bad_no_company (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bad_no_company_status_ck CHECK (status IN ('ACTIVE','INACTIVE'))
);

-- ---------------------------------------------------------------------------
-- L-3 — FK non-komposit ke tabel company-scoped
-- ---------------------------------------------------------------------------
CREATE TABLE bad_fk (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bad_fk_status_ck CHECK (status IN ('ACTIVE','INACTIVE')),
  CONSTRAINT bad_fk_storefront_fk FOREIGN KEY (storefront_id) REFERENCES storefronts(id)
);

-- ---------------------------------------------------------------------------
-- L-4 — company_id nullable TANPA FK terpisah tenant_id → tenants(id)
-- Ini bentuk cacat yang dulu tidak pernah diperiksa: FK komposit
-- (tenant_id, company_id) ada, tetapi MATCH SIMPLE membuatnya tidak menegakkan
-- apa pun saat company_id NULL.
-- ---------------------------------------------------------------------------
CREATE TABLE bad_l4 (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bad_l4_status_ck CHECK (status IN ('ACTIVE','INACTIVE')),
  CONSTRAINT bad_l4_company_fk FOREIGN KEY (tenant_id, company_id) REFERENCES companies(tenant_id, id)
);

-- ---------------------------------------------------------------------------
-- L-5 — inventory_cost_balances dengan kolom quantity*
-- ---------------------------------------------------------------------------
-- Sejak 0009 tabel ini ada: fixture menambah kolom quantity ke tabel asli
-- (AT-INV-01: lint gagal bila kolom quantity ditambahkan). Pada DB tanpa 0009
-- tabel dibuat seperti sebelumnya.
DO $$
BEGIN
  IF to_regclass('public.inventory_cost_balances') IS NOT NULL THEN
    ALTER TABLE inventory_cost_balances ADD COLUMN IF NOT EXISTS quantity_cache numeric(20,6);
  ELSE
    CREATE TABLE inventory_cost_balances (
      tenant_id uuid NOT NULL,
      company_id uuid NOT NULL,
      warehouse_id uuid NOT NULL,
      sku_id uuid NOT NULL,
      quantity_on_hand numeric(20,6) NOT NULL DEFAULT 0,
      inventory_value numeric(19,4) NOT NULL DEFAULT 0,
      average_cost numeric(24,8) NOT NULL DEFAULT 0,
      PRIMARY KEY (tenant_id, company_id, warehouse_id, sku_id)
    );
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- L-6 — float untuk uang
-- ---------------------------------------------------------------------------
CREATE TABLE bad_float (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  total_amount double precision NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bad_float_status_ck CHECK (status IN ('ACTIVE','INACTIVE'))
);

-- ---------------------------------------------------------------------------
-- L-7 — tabel company-scoped TANPA UNIQUE (tenant_id, company_id, id)
-- ---------------------------------------------------------------------------
CREATE TABLE bad_l7 (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bad_l7_status_ck CHECK (status IN ('ACTIVE','INACTIVE'))
);

-- ---------------------------------------------------------------------------
-- L-8 — tabel tanpa tenant_id yang TIDAK ada di allowlist eksplisit.
-- Namanya sengaja menyerupai pola platform_* untuk membuktikan allowlist
-- berbasis nama-tabel, bukan pola.
-- ---------------------------------------------------------------------------
CREATE TABLE platform_looking_table (
  id uuid PRIMARY KEY,
  code text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- L-9 — tabel ber-tenant_id tanpa RLS aktif
-- ---------------------------------------------------------------------------
CREATE TABLE bad_no_rls (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bad_no_rls_status_ck CHECK (status IN ('ACTIVE','INACTIVE'))
);

-- ---------------------------------------------------------------------------
-- Mutasi pada tabel NYATA — membuktikan lint membaca katalog, bukan file.
-- ---------------------------------------------------------------------------
-- A-1: cabut trigger append-only dari tabel nyata
DROP TRIGGER audit_logs_append_only ON audit_logs;

-- L-9: matikan RLS pada tabel nyata
ALTER TABLE companies DISABLE ROW LEVEL SECURITY;

-- L-4: cabut FK tenant_id dari tabel nyata (mensimulasikan 0002 tidak diterapkan)
ALTER TABLE module_settings DROP CONSTRAINT module_settings_tenant_id_tenants_id_fk;

-- L-7: cabut UNIQUE komposit dari tabel nyata
ALTER TABLE outbox_events DROP CONSTRAINT outbox_events_tenant_company_id_uq;

-- L-10: cabut NOT NULL created_by dari tabel daftar tertutup
ALTER TABLE companies ALTER COLUMN created_by DROP NOT NULL;

-- S5: fungsi SECURITY DEFINER di luar daftar tertutup, search_path tidak
-- terkunci, EXECUTE untuk PUBLIC (default) — tiga pelanggaran sekaligus.
CREATE FUNCTION rogue_secdef() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;
-- S5: app_rw diberi EXECUTE pada resolver membership (hanya untuk jalur auth).
GRANT EXECUTE ON FUNCTION auth_resolve_staff_memberships(uuid) TO app_rw;
