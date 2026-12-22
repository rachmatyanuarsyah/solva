-- 0013_inventory_documents.sql — R1a slice S3b: adjustment dan stock opname
--
-- Kontrak: docs/contracts/r1a/04-erd-inventory.md §4.5, §4.6, §5.6, §8;
-- 05-kontrak-trpc-inventory.md §2.3, §4. FR-091, FR-092. DEC-R1A-08/09/10.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS) dan inventory_postings KOSONG (kontrak 04 §8).
--   2. Permission inventory.cost.set + backfill role template (DEC-R1A-08, pola 0011).
--   3. inventory_adjustments, inventory_adjustment_lines.
--   4. stock_counts, stock_count_lines.
--   5. FK inventory_postings.effective_period_id → accounting_periods,
--      inventory_posting_gl_links.journal_entry_id → journal_entries, CHECK posting_purpose.
--   6. Trigger: gudang PHYSICAL, transisi status, baris hanya diubah selama DRAFT/COUNTING.
--   7. RLS + grant.
--
-- Nama constraint/trigger dikunci: dipetakan ke kode error (kontrak 05 §4 S3b).
-- Trigger memakai ERRCODE check_violation + CONSTRAINT <nama>.
-- Forward-only, idempotent (IF NOT EXISTS / DROP … IF EXISTS / ON CONFLICT DO NOTHING).

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0013: migrator % wajib superuser atau BYPASSRLS (backfill role_permissions dan assert posting di bawah FORCE RLS)',
      current_user;
  END IF;
END;
$$;

-- Kontrak 04 §8: FK periode/jurnal hanya boleh ditambah pada ledger kosong. Di produksi
-- tabel ini pasti kosong (port S3a selalu menolak). Run kedua (idempotensi) dilewati bila
-- FK sudah terpasang: baris yang ada setelah itu sudah tervalidasi FK.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'inventory_postings_period_fk' AND conrelid = 'inventory_postings'::regclass
  ) AND EXISTS (SELECT 1 FROM inventory_postings) THEN
    RAISE EXCEPTION '0013: inventory_postings berisi baris; FK periode/jurnal tidak dapat ditambahkan (kontrak 04 §8)';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. Permission inventory.cost.set (DEC-R1A-08: Owner TENANT, Inventory Manager COMPANY)
-- ---------------------------------------------------------------------------
INSERT INTO permissions (id, key, category, description, available_from, is_platform_only)
VALUES (gen_random_uuid(), 'inventory.cost.set', 'Inventory & costing',
        'inventory.cost.set', 'R1a', false)
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
SELECT gen_random_uuid(), r.tenant_id, r.id, 'inventory.cost.set', g.scope,
       '00000000-0000-7000-8000-000000000000'::uuid
  FROM roles r
  JOIN (VALUES ('OWNER', 'TENANT'), ('INVENTORY_MANAGER', 'COMPANY')) AS g(role_key, scope)
    ON g.role_key = r.key
 WHERE r.is_template
