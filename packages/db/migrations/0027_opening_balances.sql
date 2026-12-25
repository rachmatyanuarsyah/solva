-- 0027_opening_balances.sql — R1a slice S10a: dokumen saldo awal.
--
-- Kontrak: docs/contracts/r1a/14-kontrak-saldo-awal.md §2, §3. FR-121–FR-124, ADR-017,
-- DEC-R1A-77–95, DEF-R1A-116.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. opening_balances dan penjaga transisinya (14 §3.1).
--   3. opening_balance_lines: bentuk per jenis, hanya ditulis saat DRAFT (14 §2, §3.4).
--   4. opening_grni_items (milik Purchasing).
--   5. P-16 di inventory_posting_gl_links.
--   6. RLS FORCE + grant app_rw. Tanpa BYPASSRLS atau SECURITY DEFINER baru.
--
-- Bagian order, payment, dan titipan (14 §2, §4) ada di 0028.
-- Forward-only, idempotent. Tanpa backfill.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0027: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 2. Dokumen
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS opening_balances (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  cut_over_date date NOT NULL,
  status text NOT NULL DEFAULT 'DRAFT',
  validated_by uuid REFERENCES users (id),
  validated_at timestamptz,
  approved_by uuid REFERENCES users (id),
  approved_at timestamptz,
  self_approved boolean NOT NULL DEFAULT false,
  posted_by uuid REFERENCES users (id),
  posted_at timestamptz,
  -- NULL bila dokumen tanpa stok.
  inventory_posting_id uuid,
  -- Jurnal P-16 selain stok; NULL bila dokumen hanya berisi stok.
  journal_entry_id uuid,
  reversed_by uuid REFERENCES users (id),
  reversed_at timestamptz,
  reversal_reason text,
  reversal_posting_id uuid,
  reversal_journal_id uuid,
  cancelled_by uuid REFERENCES users (id),
  cancelled_at timestamptz,
  cancel_reason text,
  -- Pengubah terakhir per bagian: CUT_OVER dan setiap line_type (14 §3.2).
  last_editors jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT opening_balances_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT opening_balances_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id),
  CONSTRAINT opening_balances_posting_fk FOREIGN KEY (tenant_id, company_id, inventory_posting_id)
    REFERENCES inventory_postings (tenant_id, company_id, id),
  CONSTRAINT opening_balances_journal_fk FOREIGN KEY (tenant_id, company_id, journal_entry_id)
    REFERENCES journal_entries (tenant_id, company_id, id),
  CONSTRAINT opening_balances_reversal_posting_fk
    FOREIGN KEY (tenant_id, company_id, reversal_posting_id)
    REFERENCES inventory_postings (tenant_id, company_id, id),
  CONSTRAINT opening_balances_reversal_journal_fk
    FOREIGN KEY (tenant_id, company_id, reversal_journal_id)
    REFERENCES journal_entries (tenant_id, company_id, id),
  CONSTRAINT opening_balances_status_ck CHECK (
    status IN ('DRAFT', 'VALIDATED', 'APPROVED', 'POSTED', 'REVERSED', 'CANCELLED')
  ),
  CONSTRAINT opening_balances_validated_ck CHECK (
    (validated_by IS NULL) = (validated_at IS NULL)
    AND (status <> 'DRAFT' OR validated_by IS NULL)
    AND (status IN ('DRAFT', 'CANCELLED') OR validated_by IS NOT NULL)
  ),
  CONSTRAINT opening_balances_approved_ck CHECK (
    (approved_by IS NULL) = (approved_at IS NULL)
    AND (status NOT IN ('DRAFT', 'VALIDATED') OR approved_by IS NULL)
    AND (status NOT IN ('APPROVED', 'POSTED', 'REVERSED') OR approved_by IS NOT NULL)
    AND (NOT self_approved OR approved_by IS NOT NULL)
    -- Penyetuju bukan pembuat, pemvalidasi, atau pengubah bagian mana pun (14 §3.2, [K]).
    AND (approved_by IS NULL OR self_approved
         OR (approved_by <> validated_by AND approved_by <> created_by
             AND position(approved_by::text IN last_editors::text) = 0))
  ),
  CONSTRAINT opening_balances_posted_ck CHECK (
    (posted_by IS NOT NULL) = (status IN ('POSTED', 'REVERSED'))
    AND (posted_at IS NOT NULL) = (posted_by IS NOT NULL)
    AND (inventory_posting_id IS NOT NULL OR journal_entry_id IS NOT NULL) = (posted_by IS NOT NULL)
  ),
  CONSTRAINT opening_balances_reversed_ck CHECK (
    (status = 'REVERSED') = (reversed_by IS NOT NULL)
    AND (status = 'REVERSED') = (reversed_at IS NOT NULL)
    AND (status = 'REVERSED') = (reversal_reason IS NOT NULL)
    AND (reversal_reason IS NULL OR char_length(btrim(reversal_reason)) BETWEEN 3 AND 500)
    AND (reversal_posting_id IS NOT NULL)
          = (status = 'REVERSED' AND inventory_posting_id IS NOT NULL)
    AND (reversal_journal_id IS NOT NULL)
          = (status = 'REVERSED' AND journal_entry_id IS NOT NULL)
  ),
  CONSTRAINT opening_balances_cancelled_ck CHECK (
    (status = 'CANCELLED') = (cancelled_by IS NOT NULL)
    AND (status = 'CANCELLED') = (cancelled_at IS NOT NULL)
    AND (status = 'CANCELLED') = (cancel_reason IS NOT NULL)
    AND (cancel_reason IS NULL OR char_length(btrim(cancel_reason)) BETWEEN 3 AND 500)
  )
);
-- Satu dokumen terbuka dan satu POSTED per company (14 §2, [K]).
CREATE UNIQUE INDEX IF NOT EXISTS opening_balances_open_uq
  ON opening_balances (tenant_id, company_id) WHERE status IN ('DRAFT', 'VALIDATED', 'APPROVED');
