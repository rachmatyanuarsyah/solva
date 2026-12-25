-- 0025_purchasing.sql — R1a slice S8a: supplier, PO, penerimaan barang.
--
-- Kontrak: docs/contracts/r1a/13-kontrak-purchasing.md §2.1, §3.1, §5. FR-098, FR-099,
-- DEC-R1A-62–71, DEF-R1A-103–115.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. suppliers dan supplier_bank_accounts (append-only).
--   3. purchase_orders, purchase_order_lines, dan penjaganya (13 §3.1).
--   4. goods_receipts, goods_receipt_lines, dan penjaganya (13 §5).
--   5. Qty diterima, status PO, dan total penerimaan konsisten (13 §2.1).
--   6. inventory_posting_gl_links_purpose_ck + P-08.
--   7. RLS FORCE + grant app_rw. Tanpa BYPASSRLS atau SECURITY DEFINER baru.
--
-- Forward-only, idempotent. Tanpa backfill.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0025: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 2. Supplier
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS suppliers (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  supplier_type text NOT NULL,
  name text NOT NULL,
  contact_name text,
  phone text,
  email text,
  address text,
  tax_id text,
  payment_term_days integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT suppliers_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  -- Target FK PO dan bill: tipe ikut kunci, sehingga PO ke kurir ditolak.
  CONSTRAINT suppliers_type_id_uq UNIQUE (tenant_id, company_id, id, supplier_type),
  CONSTRAINT suppliers_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id),
  CONSTRAINT suppliers_type_ck CHECK (supplier_type IN ('GOODS', 'COURIER')),
  CONSTRAINT suppliers_name_ck CHECK (
    name = btrim(name) AND char_length(name) BETWEEN 2 AND 120
  ),
  CONSTRAINT suppliers_text_ck CHECK (
    (contact_name IS NULL OR char_length(contact_name) BETWEEN 1 AND 120)
    AND (phone IS NULL OR char_length(phone) BETWEEN 3 AND 30)
    AND (email IS NULL OR char_length(email) BETWEEN 3 AND 254)
    AND (address IS NULL OR char_length(address) BETWEEN 1 AND 500)
    AND (tax_id IS NULL OR char_length(tax_id) BETWEEN 1 AND 32)
  ),
  CONSTRAINT suppliers_term_ck CHECK (payment_term_days BETWEEN 0 AND 365),
  CONSTRAINT suppliers_status_ck CHECK (status IN ('ACTIVE', 'INACTIVE'))
);
CREATE UNIQUE INDEX IF NOT EXISTS suppliers_name_uq
  ON suppliers (tenant_id, company_id, supplier_type, lower(name));

CREATE TABLE IF NOT EXISTS supplier_bank_accounts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  supplier_id uuid NOT NULL,
  version integer NOT NULL,
  bank_name text NOT NULL,
  account_number text NOT NULL,
  account_holder text NOT NULL,
  set_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT supplier_bank_accounts_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT supplier_bank_accounts_version_uq UNIQUE (tenant_id, company_id, supplier_id, version),
  CONSTRAINT supplier_bank_accounts_supplier_fk FOREIGN KEY (tenant_id, company_id, supplier_id)
    REFERENCES suppliers (tenant_id, company_id, id),
  CONSTRAINT supplier_bank_accounts_version_ck CHECK (version >= 1),
  CONSTRAINT supplier_bank_accounts_bank_ck CHECK (char_length(btrim(bank_name)) BETWEEN 2 AND 60),
  CONSTRAINT supplier_bank_accounts_number_ck CHECK (account_number ~ '^[0-9]{5,34}$'),
  CONSTRAINT supplier_bank_accounts_holder_ck CHECK (
    char_length(btrim(account_holder)) BETWEEN 2 AND 120
  )
);