ON CONFLICT (role_id, permission_key, scope) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 3. Adjustment (kontrak 04 §4.5)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_adjustments (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  adjustment_number text NOT NULL,
  warehouse_id uuid NOT NULL,
  reason text NOT NULL,
  note text,
  document_date date NOT NULL,
  status text NOT NULL DEFAULT 'DRAFT',
  submitted_by uuid,
  submitted_at timestamptz,
  decided_by uuid,
  decided_at timestamptz,
  decision_reason text,
  self_approved boolean NOT NULL DEFAULT false,
  inventory_posting_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_adjustments_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  -- Target FK komposit baris: baris selalu berada di gudang header.
  CONSTRAINT inventory_adjustments_warehouse_id_uq UNIQUE (tenant_id, company_id, id, warehouse_id),
  CONSTRAINT inventory_adjustments_number_uq UNIQUE (tenant_id, company_id, adjustment_number),
  CONSTRAINT inventory_adjustments_warehouse_fk FOREIGN KEY (tenant_id, company_id, warehouse_id)
    REFERENCES warehouses (tenant_id, company_id, id),
  CONSTRAINT inventory_adjustments_posting_fk FOREIGN KEY (tenant_id, company_id, inventory_posting_id)
    REFERENCES inventory_postings (tenant_id, company_id, id),
  CONSTRAINT inventory_adjustments_reason_ck CHECK (
    reason IN ('COUNT_DIFFERENCE', 'DAMAGE', 'EXPIRED', 'FOUND', 'OTHER')
  ),
  CONSTRAINT inventory_adjustments_note_ck CHECK (
    (note IS NULL OR char_length(note) <= 500)
    AND (reason <> 'OTHER' OR coalesce(btrim(note), '') <> '')
  ),
  CONSTRAINT inventory_adjustments_status_ck CHECK (
    status IN ('DRAFT', 'PENDING_APPROVAL', 'POSTED', 'REJECTED', 'CANCELLED')
  ),
  CONSTRAINT inventory_adjustments_posting_ck CHECK (
    (status = 'POSTED') = (inventory_posting_id IS NOT NULL)
  ),
  CONSTRAINT inventory_adjustments_decision_ck CHECK (
    (decision_reason IS NULL OR char_length(decision_reason) <= 500)
    AND (status NOT IN ('REJECTED', 'CANCELLED') OR coalesce(btrim(decision_reason), '') <> '')
    AND (status NOT IN ('POSTED', 'REJECTED') OR (decided_by IS NOT NULL AND decided_at IS NOT NULL))
    AND (NOT self_approved OR status IN ('POSTED', 'REJECTED'))
    AND (status IN ('DRAFT', 'CANCELLED') OR (submitted_by IS NOT NULL AND submitted_at IS NOT NULL))
  )
);
-- Satu dokumen per posting (kunci idempotency posting = id dokumen).
CREATE UNIQUE INDEX IF NOT EXISTS inventory_adjustments_posting_uq
  ON inventory_adjustments (tenant_id, company_id, inventory_posting_id)
  WHERE inventory_posting_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS inventory_adjustments_list_idx
  ON inventory_adjustments (tenant_id, company_id, warehouse_id, status, id DESC);

CREATE TABLE IF NOT EXISTS inventory_adjustment_lines (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  adjustment_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  location_id uuid NOT NULL,
  quantity_delta numeric(20,6) NOT NULL,
  fallback_unit_cost numeric(24,8),
  note text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_adjustment_lines_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT inventory_adjustment_lines_uq UNIQUE (tenant_id, company_id, adjustment_id, sku_id, location_id),
  CONSTRAINT inventory_adjustment_lines_header_fk
    FOREIGN KEY (tenant_id, company_id, adjustment_id, warehouse_id)
    REFERENCES inventory_adjustments (tenant_id, company_id, id, warehouse_id),
  CONSTRAINT inventory_document_location_warehouse
    FOREIGN KEY (tenant_id, company_id, warehouse_id, location_id)
    REFERENCES warehouse_locations (tenant_id, company_id, warehouse_id, id),
  CONSTRAINT inventory_adjustment_lines_sku_fk FOREIGN KEY (tenant_id, company_id, sku_id)
    REFERENCES skus (tenant_id, company_id, id),
  CONSTRAINT inventory_adjustment_lines_qty_ck CHECK (quantity_delta <> 0),
  CONSTRAINT inventory_adjustment_lines_cost_ck CHECK (
    fallback_unit_cost IS NULL OR (fallback_unit_cost >= 0 AND quantity_delta > 0)
  ),
  CONSTRAINT inventory_adjustment_lines_note_ck CHECK (note IS NULL OR char_length(note) <= 500)
);