CREATE UNIQUE INDEX IF NOT EXISTS opening_balances_posted_uq
  ON opening_balances (tenant_id, company_id) WHERE status = 'POSTED';

CREATE OR REPLACE FUNCTION opening_balances_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['updated_at'];
  step text;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.status = 'DRAFT' THEN
    RETURN NEW;
  END IF;
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'opening_balances: % ditolak', TG_OP
      USING ERRCODE = 'check_violation', CONSTRAINT = 'opening_balances_guard';
  END IF;
  step := OLD.status || '>' || NEW.status;
  IF step = 'DRAFT>DRAFT' THEN
    mutable := mutable || ARRAY['cut_over_date', 'last_editors'];
  ELSIF step = 'DRAFT>VALIDATED' THEN
    mutable := mutable || ARRAY['status', 'validated_by', 'validated_at'];
  ELSIF step = 'VALIDATED>APPROVED' THEN
    mutable := mutable || ARRAY['status', 'approved_by', 'approved_at', 'self_approved'];
  ELSIF step IN ('VALIDATED>DRAFT', 'APPROVED>DRAFT') THEN
    mutable := mutable || ARRAY['status', 'validated_by', 'validated_at', 'approved_by',
                                'approved_at', 'self_approved'];
  ELSIF step = 'APPROVED>POSTED' THEN
    mutable := mutable || ARRAY['status', 'posted_by', 'posted_at', 'inventory_posting_id',
                                'journal_entry_id'];
  ELSIF step IN ('DRAFT>CANCELLED', 'VALIDATED>CANCELLED', 'APPROVED>CANCELLED') THEN
    mutable := mutable || ARRAY['status', 'cancelled_by', 'cancelled_at', 'cancel_reason'];
  ELSIF step = 'POSTED>REVERSED' THEN
    mutable := mutable || ARRAY['status', 'reversed_by', 'reversed_at', 'reversal_reason',
                                'reversal_posting_id', 'reversal_journal_id'];
  ELSE
    RAISE EXCEPTION 'opening_balances: transisi % ditolak', step
      USING ERRCODE = 'check_violation', CONSTRAINT = 'opening_balances_guard';
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'opening_balances: kolom di luar transisi % tidak dapat diubah', step
      USING ERRCODE = 'check_violation', CONSTRAINT = 'opening_balances_guard';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS opening_balances_guard ON opening_balances;
CREATE TRIGGER opening_balances_guard
  BEFORE INSERT OR UPDATE OR DELETE ON opening_balances
  FOR EACH ROW EXECUTE FUNCTION opening_balances_guard();