-- ---------------------------------------------------------------------------
-- 3. Purchase order (13 §3)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS purchase_orders (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  po_number text NOT NULL,
  supplier_id uuid NOT NULL,
  supplier_type text NOT NULL DEFAULT 'GOODS',
  status text NOT NULL DEFAULT 'DRAFT',
  order_date date NOT NULL,
  expected_date date,
  note text,
  approved_by uuid REFERENCES users (id),
  approved_at timestamptz,
  cancelled_by uuid REFERENCES users (id),
  cancelled_at timestamptz,
  closed_by uuid REFERENCES users (id),
  closed_at timestamptz,
  status_reason text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT purchase_orders_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT purchase_orders_number_uq UNIQUE (tenant_id, company_id, po_number),
  CONSTRAINT purchase_orders_supplier_fk
    FOREIGN KEY (tenant_id, company_id, supplier_id, supplier_type)
    REFERENCES suppliers (tenant_id, company_id, id, supplier_type),
  CONSTRAINT purchase_orders_supplier_type_ck CHECK (supplier_type = 'GOODS'),
  CONSTRAINT purchase_orders_status_ck CHECK (status IN (
    'DRAFT', 'APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED', 'CANCELLED'
  )),
  CONSTRAINT purchase_orders_expected_ck CHECK (expected_date IS NULL OR expected_date >= order_date),
  CONSTRAINT purchase_orders_note_ck CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 500),
  CONSTRAINT purchase_orders_approved_ck CHECK (
    (approved_by IS NULL) = (approved_at IS NULL)
    AND (status <> 'DRAFT' OR approved_by IS NULL)
    AND (status IN ('DRAFT', 'CANCELLED') OR approved_by IS NOT NULL)
  ),
  CONSTRAINT purchase_orders_cancelled_ck CHECK (
    (status = 'CANCELLED') = (cancelled_by IS NOT NULL)
    AND (status = 'CANCELLED') = (cancelled_at IS NOT NULL)
  ),
  CONSTRAINT purchase_orders_closed_ck CHECK (
    (status = 'CLOSED') = (closed_by IS NOT NULL) AND (status = 'CLOSED') = (closed_at IS NOT NULL)
  ),
  CONSTRAINT purchase_orders_reason_ck CHECK (
    (status_reason IS NULL OR (status IN ('CANCELLED', 'CLOSED')
      AND char_length(btrim(status_reason)) BETWEEN 3 AND 500))
    -- Batal setelah disetujui wajib beralasan.
    AND (status <> 'CANCELLED' OR approved_by IS NULL OR status_reason IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS purchase_orders_list_idx
  ON purchase_orders (tenant_id, company_id, id DESC);
CREATE INDEX IF NOT EXISTS purchase_orders_supplier_idx
  ON purchase_orders (tenant_id, company_id, supplier_id);
-- Antrean penerimaan (13 §4 receipt.openOrders).
CREATE INDEX IF NOT EXISTS purchase_orders_receivable_idx
  ON purchase_orders (tenant_id, company_id, id)
  WHERE status IN ('APPROVED', 'PARTIALLY_RECEIVED');

CREATE TABLE IF NOT EXISTS purchase_order_lines (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  purchase_order_id uuid NOT NULL,
  line_no integer NOT NULL,
  sku_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  purchase_uom_id uuid NOT NULL,
  base_uom_id uuid NOT NULL,
  conversion_to_base numeric(20, 6) NOT NULL,
  quantity numeric(20, 6) NOT NULL,
  unit_price numeric(19, 4) NOT NULL,
  tax_creditable boolean NOT NULL DEFAULT false,
  quantity_received numeric(20, 6) NOT NULL DEFAULT 0,
  CONSTRAINT purchase_order_lines_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  -- Target FK baris penerimaan: PO dan gudang yang sama.
  CONSTRAINT purchase_order_lines_receipt_uq
    UNIQUE (tenant_id, company_id, id, purchase_order_id, warehouse_id),
  CONSTRAINT purchase_order_lines_no_uq UNIQUE (tenant_id, company_id, purchase_order_id, line_no),
  CONSTRAINT purchase_order_lines_order_fk FOREIGN KEY (tenant_id, company_id, purchase_order_id)
    REFERENCES purchase_orders (tenant_id, company_id, id),
  -- INV-C2: base UOM SKU yang dipakai baris PO tidak dapat diubah (NO ACTION).
  CONSTRAINT purchase_order_lines_sku_fk FOREIGN KEY (tenant_id, company_id, sku_id, base_uom_id)
    REFERENCES skus (tenant_id, company_id, id, base_uom_id),
  CONSTRAINT purchase_order_lines_uom_fk FOREIGN KEY (tenant_id, company_id, purchase_uom_id)
    REFERENCES uoms (tenant_id, company_id, id),
  CONSTRAINT purchase_order_lines_warehouse_fk FOREIGN KEY (tenant_id, company_id, warehouse_id)
    REFERENCES warehouses (tenant_id, company_id, id),
  CONSTRAINT purchase_order_lines_no_ck CHECK (line_no BETWEEN 1 AND 200),
  CONSTRAINT purchase_order_lines_conversion_ck CHECK (
    conversion_to_base > 0 AND (purchase_uom_id <> base_uom_id OR conversion_to_base = 1)
  ),
  -- Qty base tidak dibulatkan (3.1.14.4).
  CONSTRAINT purchase_order_lines_quantity_ck CHECK (
    quantity > 0 AND quantity * conversion_to_base = round(quantity * conversion_to_base, 6)
  ),
  CONSTRAINT purchase_order_lines_price_ck CHECK (unit_price >= 0),
  -- R1a: company non-PKP (13 §3.2).
  CONSTRAINT purchase_order_lines_tax_ck CHECK (NOT tax_creditable),
  CONSTRAINT purchase_order_lines_received_ck CHECK (quantity_received >= 0)
);
CREATE INDEX IF NOT EXISTS purchase_order_lines_sku_idx
  ON purchase_order_lines (tenant_id, company_id, sku_id);

-- Penjaga PO: transisi dan kolom per transisi (13 §3.1, [K]).
CREATE OR REPLACE FUNCTION purchase_orders_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['updated_at'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'purchase_orders: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'purchase_orders_guard';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'purchase_orders: PO baru wajib DRAFT'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'purchase_orders_guard';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status = OLD.status THEN
    IF OLD.status = 'DRAFT' THEN
      mutable := mutable || ARRAY['supplier_id', 'order_date', 'expected_date', 'note'];
    END IF;
  ELSE
    mutable := array_append(mutable, 'status');
    IF OLD.status = 'DRAFT' AND NEW.status = 'APPROVED' THEN
      mutable := mutable || ARRAY['approved_by', 'approved_at'];
      IF NOT EXISTS (
        SELECT 1 FROM purchase_order_lines l
         WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id
           AND l.purchase_order_id = NEW.id
      ) THEN
        RAISE EXCEPTION 'purchase_orders: PO tanpa baris tidak dapat disetujui'
          USING ERRCODE = 'check_violation', CONSTRAINT = 'purchase_orders_guard';
      END IF;
    ELSIF OLD.status IN ('DRAFT', 'APPROVED') AND NEW.status = 'CANCELLED' THEN
      mutable := mutable || ARRAY['cancelled_by', 'cancelled_at', 'status_reason'];
    ELSIF OLD.status IN ('PARTIALLY_RECEIVED', 'RECEIVED') AND NEW.status = 'CLOSED' THEN
      mutable := mutable || ARRAY['closed_by', 'closed_at', 'status_reason'];
    ELSIF NOT (OLD.status IN ('APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED')
               AND NEW.status IN ('APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED')) THEN
      RAISE EXCEPTION 'purchase_orders: transisi % → % ditolak', OLD.status, NEW.status
        USING ERRCODE = 'check_violation', CONSTRAINT = 'purchase_orders_guard';
    END IF;
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'purchase_orders: kolom di luar transisi tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'purchase_orders_guard';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS purchase_orders_guard ON purchase_orders;
CREATE TRIGGER purchase_orders_guard
  BEFORE INSERT OR UPDATE OR DELETE ON purchase_orders
  FOR EACH ROW EXECUTE FUNCTION purchase_orders_guard();

-- Baris hanya ditulis saat DRAFT; sesudahnya hanya quantity_received.
CREATE OR REPLACE FUNCTION purchase_order_lines_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r purchase_order_lines;
  st text;
BEGIN
  r := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  SELECT status INTO st FROM purchase_orders
   WHERE tenant_id = r.tenant_id AND company_id = r.company_id AND id = r.purchase_order_id
   FOR UPDATE;
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - 'quantity_received') IS DISTINCT FROM (to_jsonb(OLD) - 'quantity_received')
       OR st IS NULL OR st IN ('DRAFT', 'CANCELLED') THEN
      RAISE EXCEPTION 'purchase_order_lines: baris tidak dapat diubah'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'purchase_order_lines_guard';
    END IF;
    RETURN NEW;
  END IF;
  IF st IS DISTINCT FROM 'DRAFT' OR (TG_OP = 'INSERT' AND NEW.quantity_received <> 0) THEN
    RAISE EXCEPTION 'purchase_order_lines: isi PO hanya berubah saat DRAFT'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'purchase_order_lines_guard';
  END IF;
  RETURN r;
END;
$$;
DROP TRIGGER IF EXISTS purchase_order_lines_guard ON purchase_order_lines;
CREATE TRIGGER purchase_order_lines_guard
  BEFORE INSERT OR UPDATE OR DELETE ON purchase_order_lines
  FOR EACH ROW EXECUTE FUNCTION purchase_order_lines_guard();

-- ---------------------------------------------------------------------------
-- 4. Penerimaan barang (13 §5)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS goods_receipts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  receipt_number text NOT NULL,
  purchase_order_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'POSTED',
  document_date date NOT NULL,
  delivery_note text,
  note text,
  total_value numeric(19, 4) NOT NULL,
  inventory_posting_id uuid NOT NULL,
  reversal_posting_id uuid,
  reversed_by uuid REFERENCES users (id),
  reversed_at timestamptz,
  reversal_reason text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT goods_receipts_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT goods_receipts_line_uq
    UNIQUE (tenant_id, company_id, id, purchase_order_id, warehouse_id),
  CONSTRAINT goods_receipts_number_uq UNIQUE (tenant_id, company_id, receipt_number),
  CONSTRAINT goods_receipts_posting_uq UNIQUE (tenant_id, company_id, inventory_posting_id),
  CONSTRAINT goods_receipts_order_fk FOREIGN KEY (tenant_id, company_id, purchase_order_id)
    REFERENCES purchase_orders (tenant_id, company_id, id),
  CONSTRAINT goods_receipts_warehouse_fk FOREIGN KEY (tenant_id, company_id, warehouse_id)
    REFERENCES warehouses (tenant_id, company_id, id),
  CONSTRAINT goods_receipts_posting_fk FOREIGN KEY (tenant_id, company_id, inventory_posting_id)
    REFERENCES inventory_postings (tenant_id, company_id, id),
  CONSTRAINT goods_receipts_reversal_fk FOREIGN KEY (tenant_id, company_id, reversal_posting_id)
    REFERENCES inventory_postings (tenant_id, company_id, id),
  CONSTRAINT goods_receipts_status_ck CHECK (status IN ('POSTED', 'REVERSED')),
  CONSTRAINT goods_receipts_value_ck CHECK (total_value >= 0),
  CONSTRAINT goods_receipts_text_ck CHECK (
    (delivery_note IS NULL OR char_length(delivery_note) BETWEEN 1 AND 60)
    AND (note IS NULL OR char_length(note) BETWEEN 1 AND 500)
  ),
  CONSTRAINT goods_receipts_reversed_ck CHECK (
    (status = 'REVERSED') = (reversal_posting_id IS NOT NULL)
    AND (status = 'REVERSED') = (reversed_by IS NOT NULL)
    AND (status = 'REVERSED') = (reversed_at IS NOT NULL)
    AND (status = 'REVERSED') = (reversal_reason IS NOT NULL)
    AND (reversal_reason IS NULL OR char_length(btrim(reversal_reason)) BETWEEN 3 AND 500)
  )
);
CREATE INDEX IF NOT EXISTS goods_receipts_order_idx
  ON goods_receipts (tenant_id, company_id, purchase_order_id);
CREATE INDEX IF NOT EXISTS goods_receipts_list_idx
  ON goods_receipts (tenant_id, company_id, id DESC);
CREATE INDEX IF NOT EXISTS goods_receipts_open_idx
  ON goods_receipts (tenant_id, company_id, document_date, id) WHERE status = 'POSTED';

CREATE TABLE IF NOT EXISTS goods_receipt_lines (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  goods_receipt_id uuid NOT NULL,
  purchase_order_id uuid NOT NULL,
  purchase_order_line_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  location_id uuid NOT NULL,
  line_no integer NOT NULL,
  quantity numeric(20, 6) NOT NULL,
  quantity_base numeric(20, 6) NOT NULL,
  unit_cost_base numeric(24, 8) NOT NULL,
  value numeric(19, 4) NOT NULL,
  CONSTRAINT goods_receipt_lines_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT goods_receipt_lines_order_line_uq
    UNIQUE (tenant_id, company_id, goods_receipt_id, purchase_order_line_id),
  CONSTRAINT goods_receipt_lines_no_uq UNIQUE (tenant_id, company_id, goods_receipt_id, line_no),
  CONSTRAINT goods_receipt_lines_receipt_fk
    FOREIGN KEY (tenant_id, company_id, goods_receipt_id, purchase_order_id, warehouse_id)
    REFERENCES goods_receipts (tenant_id, company_id, id, purchase_order_id, warehouse_id),
  CONSTRAINT goods_receipt_lines_order_line_fk
    FOREIGN KEY (tenant_id, company_id, purchase_order_line_id, purchase_order_id, warehouse_id)
    REFERENCES purchase_order_lines (tenant_id, company_id, id, purchase_order_id, warehouse_id),
  CONSTRAINT goods_receipt_lines_location_fk
    FOREIGN KEY (tenant_id, company_id, warehouse_id, location_id)
    REFERENCES warehouse_locations (tenant_id, company_id, warehouse_id, id),
  CONSTRAINT goods_receipt_lines_amount_ck CHECK (
    quantity > 0 AND quantity_base > 0 AND unit_cost_base >= 0 AND value >= 0
  )
);
CREATE INDEX IF NOT EXISTS goods_receipt_lines_order_line_idx
  ON goods_receipt_lines (tenant_id, company_id, purchase_order_line_id);

CREATE OR REPLACE FUNCTION goods_receipts_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['updated_at', 'status', 'reversal_posting_id', 'reversed_by',
                          'reversed_at', 'reversal_reason'];
BEGIN
  IF TG_OP = 'INSERT' AND NEW.status = 'POSTED' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'POSTED' AND NEW.status = 'REVERSED'
     AND (to_jsonb(NEW) - mutable) IS NOT DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'goods_receipts: % ditolak', TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'goods_receipts_guard';
END;
$$;
DROP TRIGGER IF EXISTS goods_receipts_guard ON goods_receipts;
CREATE TRIGGER goods_receipts_guard
  BEFORE INSERT OR UPDATE OR DELETE ON goods_receipts
  FOR EACH ROW EXECUTE FUNCTION goods_receipts_guard();

CREATE OR REPLACE FUNCTION purchasing_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%: append-only, % ditolak', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = TG_TABLE_NAME || '_append_only';
END;
$$;
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['supplier_bank_accounts', 'goods_receipt_lines'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_append_only', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION purchasing_append_only()',
      t || '_append_only', t
    );
  END LOOP;
END;
$$;

-- Supplier: tipe tidak berubah, tidak dihapus.
CREATE OR REPLACE FUNCTION suppliers_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND (NEW.id, NEW.tenant_id, NEW.company_id, NEW.supplier_type, NEW.created_by, NEW.created_at)
         IS NOT DISTINCT FROM
         (OLD.id, OLD.tenant_id, OLD.company_id, OLD.supplier_type, OLD.created_by, OLD.created_at)
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'suppliers: % ditolak', TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'suppliers_guard';
END;
$$;
DROP TRIGGER IF EXISTS suppliers_guard ON suppliers;
CREATE TRIGGER suppliers_guard
  BEFORE UPDATE OR DELETE ON suppliers
  FOR EACH ROW EXECUTE FUNCTION suppliers_guard();

-- ---------------------------------------------------------------------------
-- 5. Konsistensi (13 §2.1, §3.1, [K]). Setiap pemeriksaan hanya membaca baris yang berubah:
--    trigger tertunda berjalan saat COMMIT, ketika counter jurnal company masih terkunci.
--      a. per baris PO     : quantity_received = Σ penerimaan POSTED baris itu (tertunda);
--      b. per penerimaan   : semua barisnya memenuhi (a), dan status PO sesuai qty (tertunda);
--      c. per INSERT baris : hanya di transaksi yang membuat penerimaannya, satu pernyataan, dan
--                            total_value = Σ baris.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION purchase_order_line_received() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  line uuid;
BEGIN
  IF TG_TABLE_NAME = 'purchase_order_lines' THEN
    line := NEW.id;
  ELSE
    line := NEW.purchase_order_line_id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM purchase_order_lines l
     WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id AND l.id = line
       AND l.quantity_received <> (
         SELECT coalesce(sum(gl.quantity), 0) FROM goods_receipt_lines gl
           JOIN goods_receipts g ON g.tenant_id = gl.tenant_id AND g.company_id = gl.company_id
                                AND g.id = gl.goods_receipt_id AND g.status = 'POSTED'
          WHERE gl.tenant_id = l.tenant_id AND gl.company_id = l.company_id
            AND gl.purchase_order_line_id = l.id)
  ) THEN
    RAISE EXCEPTION 'purchase_order_lines %: quantity_received tidak sama dengan penerimaan', line
      USING ERRCODE = 'check_violation', CONSTRAINT = 'purchase_order_received_consistent';
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION purchase_order_received_consistent() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  po uuid;
  st text;
  any_received boolean;
  all_received boolean;
