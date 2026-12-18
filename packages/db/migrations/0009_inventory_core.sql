-- 0009_inventory_core.sql — R1a slice S3a: Inventory inti
--
-- Kontrak: docs/contracts/r1a/04-erd-inventory.md (R1a-05), 05-kontrak-trpc-inventory.md.
-- FR-088, FR-089, FR-090 (layanan), FR-096. ADR-008/009/010/011/017.
--
-- Isi:
--   * warehouses, warehouse_locations (+ IN_TRANSIT dan MAIN per company, backfill §7)
--   * ledger insert-only: inventory_postings, inventory_movements, inventory_cost_ledger,
--     inventory_posting_gl_links
--   * proyeksi: inventory_balances, inventory_balance_details, inventory_cost_balances
--   * inventory_reservations
--   * FK komposit role_assignments.warehouse_id (kewajiban kontrak R0 01)
--   * trigger INV-C1/INV-C2 pada skus (DEF-R1A-05)
--
-- Database menjaga: append-only ledger, tidak ada posting tanpa gl link saat commit,
-- tepat satu lokasi default ACTIVE per gudang saat commit, larangan IN_TRANSIT
-- direservasi, stok/reserved tidak negatif, gudang/lokasi bersaldo tidak dinonaktifkan.
--
-- Nama constraint/trigger dikunci: dipetakan ke kode error (kontrak 05 §4).
-- Trigger memakai ERRCODE check_violation + CONSTRAINT <nama>.
--
-- Forward-only, idempotent (IF NOT EXISTS / DROP … IF EXISTS / ON CONFLICT DO NOTHING).
-- Asumsi role migrator (sama dengan 0005): superuser atau BYPASSRLS — backfill §7
-- membaca companies lintas tenant; tanpa itu migration GAGAL, tidak diam.

\set ON_ERROR_STOP on

BEGIN;

-- Assert migrator lebih dulu: tanpa bypass RLS, backfill §8 dan assert §7 akan
-- membaca 0 baris di bawah FORCE RLS dan lolos kosong. Satu transaksi: gagal di
-- mana pun = tidak ada yang ter-commit.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0009: migrator % wajib superuser atau BYPASSRLS (backfill gudang di bawah FORCE RLS)',
      current_user;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 1. Gudang dan lokasi
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS warehouses (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  branch_id uuid,
  address jsonb,
  warehouse_type text NOT NULL DEFAULT 'PHYSICAL',
  is_sellable boolean NOT NULL DEFAULT true,
  is_default boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT warehouses_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id),
  CONSTRAINT warehouses_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT warehouses_code_uq UNIQUE (tenant_id, company_id, code),
  CONSTRAINT warehouses_branch_fk FOREIGN KEY (tenant_id, company_id, branch_id)
    REFERENCES branches (tenant_id, company_id, id),
  CONSTRAINT warehouses_code_ck CHECK (btrim(code) <> ''),
  CONSTRAINT warehouses_type_ck CHECK (warehouse_type IN ('PHYSICAL', 'IN_TRANSIT')),
  CONSTRAINT warehouses_status_ck CHECK (status IN ('ACTIVE', 'INACTIVE')),
  CONSTRAINT warehouses_address_ck CHECK (address IS NULL OR jsonb_typeof(address) = 'object'),
  CONSTRAINT warehouses_in_transit_ck CHECK (
    warehouse_type = 'PHYSICAL' OR (NOT is_sellable AND NOT is_default AND address IS NULL)
  ),
  CONSTRAINT warehouses_default_ck CHECK (NOT is_default OR (is_sellable AND status = 'ACTIVE'))
);
CREATE UNIQUE INDEX IF NOT EXISTS warehouses_in_transit_uq
  ON warehouses (tenant_id, company_id) WHERE warehouse_type = 'IN_TRANSIT';
CREATE UNIQUE INDEX IF NOT EXISTS warehouses_default_uq
  ON warehouses (tenant_id, company_id) WHERE is_default;

CREATE TABLE IF NOT EXISTS warehouse_locations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  is_system boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'ACTIVE',
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT warehouse_locations_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  -- Target FK komposit movement/detail: lokasi wajib milik gudang yang sama.
  CONSTRAINT warehouse_locations_warehouse_id_uq UNIQUE (tenant_id, company_id, warehouse_id, id),
  CONSTRAINT warehouse_locations_code_uq UNIQUE (tenant_id, company_id, warehouse_id, code),
  CONSTRAINT warehouse_locations_warehouse_fk FOREIGN KEY (tenant_id, company_id, warehouse_id)
    REFERENCES warehouses (tenant_id, company_id, id),
  CONSTRAINT warehouse_locations_code_ck CHECK (btrim(code) <> ''),
  CONSTRAINT warehouse_locations_status_ck CHECK (status IN ('ACTIVE', 'INACTIVE')),
  CONSTRAINT warehouse_locations_default_ck CHECK (NOT is_default OR status = 'ACTIVE')
);
CREATE UNIQUE INDEX IF NOT EXISTS warehouse_locations_default_uq
  ON warehouse_locations (tenant_id, company_id, warehouse_id) WHERE is_default;