-- ---------------------------------------------------------------------------
-- 3. Baris (14 §3.4)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS opening_balance_lines (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  opening_balance_id uuid NOT NULL,
  line_type text NOT NULL,
  -- Nomor baris di berkas impor (judul = 1), atau urutan isian di layar.
  source_row integer NOT NULL,
  warehouse_id uuid,
  location_id uuid,
  sku_id uuid,
  qty numeric(20, 6),
  unit_cost numeric(24, 8),
  supplier_id uuid,
  supplier_type text,
  external_ref text,
  document_date date,
  due_date date,
  order_id uuid,
  account_id uuid,
  cash_bank_account_id uuid,
  amount numeric(19, 4) NOT NULL,
  side text NOT NULL,
  imported_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT opening_balance_lines_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT opening_balance_lines_row_uq
    UNIQUE (tenant_id, company_id, opening_balance_id, line_type, source_row),
  CONSTRAINT opening_balance_lines_document_fk
    FOREIGN KEY (tenant_id, company_id, opening_balance_id)
    REFERENCES opening_balances (tenant_id, company_id, id),
  CONSTRAINT opening_balance_lines_location_fk
    FOREIGN KEY (tenant_id, company_id, warehouse_id, location_id)
    REFERENCES warehouse_locations (tenant_id, company_id, warehouse_id, id),
  CONSTRAINT opening_balance_lines_sku_fk FOREIGN KEY (tenant_id, company_id, sku_id)
    REFERENCES skus (tenant_id, company_id, id),
  CONSTRAINT opening_balance_lines_supplier_fk
    FOREIGN KEY (tenant_id, company_id, supplier_id, supplier_type)
    REFERENCES suppliers (tenant_id, company_id, id, supplier_type),
  CONSTRAINT opening_balance_lines_order_fk FOREIGN KEY (tenant_id, company_id, order_id)
    REFERENCES orders (tenant_id, company_id, id),
  CONSTRAINT opening_balance_lines_account_fk FOREIGN KEY (tenant_id, company_id, account_id)
    REFERENCES accounts (tenant_id, company_id, id),
  CONSTRAINT opening_balance_lines_cash_bank_fk
    FOREIGN KEY (tenant_id, company_id, cash_bank_account_id)
    REFERENCES cash_bank_accounts (tenant_id, company_id, id),
  CONSTRAINT opening_balance_lines_row_ck CHECK (source_row BETWEEN 1 AND 100000),
  CONSTRAINT opening_balance_lines_side_ck CHECK (side IN ('DR', 'CR')),
  CONSTRAINT opening_balance_lines_amount_ck CHECK (
    amount > 0 OR (amount = 0 AND line_type = 'STOCK')
  ),
  CONSTRAINT opening_balance_lines_ref_ck CHECK (
    external_ref IS NULL
    OR (external_ref = btrim(external_ref) AND char_length(external_ref) BETWEEN 1 AND 60)
  ),
  -- Kolom wajib per jenis terisi, kolom lain NULL ([K]).
  CONSTRAINT opening_balance_lines_shape_ck CHECK (
    CASE line_type
      WHEN 'STOCK' THEN
        num_nonnulls(warehouse_id, location_id, sku_id, qty, unit_cost) = 5
        AND num_nonnulls(supplier_id, supplier_type, external_ref, document_date, due_date,
                         order_id, account_id, cash_bank_account_id) = 0
        AND side = 'DR' AND qty > 0 AND unit_cost >= 0 AND amount = round(qty * unit_cost, 4)
      WHEN 'AP_OPEN' THEN
        num_nonnulls(supplier_id, supplier_type, external_ref, document_date, due_date) = 5
        AND num_nonnulls(warehouse_id, location_id, sku_id, qty, unit_cost, order_id, account_id,
                         cash_bank_account_id) = 0
        AND side = 'CR' AND due_date >= document_date
      WHEN 'GRNI_OPEN' THEN
        num_nonnulls(supplier_id, supplier_type, external_ref) = 3
        AND num_nonnulls(warehouse_id, location_id, sku_id, qty, unit_cost, document_date, due_date,
                         order_id, account_id, cash_bank_account_id) = 0
        AND side = 'CR' AND supplier_type = 'GOODS'
      WHEN 'CUSTOMER_DEPOSIT' THEN
        order_id IS NOT NULL
        AND num_nonnulls(warehouse_id, location_id, sku_id, qty, unit_cost, supplier_id,
                         supplier_type, external_ref, document_date, due_date, account_id,
                         cash_bank_account_id) = 0
        AND side = 'CR'
      WHEN 'CASH_BANK' THEN
        cash_bank_account_id IS NOT NULL
        AND num_nonnulls(warehouse_id, location_id, sku_id, qty, unit_cost, supplier_id,
                         supplier_type, external_ref, document_date, due_date, order_id,
                         account_id) = 0
      WHEN 'OTHER' THEN
        account_id IS NOT NULL
        AND num_nonnulls(warehouse_id, location_id, sku_id, qty, unit_cost, supplier_id,
                         supplier_type, external_ref, document_date, due_date, order_id,
                         cash_bank_account_id) = 0
      ELSE false
    END
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS opening_balance_lines_stock_uq
  ON opening_balance_lines (tenant_id, company_id, opening_balance_id, warehouse_id, location_id, sku_id)
  WHERE line_type = 'STOCK';
CREATE UNIQUE INDEX IF NOT EXISTS opening_balance_lines_supplier_uq
  ON opening_balance_lines (tenant_id, company_id, opening_balance_id, line_type, supplier_id,
                            lower(external_ref))
  WHERE line_type IN ('AP_OPEN', 'GRNI_OPEN');
CREATE UNIQUE INDEX IF NOT EXISTS opening_balance_lines_single_uq
  ON opening_balance_lines (tenant_id, company_id, opening_balance_id, line_type,
                            coalesce(order_id, account_id, cash_bank_account_id))
  WHERE line_type IN ('CUSTOMER_DEPOSIT', 'CASH_BANK', 'OTHER');

-- Isi hanya berubah saat DRAFT, dengan hapus dan tulis ulang (14 §2, [K]).
CREATE OR REPLACE FUNCTION opening_balance_lines_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r opening_balance_lines;
  st text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    r := OLD;
  ELSE
    r := NEW;
  END IF;
  SELECT status INTO st FROM opening_balances
   WHERE tenant_id = r.tenant_id AND company_id = r.company_id AND id = r.opening_balance_id
   FOR UPDATE;
  IF TG_OP = 'UPDATE' OR st IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'opening_balance_lines: isi hanya berubah saat dokumen DRAFT'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'opening_balance_lines_guard';
  END IF;
  RETURN r;
END;
$$;
DROP TRIGGER IF EXISTS opening_balance_lines_guard ON opening_balance_lines;
CREATE TRIGGER opening_balance_lines_guard
  BEFORE INSERT OR UPDATE OR DELETE ON opening_balance_lines
  FOR EACH ROW EXECUTE FUNCTION opening_balance_lines_guard();

-- ---------------------------------------------------------------------------
-- 4. GRNI saldo awal (Purchasing); ditutup bill barang di R1b
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS opening_grni_items (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  opening_balance_id uuid NOT NULL,
  supplier_id uuid NOT NULL,
  supplier_type text NOT NULL DEFAULT 'GOODS',
  reference text NOT NULL,
  document_date date NOT NULL,
  value numeric(19, 4) NOT NULL,
  reversed_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT opening_grni_items_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT opening_grni_items_document_fk
    FOREIGN KEY (tenant_id, company_id, opening_balance_id)
    REFERENCES opening_balances (tenant_id, company_id, id),
  CONSTRAINT opening_grni_items_supplier_fk
    FOREIGN KEY (tenant_id, company_id, supplier_id, supplier_type)
    REFERENCES suppliers (tenant_id, company_id, id, supplier_type),
  CONSTRAINT opening_grni_items_type_ck CHECK (supplier_type = 'GOODS'),
  CONSTRAINT opening_grni_items_value_ck CHECK (value > 0),
  CONSTRAINT opening_grni_items_reference_ck CHECK (
    reference = btrim(reference) AND char_length(reference) BETWEEN 1 AND 60
  )
);
CREATE INDEX IF NOT EXISTS opening_grni_items_open_idx
  ON opening_grni_items (tenant_id, company_id, document_date, id) WHERE reversed_at IS NULL;

CREATE OR REPLACE FUNCTION opening_grni_items_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.reversed_at IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.reversed_at IS NULL AND NEW.reversed_at IS NOT NULL
     AND (to_jsonb(NEW) - 'reversed_at') IS NOT DISTINCT FROM (to_jsonb(OLD) - 'reversed_at') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'opening_grni_items: % ditolak', TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'opening_grni_items_guard';
END;
$$;
DROP TRIGGER IF EXISTS opening_grni_items_guard ON opening_grni_items;
CREATE TRIGGER opening_grni_items_guard
  BEFORE INSERT OR UPDATE OR DELETE ON opening_grni_items
  FOR EACH ROW EXECUTE FUNCTION opening_grni_items_guard();

-- ---------------------------------------------------------------------------
-- 5. P-16 di inventory_posting_gl_links (14 §5)
-- ---------------------------------------------------------------------------
ALTER TABLE inventory_posting_gl_links
  DROP CONSTRAINT IF EXISTS inventory_posting_gl_links_purpose_ck;
ALTER TABLE inventory_posting_gl_links ADD CONSTRAINT inventory_posting_gl_links_purpose_ck
  CHECK (posting_purpose IN ('P-03', 'P-08', 'P-12', 'P-13', 'P-16'));

-- ---------------------------------------------------------------------------
-- 6. RLS (ADR-0029, WITH CHECK = USING) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
  tbls text[] := ARRAY['opening_balances', 'opening_balance_lines', 'opening_grni_items'];
BEGIN
  FOREACH t IN ARRAY tbls LOOP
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
    GRANT UPDATE (cut_over_date, last_editors, status, validated_by, validated_at, approved_by, approved_at,
                  self_approved, posted_by, posted_at, inventory_posting_id, journal_entry_id,
                  reversed_by, reversed_at, reversal_reason, reversal_posting_id,
                  reversal_journal_id, cancelled_by, cancelled_at, cancel_reason, updated_at)
      ON opening_balances TO app_rw;
    GRANT DELETE ON opening_balance_lines TO app_rw;
    GRANT UPDATE (reversed_at) ON opening_grni_items TO app_rw;
  END IF;
END;
$$;

COMMIT;