-- ---------------------------------------------------------------------------
-- 4. Stock opname (kontrak 04 §4.6, DEC-R1A-09/10)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS stock_counts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  count_number text NOT NULL,
  warehouse_id uuid NOT NULL,
  document_date date NOT NULL,
  scope_sku_ids uuid[],
  note text,
  status text NOT NULL DEFAULT 'DRAFT',
  counting_started_by uuid,
  counting_started_at timestamptz,
  submitted_by uuid,
  submitted_at timestamptz,
  approved_by uuid,
  approved_at timestamptz,
  self_approved boolean NOT NULL DEFAULT false,
  posted_by uuid,
  posted_at timestamptz,
  cancelled_by uuid,
  cancelled_at timestamptz,
  cancel_reason text,
  inventory_posting_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_counts_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT stock_counts_warehouse_id_uq UNIQUE (tenant_id, company_id, id, warehouse_id),
  CONSTRAINT stock_counts_number_uq UNIQUE (tenant_id, company_id, count_number),
  CONSTRAINT stock_counts_warehouse_fk FOREIGN KEY (tenant_id, company_id, warehouse_id)
    REFERENCES warehouses (tenant_id, company_id, id),
  CONSTRAINT stock_counts_posting_fk FOREIGN KEY (tenant_id, company_id, inventory_posting_id)
    REFERENCES inventory_postings (tenant_id, company_id, id),
  CONSTRAINT stock_counts_status_ck CHECK (
    status IN ('DRAFT', 'COUNTING', 'SUBMITTED', 'APPROVED', 'POSTED', 'CANCELLED')
  ),
  CONSTRAINT stock_counts_posting_ck CHECK (inventory_posting_id IS NULL OR status = 'POSTED'),
  CONSTRAINT stock_counts_scope_ck CHECK (
    scope_sku_ids IS NULL OR (cardinality(scope_sku_ids) BETWEEN 1 AND 500)
  ),
  CONSTRAINT stock_counts_text_ck CHECK (
    (note IS NULL OR char_length(note) <= 500)
    AND (cancel_reason IS NULL OR char_length(cancel_reason) <= 500)
    AND (status <> 'CANCELLED' OR coalesce(btrim(cancel_reason), '') <> '')
    AND (NOT self_approved OR status IN ('APPROVED', 'POSTED'))
    AND (status IN ('DRAFT', 'CANCELLED') OR (counting_started_by IS NOT NULL AND counting_started_at IS NOT NULL))
    AND (status NOT IN ('SUBMITTED', 'APPROVED', 'POSTED') OR (submitted_by IS NOT NULL AND submitted_at IS NOT NULL))
    AND (status NOT IN ('APPROVED', 'POSTED') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL))
    AND (status <> 'POSTED' OR (posted_by IS NOT NULL AND posted_at IS NOT NULL))
    AND (status <> 'CANCELLED' OR (cancelled_by IS NOT NULL AND cancelled_at IS NOT NULL))
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS stock_counts_posting_uq
  ON stock_counts (tenant_id, company_id, inventory_posting_id)
  WHERE inventory_posting_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS stock_counts_list_idx
  ON stock_counts (tenant_id, company_id, warehouse_id, status, id DESC);

CREATE TABLE IF NOT EXISTS stock_count_lines (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  stock_count_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  location_id uuid NOT NULL,
  snapshot_qty numeric(20,6) NOT NULL,
  counted_qty numeric(20,6),
  system_qty_at_count numeric(20,6),
  variance_qty numeric(20,6) GENERATED ALWAYS AS (counted_qty - system_qty_at_count) STORED,
  fallback_unit_cost numeric(24,8),
  counted_by uuid,
  counted_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_count_lines_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT stock_count_lines_uq UNIQUE (tenant_id, company_id, stock_count_id, sku_id, location_id),
  CONSTRAINT stock_count_lines_header_fk
    FOREIGN KEY (tenant_id, company_id, stock_count_id, warehouse_id)
    REFERENCES stock_counts (tenant_id, company_id, id, warehouse_id),
  CONSTRAINT inventory_document_location_warehouse
    FOREIGN KEY (tenant_id, company_id, warehouse_id, location_id)
    REFERENCES warehouse_locations (tenant_id, company_id, warehouse_id, id),
  CONSTRAINT stock_count_lines_sku_fk FOREIGN KEY (tenant_id, company_id, sku_id)
    REFERENCES skus (tenant_id, company_id, id),
  CONSTRAINT stock_count_lines_qty_ck CHECK (
    snapshot_qty >= 0
    AND (counted_qty IS NULL OR counted_qty >= 0)
    AND (system_qty_at_count IS NULL OR system_qty_at_count >= 0)
    AND (counted_qty IS NULL) = (system_qty_at_count IS NULL)
    AND (counted_qty IS NULL) = (counted_by IS NULL)
    AND (counted_qty IS NULL) = (counted_at IS NULL)
  ),
  CONSTRAINT stock_count_lines_cost_ck CHECK (fallback_unit_cost IS NULL OR fallback_unit_cost >= 0)
);

-- ---------------------------------------------------------------------------
-- 5. FK periode/jurnal ledger inventory (kontrak 04 §8)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'inventory_postings_period_fk'
                   AND conrelid = 'inventory_postings'::regclass) THEN
    ALTER TABLE inventory_postings
      ADD CONSTRAINT inventory_postings_period_fk
      FOREIGN KEY (tenant_id, company_id, effective_period_id)
      REFERENCES accounting_periods (tenant_id, company_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'inventory_posting_gl_links_journal_fk'
                   AND conrelid = 'inventory_posting_gl_links'::regclass) THEN
    ALTER TABLE inventory_posting_gl_links
      ADD CONSTRAINT inventory_posting_gl_links_journal_fk
      FOREIGN KEY (tenant_id, company_id, journal_entry_id)
      REFERENCES journal_entries (tenant_id, company_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'inventory_posting_gl_links_purpose_ck'
                   AND conrelid = 'inventory_posting_gl_links'::regclass) THEN
    ALTER TABLE inventory_posting_gl_links
      ADD CONSTRAINT inventory_posting_gl_links_purpose_ck
      CHECK (posting_purpose IN ('P-12', 'P-13'));
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Trigger
-- ---------------------------------------------------------------------------