-- ---------------------------------------------------------------------------
-- 2. Ledger insert-only
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_postings (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  posting_type text NOT NULL,
  source_type text NOT NULL,
  source_id uuid NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  occurred_at timestamptz NOT NULL,
  document_date date NOT NULL,
  posted_at timestamptz NOT NULL DEFAULT now(),
  -- FK ke accounting_periods ditambahkan migration S3b (kontrak 04 §8).
  effective_period_id uuid NOT NULL,
  reversal_of_posting_id uuid,
  created_by uuid NOT NULL,
  correlation_id uuid NOT NULL,
  CONSTRAINT inventory_postings_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id),
  CONSTRAINT inventory_postings_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT inventory_postings_idempotency_uq
    UNIQUE (tenant_id, company_id, posting_type, idempotency_key),
  CONSTRAINT inventory_postings_reversal_fk FOREIGN KEY (tenant_id, company_id, reversal_of_posting_id)
    REFERENCES inventory_postings (tenant_id, company_id, id),
  CONSTRAINT inventory_postings_type_ck CHECK (posting_type IN (
    'RECEIPT', 'ISSUE', 'TRANSFER_DISPATCH', 'TRANSFER_RECEIPT', 'TRANSFER_DISCREPANCY',
    'TRANSFER_RECALL', 'ADJUSTMENT', 'STOCK_COUNT', 'OPENING_BALANCE', 'RETURN',
    'SUPPLIER_RETURN', 'REVERSAL'
  )),
  CONSTRAINT inventory_postings_reversal_ck CHECK (
    (posting_type = 'REVERSAL') = (reversal_of_posting_id IS NOT NULL)
  ),
  CONSTRAINT inventory_postings_hash_ck CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT inventory_postings_key_ck CHECK (length(idempotency_key) BETWEEN 1 AND 200)
);

CREATE TABLE IF NOT EXISTS inventory_movements (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  inventory_posting_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  location_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  lot_id uuid,
  stock_transfer_id uuid,
  stock_transfer_line_id uuid,
  movement_type text NOT NULL,
  quantity_delta numeric(20,6) NOT NULL,
  reversal_of_id uuid,
  source_type text NOT NULL,
  source_id uuid NOT NULL,
  source_line_id uuid,
  posted_at timestamptz NOT NULL DEFAULT now(),
  document_date date NOT NULL,
  created_by uuid NOT NULL,
  correlation_id uuid NOT NULL,
  CONSTRAINT inventory_movements_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT inventory_movements_posting_fk FOREIGN KEY (tenant_id, company_id, inventory_posting_id)
    REFERENCES inventory_postings (tenant_id, company_id, id),
  CONSTRAINT inventory_movements_location_fk
    FOREIGN KEY (tenant_id, company_id, warehouse_id, location_id)
    REFERENCES warehouse_locations (tenant_id, company_id, warehouse_id, id),
  CONSTRAINT inventory_movements_sku_fk FOREIGN KEY (tenant_id, company_id, sku_id)
    REFERENCES skus (tenant_id, company_id, id),
  CONSTRAINT inventory_movements_reversal_fk FOREIGN KEY (tenant_id, company_id, reversal_of_id)
    REFERENCES inventory_movements (tenant_id, company_id, id),
  -- DEF-R1A-16: location_id ikut unique key.
  CONSTRAINT inventory_movements_posting_uq UNIQUE NULLS NOT DISTINCT
    (inventory_posting_id, warehouse_id, location_id, sku_id, lot_id, stock_transfer_line_id, movement_type),
  CONSTRAINT inventory_movements_qty_nonzero_ck CHECK (quantity_delta <> 0),
  CONSTRAINT inventory_movements_type_ck CHECK (movement_type IN (
    'OPENING_IN', 'RECEIPT_IN', 'ISSUE_OUT', 'TRANSFER_DISPATCH_OUT', 'TRANSFER_DISPATCH_IN',
    'TRANSFER_RECEIPT_OUT', 'TRANSFER_RECEIPT_IN', 'TRANSFER_DISCREPANCY_OUT',
    'TRANSFER_RECALL_OUT', 'TRANSFER_RECALL_IN', 'ADJUSTMENT_IN', 'ADJUSTMENT_OUT',
    'RETURN_IN', 'SUPPLIER_RETURN_OUT', 'REVERSAL'
  )),
  -- Arah dari movement_type: *_IN positif, *_OUT negatif; REVERSAL bebas (kebalikan asal).
  CONSTRAINT inventory_movements_sign_ck CHECK (
    movement_type = 'REVERSAL'
    OR (movement_type LIKE '%\_IN' AND quantity_delta > 0)
    OR (movement_type LIKE '%\_OUT' AND quantity_delta < 0)
  ),
  CONSTRAINT inventory_movements_r1a_null_ck CHECK (
    lot_id IS NULL AND stock_transfer_id IS NULL AND stock_transfer_line_id IS NULL
  )
);
CREATE INDEX IF NOT EXISTS inventory_movements_pool_idx
  ON inventory_movements (tenant_id, company_id, warehouse_id, sku_id, id);