BEGIN
  -- IF, bukan CASE: kolom yang tidak ada di tabel lain tidak boleh ikut dievaluasi.
  IF TG_TABLE_NAME = 'purchase_orders' THEN
    po := NEW.id;
  ELSE
    po := NEW.purchase_order_id;
    IF EXISTS (
      SELECT 1 FROM goods_receipt_lines own
        JOIN purchase_order_lines l ON l.tenant_id = own.tenant_id
                                   AND l.company_id = own.company_id
                                   AND l.id = own.purchase_order_line_id
       WHERE own.tenant_id = NEW.tenant_id AND own.company_id = NEW.company_id
         AND own.goods_receipt_id = NEW.id
         AND l.quantity_received <> (
           SELECT coalesce(sum(gl.quantity), 0) FROM goods_receipt_lines gl
             JOIN goods_receipts g ON g.tenant_id = gl.tenant_id AND g.company_id = gl.company_id
                                  AND g.id = gl.goods_receipt_id AND g.status = 'POSTED'
            WHERE gl.tenant_id = l.tenant_id AND gl.company_id = l.company_id
              AND gl.purchase_order_line_id = l.id)
    ) OR NOT EXISTS (
      SELECT 1 FROM goods_receipt_lines
       WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND goods_receipt_id = NEW.id
    ) THEN
      RAISE EXCEPTION 'goods_receipts %: qty tidak sama dengan quantity_received PO', NEW.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'purchase_order_received_consistent';
    END IF;
  END IF;
  SELECT status INTO st FROM purchase_orders
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = po;
  SELECT coalesce(bool_or(quantity_received > 0), false),
         coalesce(bool_and(quantity_received >= quantity), false)
    INTO any_received, all_received FROM purchase_order_lines
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND purchase_order_id = po;
  -- CLOSED bebas: pembalikan penerimaan tidak membukanya kembali.
  IF st <> 'CLOSED' AND NOT (
    CASE WHEN all_received THEN st = 'RECEIVED'
         WHEN any_received THEN st = 'PARTIALLY_RECEIVED'
         ELSE st IN ('DRAFT', 'APPROVED', 'CANCELLED') END
  ) THEN
    RAISE EXCEPTION 'purchase_orders %: status % tidak sesuai qty diterima', po, st
      USING ERRCODE = 'check_violation', CONSTRAINT = 'purchase_order_received_consistent';
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION goods_receipt_lines_total() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (SELECT DISTINCT tenant_id, company_id, goods_receipt_id FROM inserted) i
      JOIN goods_receipts g ON g.tenant_id = i.tenant_id AND g.company_id = i.company_id
                           AND g.id = i.goods_receipt_id
     -- created_at = now(): penerimaan dibuat di transaksi ini; dokumen lama tidak dapat ditambah.
     WHERE g.created_at <> now() OR g.total_value <> (
       SELECT sum(l.value) FROM goods_receipt_lines l
        WHERE l.tenant_id = g.tenant_id AND l.company_id = g.company_id
          AND l.goods_receipt_id = g.id)
  ) THEN
    RAISE EXCEPTION 'goods_receipts: baris hanya ditulis bersama dokumennya dan berjumlah total_value'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'goods_receipt_lines_total';
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS purchase_orders_received_consistent ON purchase_orders;
CREATE CONSTRAINT TRIGGER purchase_orders_received_consistent
  AFTER UPDATE OF status ON purchase_orders
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION purchase_order_received_consistent();
DROP TRIGGER IF EXISTS goods_receipts_received_consistent ON goods_receipts;
CREATE CONSTRAINT TRIGGER goods_receipts_received_consistent
  AFTER INSERT OR UPDATE OF status ON goods_receipts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION purchase_order_received_consistent();