-- 6a. Gudang dokumen wajib PHYSICAL (IN_TRANSIT ditolak) dan tidak berubah.
CREATE OR REPLACE FUNCTION inventory_document_warehouse() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  wtype text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id THEN
    RAISE EXCEPTION '%: gudang dokumen tidak dapat diubah', TG_TABLE_NAME
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_adjustment_warehouse';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT warehouse_type INTO wtype FROM warehouses
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.warehouse_id;
    IF wtype IS DISTINCT FROM 'PHYSICAL' THEN
      RAISE EXCEPTION '%: gudang wajib PHYSICAL', TG_TABLE_NAME
        USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_adjustment_warehouse';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS inventory_adjustment_warehouse ON inventory_adjustments;
CREATE TRIGGER inventory_adjustment_warehouse
  BEFORE INSERT OR UPDATE ON inventory_adjustments
  FOR EACH ROW EXECUTE FUNCTION inventory_document_warehouse();
DROP TRIGGER IF EXISTS inventory_adjustment_warehouse ON stock_counts;
CREATE TRIGGER inventory_adjustment_warehouse
  BEFORE INSERT OR UPDATE ON stock_counts
  FOR EACH ROW EXECUTE FUNCTION inventory_document_warehouse();

-- 6b. Transisi status adjustment (kontrak 04 §4.5). Kolom identitas tidak berubah;
-- status akhir (POSTED, REJECTED, CANCELLED) beku; field header hanya berubah di DRAFT.
CREATE OR REPLACE FUNCTION inventory_adjustments_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.company_id <> OLD.company_id
     OR NEW.adjustment_number <> OLD.adjustment_number OR NEW.created_by <> OLD.created_by
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'inventory_adjustments: kolom identitas tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_adjustments_status_ck';
  END IF;
  IF OLD.status IN ('POSTED', 'REJECTED', 'CANCELLED') THEN
    RAISE EXCEPTION 'inventory_adjustments: dokumen % sudah final', OLD.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_adjustments_status_ck';
  END IF;
  IF NOT (
    (OLD.status = 'DRAFT' AND NEW.status IN ('DRAFT', 'PENDING_APPROVAL', 'POSTED', 'CANCELLED'))
    OR (OLD.status = 'PENDING_APPROVAL' AND NEW.status IN ('POSTED', 'REJECTED'))
  ) THEN
    RAISE EXCEPTION 'inventory_adjustments: transisi % → % tidak sah', OLD.status, NEW.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_adjustments_status_ck';
  END IF;
  IF OLD.status <> 'DRAFT' AND (
       NEW.reason IS DISTINCT FROM OLD.reason OR NEW.note IS DISTINCT FROM OLD.note
       OR NEW.document_date IS DISTINCT FROM OLD.document_date
       OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by
       OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at) THEN
    RAISE EXCEPTION 'inventory_adjustments: header hanya dapat diubah selama DRAFT'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_adjustments_status_ck';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS inventory_adjustments_guard ON inventory_adjustments;
CREATE TRIGGER inventory_adjustments_guard
  BEFORE UPDATE ON inventory_adjustments
  FOR EACH ROW EXECUTE FUNCTION inventory_adjustments_guard();

-- 6c. Baris adjustment hanya ditulis selama header DRAFT. Header dikunci FOR SHARE
-- supaya baris tidak dapat masuk bersamaan dengan submit (yang memegang FOR UPDATE).
CREATE OR REPLACE FUNCTION inventory_adjustment_lines_draft_only() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r record;
  st text;
BEGIN
  r := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  SELECT status INTO st FROM inventory_adjustments
   WHERE tenant_id = r.tenant_id AND company_id = r.company_id AND id = r.adjustment_id
   FOR SHARE;
  IF st IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'inventory_adjustment_lines: baris hanya dapat diubah selama DRAFT (status %)', st
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_adjustment_lines_draft_only';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.id <> OLD.id OR NEW.adjustment_id <> OLD.adjustment_id
       OR NEW.tenant_id <> OLD.tenant_id OR NEW.company_id <> OLD.company_id) THEN
    RAISE EXCEPTION 'inventory_adjustment_lines: kolom identitas tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_adjustment_lines_draft_only';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