CREATE INDEX IF NOT EXISTS inventory_movements_sku_idx
  ON inventory_movements (tenant_id, company_id, sku_id);
CREATE INDEX IF NOT EXISTS inventory_movements_posted_idx
  ON inventory_movements (tenant_id, company_id, posted_at DESC, id DESC);

-- ---------------------------------------------------------------------------
-- 3. Proyeksi
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_balances (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  quantity_on_hand numeric(20,6) NOT NULL DEFAULT 0,
  quantity_reserved numeric(20,6) NOT NULL DEFAULT 0,
  quantity_available numeric(20,6) GENERATED ALWAYS AS (quantity_on_hand - quantity_reserved) STORED,
  version bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_balances_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT inventory_balances_pool_uq UNIQUE (tenant_id, company_id, warehouse_id, sku_id),
  CONSTRAINT inventory_balances_warehouse_fk FOREIGN KEY (tenant_id, company_id, warehouse_id)
    REFERENCES warehouses (tenant_id, company_id, id),
  CONSTRAINT inventory_balances_sku_fk FOREIGN KEY (tenant_id, company_id, sku_id)
    REFERENCES skus (tenant_id, company_id, id),
  CONSTRAINT inventory_balances_on_hand_ck CHECK (quantity_on_hand >= 0),
  CONSTRAINT inventory_balances_reserved_ck CHECK (
    quantity_reserved >= 0 AND quantity_reserved <= quantity_on_hand
  )
);

CREATE TABLE IF NOT EXISTS inventory_balance_details (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  location_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  lot_id uuid,
  stock_transfer_id uuid,
  quantity_on_hand numeric(20,6) NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_balance_details_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT inventory_balance_details_grain_uq UNIQUE NULLS NOT DISTINCT
    (tenant_id, company_id, warehouse_id, location_id, sku_id, lot_id, stock_transfer_id),
  CONSTRAINT inventory_balance_details_location_fk
    FOREIGN KEY (tenant_id, company_id, warehouse_id, location_id)
    REFERENCES warehouse_locations (tenant_id, company_id, warehouse_id, id),
  CONSTRAINT inventory_balance_details_pool_fk FOREIGN KEY (tenant_id, company_id, warehouse_id, sku_id)
    REFERENCES inventory_balances (tenant_id, company_id, warehouse_id, sku_id),
  CONSTRAINT inventory_balance_details_on_hand_ck CHECK (quantity_on_hand >= 0),
  CONSTRAINT inventory_balance_details_r1a_null_ck CHECK (lot_id IS NULL AND stock_transfer_id IS NULL)
);

CREATE TABLE IF NOT EXISTS inventory_cost_ledger (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  inventory_posting_id uuid NOT NULL,
  inventory_movement_id uuid,
  quantity_delta numeric(20,6) NOT NULL,
  value_delta numeric(19,4) NOT NULL,
  unit_cost numeric(24,8),
  balance_quantity_after numeric(20,6) NOT NULL,
  balance_value_after numeric(19,4) NOT NULL,
  average_cost_after numeric(24,8) NOT NULL,
  transaction_type text NOT NULL,
  reversal_of_id bigint,
  posted_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  CONSTRAINT inventory_cost_ledger_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT inventory_cost_ledger_movement_uq UNIQUE (inventory_movement_id),
  CONSTRAINT inventory_cost_ledger_posting_fk FOREIGN KEY (tenant_id, company_id, inventory_posting_id)
    REFERENCES inventory_postings (tenant_id, company_id, id),
  CONSTRAINT inventory_cost_ledger_movement_fk FOREIGN KEY (tenant_id, company_id, inventory_movement_id)
    REFERENCES inventory_movements (tenant_id, company_id, id),
  CONSTRAINT inventory_cost_ledger_reversal_fk FOREIGN KEY (tenant_id, company_id, reversal_of_id)
    REFERENCES inventory_cost_ledger (tenant_id, company_id, id),
  CONSTRAINT inventory_cost_ledger_pool_fk FOREIGN KEY (tenant_id, company_id, warehouse_id, sku_id)
    REFERENCES inventory_balances (tenant_id, company_id, warehouse_id, sku_id),
  CONSTRAINT inventory_cost_ledger_value_only_ck CHECK (
    (inventory_movement_id IS NULL) = (quantity_delta = 0)
  ),
  CONSTRAINT inventory_cost_ledger_after_ck CHECK (
    balance_quantity_after >= 0 AND balance_value_after >= 0 AND average_cost_after >= 0
  ),
  CONSTRAINT inventory_cost_ledger_type_ck CHECK (transaction_type IN (
    'RECEIPT', 'ISSUE', 'TRANSFER_DISPATCH', 'TRANSFER_RECEIPT', 'TRANSFER_DISCREPANCY',
    'TRANSFER_RECALL', 'ADJUSTMENT', 'STOCK_COUNT', 'OPENING_BALANCE', 'RETURN',
    'SUPPLIER_RETURN', 'REVERSAL', 'LANDED_COST'
  ))
);
CREATE INDEX IF NOT EXISTS inventory_cost_ledger_pool_idx
  ON inventory_cost_ledger (tenant_id, company_id, warehouse_id, sku_id, id);