DROP TRIGGER IF EXISTS purchase_order_lines_received_consistent ON purchase_order_lines;
CREATE CONSTRAINT TRIGGER purchase_order_lines_received_consistent
  AFTER UPDATE OF quantity_received ON purchase_order_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION purchase_order_line_received();
DROP TRIGGER IF EXISTS goods_receipt_lines_received_consistent ON goods_receipt_lines;
CREATE CONSTRAINT TRIGGER goods_receipt_lines_received_consistent
  AFTER INSERT ON goods_receipt_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION purchase_order_line_received();
DROP TRIGGER IF EXISTS goods_receipt_lines_total ON goods_receipt_lines;
CREATE TRIGGER goods_receipt_lines_total
  AFTER INSERT ON goods_receipt_lines
  REFERENCING NEW TABLE AS inserted
  FOR EACH STATEMENT EXECUTE FUNCTION goods_receipt_lines_total();

-- ---------------------------------------------------------------------------
-- 6. P-08 di inventory_posting_gl_links (13 §5.1 butir 5)
-- ---------------------------------------------------------------------------
ALTER TABLE inventory_posting_gl_links
  DROP CONSTRAINT IF EXISTS inventory_posting_gl_links_purpose_ck;
ALTER TABLE inventory_posting_gl_links ADD CONSTRAINT inventory_posting_gl_links_purpose_ck
  CHECK (posting_purpose IN ('P-03', 'P-08', 'P-12', 'P-13'));

-- ---------------------------------------------------------------------------
-- 7. RLS (ADR-0029, WITH CHECK = USING) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
  tbls text[] := ARRAY['suppliers', 'supplier_bank_accounts', 'purchase_orders',
                       'purchase_order_lines', 'goods_receipts', 'goods_receipt_lines'];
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
    GRANT UPDATE (name, contact_name, phone, email, address, tax_id, payment_term_days, status,
                  updated_at) ON suppliers TO app_rw;
    GRANT UPDATE (supplier_id, status, order_date, expected_date, note, approved_by, approved_at,
                  cancelled_by, cancelled_at, closed_by, closed_at, status_reason, updated_at)
      ON purchase_orders TO app_rw;
    GRANT UPDATE (quantity_received), DELETE ON purchase_order_lines TO app_rw;
    GRANT UPDATE (status, reversal_posting_id, reversed_by, reversed_at, reversal_reason,
                  updated_at) ON goods_receipts TO app_rw;
  END IF;
END;
$$;

COMMIT;