DROP TRIGGER IF EXISTS inventory_adjustment_lines_draft_only ON inventory_adjustment_lines;
CREATE TRIGGER inventory_adjustment_lines_draft_only
  BEFORE INSERT OR UPDATE OR DELETE ON inventory_adjustment_lines
  FOR EACH ROW EXECUTE FUNCTION inventory_adjustment_lines_draft_only();

-- 6d. Transisi status opname (kontrak 04 §4.6).
CREATE OR REPLACE FUNCTION stock_counts_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.company_id <> OLD.company_id
     OR NEW.count_number <> OLD.count_number OR NEW.created_by <> OLD.created_by
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'stock_counts: kolom identitas tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_counts_status_ck';
  END IF;
  IF OLD.status IN ('POSTED', 'CANCELLED') THEN
    RAISE EXCEPTION 'stock_counts: dokumen % sudah final', OLD.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_counts_status_ck';
  END IF;
  IF NOT (
    (OLD.status = 'DRAFT' AND NEW.status IN ('DRAFT', 'COUNTING', 'CANCELLED'))
    OR (OLD.status = 'COUNTING' AND NEW.status IN ('COUNTING', 'SUBMITTED', 'CANCELLED'))
    OR (OLD.status = 'SUBMITTED' AND NEW.status IN ('APPROVED', 'CANCELLED'))
    OR (OLD.status = 'APPROVED' AND NEW.status IN ('POSTED', 'CANCELLED'))
  ) THEN
    RAISE EXCEPTION 'stock_counts: transisi % → % tidak sah', OLD.status, NEW.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_counts_status_ck';
  END IF;
  IF OLD.status <> 'DRAFT' AND (
       NEW.document_date IS DISTINCT FROM OLD.document_date
       OR NEW.scope_sku_ids IS DISTINCT FROM OLD.scope_sku_ids) THEN
    RAISE EXCEPTION 'stock_counts: tanggal dan scope hanya dapat diubah selama DRAFT'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_counts_status_ck';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS stock_counts_guard ON stock_counts;
CREATE TRIGGER stock_counts_guard
  BEFORE UPDATE ON stock_counts
  FOR EACH ROW EXECUTE FUNCTION stock_counts_guard();

-- 6e. Baris opname hanya ditulis selama COUNTING (tanpa pengecualian; variance_qty generated).
CREATE OR REPLACE FUNCTION stock_count_lines_counting_only() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r record;
  st text;
BEGIN
  r := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  SELECT status INTO st FROM stock_counts
   WHERE tenant_id = r.tenant_id AND company_id = r.company_id AND id = r.stock_count_id
   FOR SHARE;
  IF st IS DISTINCT FROM 'COUNTING' THEN
    RAISE EXCEPTION 'stock_count_lines: baris hanya dapat diubah selama COUNTING (status %)', st
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_count_lines_counting_only';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.id <> OLD.id OR NEW.stock_count_id <> OLD.stock_count_id
       OR NEW.tenant_id <> OLD.tenant_id OR NEW.company_id <> OLD.company_id
       OR NEW.sku_id <> OLD.sku_id OR NEW.location_id <> OLD.location_id
       OR NEW.snapshot_qty <> OLD.snapshot_qty) THEN
    RAISE EXCEPTION 'stock_count_lines: kolom identitas/snapshot tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'stock_count_lines_counting_only';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

DROP TRIGGER IF EXISTS stock_count_lines_counting_only ON stock_count_lines;
CREATE TRIGGER stock_count_lines_counting_only
  BEFORE INSERT OR UPDATE OR DELETE ON stock_count_lines
  FOR EACH ROW EXECUTE FUNCTION stock_count_lines_counting_only();

-- ---------------------------------------------------------------------------
-- 7. RLS (ADR-0029, WITH CHECK = USING sesuai 0008) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
  tbls text[] := ARRAY[
    'inventory_adjustments', 'inventory_adjustment_lines', 'stock_counts', 'stock_count_lines'
  ];
BEGIN
  FOREACH t IN ARRAY tbls LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format('CREATE POLICY %I ON %I USING %s WITH CHECK %s', t || '_tenant_isolation', t, pred, pred);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
      IF t = 'inventory_adjustment_lines' THEN
        -- update draf = ganti baris penuh (kontrak 05 §2.3); trigger 6c menjaga status.
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO app_rw', t);
      ELSE
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO app_rw', t);
      END IF;
    END IF;
  END LOOP;
END;
$$;

COMMIT;