CREATE INDEX IF NOT EXISTS inventory_cost_ledger_posting_idx
  ON inventory_cost_ledger (tenant_id, company_id, inventory_posting_id);

CREATE TABLE IF NOT EXISTS inventory_cost_balances (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  inventory_value numeric(19,4) NOT NULL DEFAULT 0,
  average_cost numeric(24,8) NOT NULL DEFAULT 0,
  -- NULL = pool belum pernah punya average cost (penanda inventory.cost.set, 3.1.14.2).
  last_cost_ledger_id bigint,
  version bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- TIDAK ADA kolom quantity (ADR-009, L-5).
  CONSTRAINT inventory_cost_balances_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT inventory_cost_balances_pool_uq UNIQUE (tenant_id, company_id, warehouse_id, sku_id),
  CONSTRAINT inventory_cost_balances_pool_fk FOREIGN KEY (tenant_id, company_id, warehouse_id, sku_id)
    REFERENCES inventory_balances (tenant_id, company_id, warehouse_id, sku_id),
  CONSTRAINT inventory_cost_balances_last_ledger_fk FOREIGN KEY (tenant_id, company_id, last_cost_ledger_id)
    REFERENCES inventory_cost_ledger (tenant_id, company_id, id),
  CONSTRAINT inventory_cost_balances_value_ck CHECK (inventory_value >= 0 AND average_cost >= 0)
);

CREATE TABLE IF NOT EXISTS inventory_posting_gl_links (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  inventory_posting_id uuid NOT NULL,
  posting_purpose text NOT NULL,
  -- FK ke journal_entries + CHECK daftar posting_purpose ditambahkan migration S3b.
  journal_entry_id uuid,
  skip_reason text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_posting_gl_links_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT inventory_posting_gl_links_purpose_uq
    UNIQUE (tenant_id, company_id, inventory_posting_id, posting_purpose),
  CONSTRAINT inventory_posting_gl_links_posting_fk
    FOREIGN KEY (tenant_id, company_id, inventory_posting_id)
    REFERENCES inventory_postings (tenant_id, company_id, id),
  CONSTRAINT inventory_posting_gl_links_xor_ck CHECK ((journal_entry_id IS NULL) <> (skip_reason IS NULL)),
  CONSTRAINT inventory_posting_gl_links_skip_ck CHECK (skip_reason IS NULL OR skip_reason IN ('NO_GL_IMPACT'))
);

