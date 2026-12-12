-- ============================================================================
-- Uji negatif schema lint (R0-07) — setiap tabel di bawah MELANGGAR satu aturan.
-- Dijalankan pada database terpisah (solva_lint) yang sudah berisi migration 0001.
-- Harapan: schema-lint keluar dengan exit 1 dan melaporkan L-1..L-9.
-- ============================================================================
\set ON_ERROR_STOP on

-- L-1: tabel bisnis tanpa tenant_id
CREATE TABLE bad_no_tenant (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- L-2: tabel transaksi tanpa company_id
CREATE TABLE bad_no_company (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bad_no_company_status_ck CHECK (status IN ('ACTIVE','INACTIVE'))
);

-- L-3: FK non-komposit ke tabel company-scoped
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

-- L-4: kolom quantity di inventory_cost_balances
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

-- L-5: float untuk uang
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

-- L-6: tabel append-only tanpa trigger
CREATE TABLE bad_append_only (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bad_append_only_status_ck CHECK (status IN ('ACTIVE','INACTIVE'))
);

-- L-7: tabel tenant-scoped tanpa RLS
CREATE TABLE bad_no_rls (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bad_no_rls_status_ck CHECK (status IN ('ACTIVE','INACTIVE'))
);

-- L-8: kolom status tanpa CHECK
CREATE TABLE bad_status (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- L-9: PK bukan uuid
CREATE TABLE bad_pk (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bad_pk_status_ck CHECK (status IN ('ACTIVE','INACTIVE'))
);

-- L-6: cabut trigger append-only dari tabel nyata
DROP TRIGGER audit_logs_append_only ON audit_logs;

-- L-7: matikan RLS pada tabel nyata
ALTER TABLE companies DISABLE ROW LEVEL SECURITY;