-- ---------------------------------------------------------------------------
-- 4. Reservasi (3.1.12.5)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_reservations (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  source_type text NOT NULL,
  source_id uuid NOT NULL,
  quantity numeric(20,6) NOT NULL,
  quantity_consumed numeric(20,6) NOT NULL DEFAULT 0,
  quantity_released numeric(20,6) NOT NULL DEFAULT 0,
  quantity_remaining numeric(20,6)
    GENERATED ALWAYS AS (quantity - quantity_consumed - quantity_released) STORED,
  status text NOT NULL DEFAULT 'ACTIVE',
  expires_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inventory_reservations_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT inventory_reservations_pool_fk FOREIGN KEY (tenant_id, company_id, warehouse_id, sku_id)
    REFERENCES inventory_balances (tenant_id, company_id, warehouse_id, sku_id),
  CONSTRAINT inventory_reservations_source_type_ck CHECK (
    source_type IN ('ORDER_LINE', 'MARKETPLACE_ORDER_LINE', 'PRODUCTION_ORDER')
  ),
  CONSTRAINT inventory_reservations_qty_ck CHECK (
    quantity > 0 AND quantity_consumed >= 0 AND quantity_released >= 0
    AND quantity - quantity_consumed - quantity_released >= 0
  ),
  CONSTRAINT inventory_reservations_status_ck CHECK (
    status IN ('ACTIVE', 'CLOSED')
    AND (status = 'CLOSED') = (quantity - quantity_consumed - quantity_released = 0)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS inventory_reservations_active_uq
  ON inventory_reservations (tenant_id, company_id, source_type, source_id, warehouse_id)
  WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS inventory_reservations_pool_idx
  ON inventory_reservations (tenant_id, company_id, warehouse_id, sku_id) WHERE status = 'ACTIVE';

-- ---------------------------------------------------------------------------
-- 5. Trigger
-- ---------------------------------------------------------------------------

-- 5a. Ledger append-only (AT-INV-03): UPDATE/DELETE ditolak dari role mana pun.
CREATE OR REPLACE FUNCTION inventory_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% bersifat append-only: % ditolak', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_append_only';
END;
$$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'inventory_postings', 'inventory_movements', 'inventory_cost_ledger', 'inventory_posting_gl_links'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_append_only', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION inventory_append_only()',
      t || '_append_only', t
    );
  END LOOP;
END;
$$;

-- 5b. Tidak ada posting tanpa hasil langkah 8 (kontrak 04 §3): diperiksa saat commit.
CREATE OR REPLACE FUNCTION inventory_posting_gl_required() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM inventory_posting_gl_links l
     WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id
       AND l.inventory_posting_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'inventory_postings %: tidak ada inventory_posting_gl_links', NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_posting_gl_required';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS inventory_posting_gl_required ON inventory_postings;
CREATE CONSTRAINT TRIGGER inventory_posting_gl_required
  AFTER INSERT ON inventory_postings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION inventory_posting_gl_required();

-- 5c. Movement di IN_TRANSIT (3.1.12.6 butir 6, 9.6).
CREATE OR REPLACE FUNCTION inventory_in_transit_movement() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  w_type text;
  w_status text;
  l_status text;
  s_track boolean;
BEGIN
  -- FOR SHARE: lapisan kedua penutup race dengan nonaktifkan gudang/lokasi dan
  -- ubah track_inventory (kontrak 04 §3; lapisan pertama di mesin posting).
  SELECT warehouse_type, status INTO w_type, w_status FROM warehouses
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.warehouse_id
   FOR SHARE;
  SELECT status INTO l_status FROM warehouse_locations
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id
     AND warehouse_id = NEW.warehouse_id AND id = NEW.location_id
   FOR SHARE;
  SELECT track_inventory INTO s_track FROM skus
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.sku_id
   FOR SHARE;
  IF w_status IS DISTINCT FROM 'ACTIVE' OR l_status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'movement ke gudang/lokasi yang tidak ACTIVE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_movement_target_active';
  END IF;
  IF s_track IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'movement untuk SKU tanpa track_inventory ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_movement_sku_tracked';
  END IF;
  IF w_type = 'IN_TRANSIT' THEN
    IF NEW.movement_type NOT IN (
         'TRANSFER_DISPATCH_IN', 'TRANSFER_RECEIPT_OUT', 'TRANSFER_DISCREPANCY_OUT',
         'TRANSFER_RECALL_OUT', 'REVERSAL')
       OR NEW.stock_transfer_id IS NULL THEN
      RAISE EXCEPTION 'movement % tidak diizinkan di gudang IN_TRANSIT', NEW.movement_type
        USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_in_transit_movement';
    END IF;
  ELSIF NEW.stock_transfer_id IS NOT NULL THEN
    RAISE EXCEPTION 'stock_transfer_id wajib NULL untuk gudang fisik'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_in_transit_movement';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS inventory_movements_in_transit ON inventory_movements;
CREATE TRIGGER inventory_movements_in_transit
  BEFORE INSERT ON inventory_movements
  FOR EACH ROW EXECUTE FUNCTION inventory_in_transit_movement();

-- 5d. IN_TRANSIT tidak pernah punya reserved.
CREATE OR REPLACE FUNCTION inventory_in_transit_reserved() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.quantity_reserved > 0 AND EXISTS (
    SELECT 1 FROM warehouses w
     WHERE w.tenant_id = NEW.tenant_id AND w.company_id = NEW.company_id
       AND w.id = NEW.warehouse_id AND w.warehouse_type = 'IN_TRANSIT'
  ) THEN
    RAISE EXCEPTION 'gudang IN_TRANSIT tidak dapat punya quantity_reserved'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_in_transit_reserved';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS inventory_balances_in_transit_reserved ON inventory_balances;
CREATE TRIGGER inventory_balances_in_transit_reserved
  BEFORE INSERT OR UPDATE ON inventory_balances
  FOR EACH ROW EXECUTE FUNCTION inventory_in_transit_reserved();

-- 5d'. Kunci grain proyeksi tidak dapat diubah: proyeksi diperbarui di tempat,
-- tidak dipindah ke pool lain (mencegah reserved dipindah ke IN_TRANSIT, dsb.).
CREATE OR REPLACE FUNCTION inventory_projection_key_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - ARRAY['quantity_on_hand', 'quantity_reserved', 'quantity_available',
        'inventory_value', 'average_cost', 'last_cost_ledger_id', 'version', 'updated_at'])
     IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['quantity_on_hand', 'quantity_reserved', 'quantity_available',
        'inventory_value', 'average_cost', 'last_cost_ledger_id', 'version', 'updated_at']) THEN
    RAISE EXCEPTION '%: kolom kunci proyeksi tidak dapat diubah', TG_TABLE_NAME
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_projection_key_immutable';
  END IF;
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['inventory_balances', 'inventory_balance_details', 'inventory_cost_balances'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_key_immutable', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION inventory_projection_key_immutable()',
      t || '_key_immutable', t
    );
  END LOOP;
END;
$$;

-- 5e. Reservasi: gudang wajib PHYSICAL, sellable, ACTIVE (3.1.12.5 butir 8, K-S3-6).
CREATE OR REPLACE FUNCTION inventory_reservation_warehouse() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM warehouses w
     WHERE w.tenant_id = NEW.tenant_id AND w.company_id = NEW.company_id AND w.id = NEW.warehouse_id
       AND w.warehouse_type = 'PHYSICAL' AND w.is_sellable AND w.status = 'ACTIVE'
  ) THEN
    RAISE EXCEPTION 'reservasi hanya pada gudang PHYSICAL, sellable, ACTIVE'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_reservation_warehouse';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS inventory_reservations_warehouse ON inventory_reservations;
CREATE TRIGGER inventory_reservations_warehouse
  BEFORE INSERT ON inventory_reservations
  FOR EACH ROW EXECUTE FUNCTION inventory_reservation_warehouse();

-- 5f. Reservasi: identitas dan quantity tetap; consumed/released hanya naik.
CREATE OR REPLACE FUNCTION inventory_reservation_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id
     OR NEW.sku_id IS DISTINCT FROM OLD.sku_id
     OR NEW.source_type IS DISTINCT FROM OLD.source_type
     OR NEW.source_id IS DISTINCT FROM OLD.source_id
     OR NEW.quantity IS DISTINCT FROM OLD.quantity
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.quantity_consumed < OLD.quantity_consumed
     OR NEW.quantity_released < OLD.quantity_released
     OR (OLD.status = 'CLOSED' AND NEW.status <> 'CLOSED') THEN
    RAISE EXCEPTION 'inventory_reservations: perubahan tidak diizinkan'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'inventory_reservation_immutable';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS inventory_reservations_immutable ON inventory_reservations;
CREATE TRIGGER inventory_reservations_immutable
  BEFORE UPDATE ON inventory_reservations
  FOR EACH ROW EXECUTE FUNCTION inventory_reservation_immutable();

-- 5g. Gudang.
CREATE OR REPLACE FUNCTION warehouses_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.warehouse_type IS DISTINCT FROM OLD.warehouse_type
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION 'warehouses: tipe/pemilik gudang tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'warehouse_type_immutable';
  END IF;
  IF OLD.warehouse_type = 'IN_TRANSIT' AND (
       NEW.code IS DISTINCT FROM OLD.code
       OR NEW.branch_id IS DISTINCT FROM OLD.branch_id
       OR NEW.address IS DISTINCT FROM OLD.address
       OR NEW.is_sellable IS DISTINCT FROM OLD.is_sellable
       OR NEW.is_default IS DISTINCT FROM OLD.is_default
       OR NEW.status IS DISTINCT FROM OLD.status) THEN
    RAISE EXCEPTION 'warehouses: gudang IN_TRANSIT hanya dapat diganti namanya'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'warehouse_in_transit_locked';
  END IF;
  IF OLD.status = 'ACTIVE' AND NEW.status = 'INACTIVE' AND (
       EXISTS (SELECT 1 FROM inventory_balances b
                WHERE b.tenant_id = NEW.tenant_id AND b.company_id = NEW.company_id
                  AND b.warehouse_id = NEW.id AND (b.quantity_on_hand > 0 OR b.quantity_reserved > 0))
       OR EXISTS (SELECT 1 FROM inventory_reservations r
                   WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id
                     AND r.warehouse_id = NEW.id AND r.status = 'ACTIVE')) THEN
    RAISE EXCEPTION 'warehouses: gudang bersaldo atau bereservasi tidak dapat dinonaktifkan'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'warehouse_inactive_with_stock';
  END IF;
  IF OLD.is_sellable AND NOT NEW.is_sellable AND EXISTS (
       SELECT 1 FROM inventory_reservations r
        WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id
          AND r.warehouse_id = NEW.id AND r.status = 'ACTIVE') THEN
    RAISE EXCEPTION 'warehouses: gudang dengan reservasi aktif tidak dapat dibuat non-sellable'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'warehouse_unsellable_with_reservations';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS warehouses_guard ON warehouses;
CREATE TRIGGER warehouses_guard
  BEFORE UPDATE ON warehouses
  FOR EACH ROW EXECUTE FUNCTION warehouses_guard();

-- 5h. Lokasi.
CREATE OR REPLACE FUNCTION warehouse_locations_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id
     OR NEW.is_system IS DISTINCT FROM OLD.is_system
     OR (OLD.is_system AND (
           NEW.code IS DISTINCT FROM OLD.code
           OR NEW.name IS DISTINCT FROM OLD.name
           OR NEW.is_default IS DISTINCT FROM OLD.is_default
           OR NEW.status IS DISTINCT FROM OLD.status)) THEN
    RAISE EXCEPTION 'warehouse_locations: lokasi sistem/pemilik lokasi tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'location_system_locked';
  END IF;
  IF OLD.status = 'ACTIVE' AND NEW.status = 'INACTIVE' AND EXISTS (
       SELECT 1 FROM inventory_balance_details d
        WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id
          AND d.warehouse_id = NEW.warehouse_id AND d.location_id = NEW.id
          AND d.quantity_on_hand > 0) THEN
    RAISE EXCEPTION 'warehouse_locations: lokasi bersaldo tidak dapat dinonaktifkan'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'location_inactive_with_stock';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS warehouse_locations_guard ON warehouse_locations;
CREATE TRIGGER warehouse_locations_guard
  BEFORE UPDATE ON warehouse_locations
  FOR EACH ROW EXECUTE FUNCTION warehouse_locations_guard();

-- Lokasi sistem ⇔ gudang IN_TRANSIT (3.1.12.3: satu lokasi sistem IN_TRANSIT).
CREATE OR REPLACE FUNCTION warehouse_locations_system_match() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  w_type text;
BEGIN
  SELECT warehouse_type INTO w_type FROM warehouses
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.warehouse_id;
  IF (w_type = 'IN_TRANSIT') IS DISTINCT FROM NEW.is_system THEN
    RAISE EXCEPTION 'lokasi sistem hanya dan wajib untuk gudang IN_TRANSIT'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'location_system_locked';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS warehouse_locations_system_match ON warehouse_locations;
CREATE TRIGGER warehouse_locations_system_match
  BEFORE INSERT ON warehouse_locations
  FOR EACH ROW EXECUTE FUNCTION warehouse_locations_system_match();

-- 5i. Tepat satu lokasi default ACTIVE per gudang, diperiksa saat commit (N-1).
CREATE OR REPLACE FUNCTION location_default_required() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n FROM warehouse_locations l
   WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id
     AND l.warehouse_id = NEW.warehouse_id AND l.is_default AND l.status = 'ACTIVE';
  IF n <> 1 THEN
    RAISE EXCEPTION 'gudang % wajib punya tepat satu lokasi default ACTIVE (ada %)', NEW.warehouse_id, n
      USING ERRCODE = 'check_violation', CONSTRAINT = 'location_default_required';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS location_default_required ON warehouse_locations;
CREATE CONSTRAINT TRIGGER location_default_required
  AFTER INSERT OR UPDATE ON warehouse_locations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION location_default_required();

-- Gudang baru tanpa lokasi juga dijaga: dibuat lewat INSERT gudang lalu lokasi dalam
-- transaksi yang sama; diperiksa saat commit.
CREATE OR REPLACE FUNCTION warehouse_location_required() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM warehouse_locations l
     WHERE l.tenant_id = NEW.tenant_id AND l.company_id = NEW.company_id
       AND l.warehouse_id = NEW.id AND l.is_default AND l.status = 'ACTIVE'
  ) THEN
    RAISE EXCEPTION 'gudang % wajib punya lokasi default ACTIVE', NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'location_default_required';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS warehouse_location_required ON warehouses;
CREATE CONSTRAINT TRIGGER warehouse_location_required
  AFTER INSERT ON warehouses
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION warehouse_location_required();

-- 5j. INV-C1/INV-C2 → trigger (DEF-R1A-05, AT-SKU-01).
CREATE OR REPLACE FUNCTION sku_inventory_fields_locked() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.track_inventory IS DISTINCT FROM OLD.track_inventory
      OR NEW.base_uom_id IS DISTINCT FROM OLD.base_uom_id)
     AND EXISTS (
       SELECT 1 FROM inventory_movements m
        WHERE m.tenant_id = OLD.tenant_id AND m.company_id = OLD.company_id AND m.sku_id = OLD.id
     ) THEN
    RAISE EXCEPTION 'skus: track_inventory/base_uom_id tidak dapat diubah setelah ada movement'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'sku_inventory_fields_locked';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS skus_inventory_fields_locked ON skus;
CREATE TRIGGER skus_inventory_fields_locked
  BEFORE UPDATE OF track_inventory, base_uom_id ON skus
  FOR EACH ROW EXECUTE FUNCTION sku_inventory_fields_locked();

-- ---------------------------------------------------------------------------
-- 6. RLS (ADR-0029, WITH CHECK = USING sesuai 0008) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
  tbls text[] := ARRAY[
    'warehouses', 'warehouse_locations', 'inventory_postings', 'inventory_movements',
    'inventory_balances', 'inventory_balance_details', 'inventory_cost_ledger',
    'inventory_cost_balances', 'inventory_posting_gl_links', 'inventory_reservations'
  ];
  insert_only text[] := ARRAY[
    'inventory_postings', 'inventory_movements', 'inventory_cost_ledger', 'inventory_posting_gl_links'
  ];
BEGIN
  FOREACH t IN ARRAY tbls LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format('CREATE POLICY %I ON %I USING %s WITH CHECK %s', t || '_tenant_isolation', t, pred, pred);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM app_rw', t);
      IF t = ANY (insert_only) THEN
        EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO app_rw', t);
      ELSE
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO app_rw', t);
      END IF;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    -- inventory_cost_ledger.id = identity: INSERT butuh USAGE pada sequence-nya.
    EXECUTE format(
      'GRANT USAGE ON SEQUENCE %s TO app_rw',
      pg_get_serial_sequence('public.inventory_cost_ledger', 'id')
    );
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. role_assignments.warehouse_id → warehouses (kontrak R0 01 "FK menyusul di R1a")
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'role_assignments_warehouse_fk'
  ) THEN
    -- Sebelum tabel gudang ada, tidak mungkin ada assignment WAREHOUSE yang sah.
    IF EXISTS (SELECT 1 FROM role_assignments WHERE scope_type = 'WAREHOUSE') THEN
      RAISE EXCEPTION '0009: role_assignments scope WAREHOUSE sudah berisi baris sebelum FK gudang dibuat';
    END IF;
    ALTER TABLE role_assignments
      ADD CONSTRAINT role_assignments_warehouse_fk
      FOREIGN KEY (tenant_id, company_id, warehouse_id)
      REFERENCES warehouses (tenant_id, company_id, id);
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. Backfill: IN_TRANSIT + MAIN per company (kontrak 04 §7, DEF-R1A-17)
-- ---------------------------------------------------------------------------
-- Migrator sudah dipastikan superuser/BYPASSRLS di awal, jadi RLS tidak berlaku dan
-- set_config per company tidak diperlukan; idempotensi lewat IF NOT EXISTS per gudang.
-- id memakai gen_random_uuid() (v4): PostgreSQL tidak punya UUIDv7 bawaan; P-1 hanya
-- mensyaratkan tipe uuid. Baris baru dari aplikasi tetap UUIDv7.
DO $$
DECLARE
  sys_actor constant uuid := '00000000-0000-7000-8000-000000000000';
  c record;
  w_id uuid;
  n_company integer;
  n_transit integer;
BEGIN
  FOR c IN SELECT tenant_id, id FROM companies LOOP
    IF NOT EXISTS (
      SELECT 1 FROM warehouses
       WHERE tenant_id = c.tenant_id AND company_id = c.id AND warehouse_type = 'IN_TRANSIT'
    ) THEN
      w_id := gen_random_uuid();
      INSERT INTO warehouses (id, tenant_id, company_id, code, name, warehouse_type,
                              is_sellable, is_default, created_by)
      VALUES (w_id, c.tenant_id, c.id, 'IN-TRANSIT', 'Dalam Perjalanan', 'IN_TRANSIT',
              false, false, sys_actor);
      INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
                                       is_default, is_system, created_by)
      VALUES (gen_random_uuid(), c.tenant_id, c.id, w_id, 'IN-TRANSIT', 'Dalam Perjalanan',
              true, true, sys_actor);
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM warehouses
       WHERE tenant_id = c.tenant_id AND company_id = c.id AND warehouse_type = 'PHYSICAL'
    ) THEN
      w_id := gen_random_uuid();
      INSERT INTO warehouses (id, tenant_id, company_id, code, name, warehouse_type,
                              is_sellable, is_default, created_by)
      VALUES (w_id, c.tenant_id, c.id, 'MAIN', 'Gudang Utama', 'PHYSICAL', true, true, sys_actor);
      INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
                                       is_default, is_system, created_by)
      VALUES (gen_random_uuid(), c.tenant_id, c.id, w_id, 'MAIN', 'Utama', true, false, sys_actor);
    END IF;
  END LOOP;

  SELECT count(*) INTO n_company FROM companies;
  SELECT count(*) INTO n_transit FROM warehouses WHERE warehouse_type = 'IN_TRANSIT';
  IF n_company <> n_transit THEN
    RAISE EXCEPTION '0009: backfill tidak lengkap (% company, % gudang IN_TRANSIT)', n_company, n_transit;
  END IF;
END;
$$;

COMMIT;
