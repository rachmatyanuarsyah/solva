-- 0021_fulfillment.sql — R1a slice S7a: fulfillment, handover, invoice, pembatalan per qty.
--
-- Kontrak: docs/contracts/r1a/11-kontrak-fulfillment.md §2. FR-059, FR-074, FR-075, FR-108,
-- DEC-R1A-38–43, DEF-R1A-87/88.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. order_lines.qty_cancelled (≥ 0, ≤ qty, hanya naik); order_lines_immutable membolehkan
--      kolom itu saja untuk order non-DRAFT; grant UPDATE kolom.
--   3. orders_transition: CONFIRMED → IN_FULFILLMENT; IN_FULFILLMENT → PARTIALLY_FULFILLED |
--      FULFILLED | CANCELLED; PARTIALLY_FULFILLED → FULFILLED (11 §2.4, DEF-R1A-88).
--   4. fulfillments + penjaga transisi (11 §2.1); fulfillment_lines + penjaga qty (§2.2);
--      fulfillment_events append-only (§2.3).
--   5. cost_snapshots (Costing, append-only, §2.5).
--   6. sales_invoices + sales_invoice_lines (Accounting, append-only, §2.6).
--   7. refunds_reason_ck + LINE_CANCELLED (§2.8); refunds_source_ck / refunds_closing_uq tetap.
--      inventory_posting_gl_links_purpose_ck + P-03 (jurnal COGS handover, §5 butir 5).
--   8. RLS FORCE + grant app_rw (§2.8). Tanpa BYPASSRLS atau SECURITY DEFINER baru.
--
-- Nomor FUL-/INV- dialokasikan lewat ensureDocumentSequence + allocateDocumentNumbers (pola
-- SO-), jadi baris document_sequences dibuat saat nomor pertama; tanpa backfill.
--
-- Forward-only, idempotent.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0021: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 2. order_lines.qty_cancelled (11 §2.4)
-- ---------------------------------------------------------------------------
ALTER TABLE order_lines ADD COLUMN IF NOT EXISTS qty_cancelled numeric(20, 6) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_lines_qty_cancelled_ck'
                   AND conrelid = 'order_lines'::regclass) THEN
    ALTER TABLE order_lines ADD CONSTRAINT order_lines_qty_cancelled_ck
      CHECK (qty_cancelled >= 0 AND qty_cancelled <= qty);
  END IF;
END;
$$;

-- Sama dengan 0019, ditambah: order non-DRAFT hanya boleh menaikkan qty_cancelled.
CREATE OR REPLACE FUNCTION order_lines_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['qty_cancelled']::text[];
  order_status text;
BEGIN
  -- Baris order DRAFT boleh diubah/dihapus (10 §7.3); order dikunci agar status tidak berubah
  -- di tengah pengeditan. Lock order diambil SETELAH lock baris; aman karena setiap pemanggil
  -- mengunci orders FOR UPDATE lebih dulu (11 §1.2) — pemanggil baru wajib mengikuti urutan itu.
  -- FOR NO KEY UPDATE (bukan FOR SHARE): dua pengeditan baris draft yang sama lalu
  -- memperbarui header tidak saling menunggu upgrade kunci (deadlock).
  SELECT status INTO order_status FROM orders
   WHERE tenant_id = OLD.tenant_id AND company_id = OLD.company_id AND id = OLD.order_id
   FOR NO KEY UPDATE;
  IF order_status = 'DRAFT' THEN
    -- Reservasi dibuat saat ditempatkan (status berubah lebih dulu); baris draft yang sudah
    -- punya reservasi aktif tidak boleh diubah/dihapus (reservasi yatim / salah ukuran).
    IF EXISTS (
      SELECT 1 FROM inventory_reservations r
       WHERE r.tenant_id = OLD.tenant_id AND r.company_id = OLD.company_id
         AND r.source_type = 'ORDER_LINE' AND r.source_id = OLD.id AND r.status = 'ACTIVE'
    ) THEN
      RAISE EXCEPTION 'order_lines: baris draft punya reservasi aktif'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'order_lines_immutable';
    END IF;
    IF TG_OP = 'UPDATE' AND (NEW.order_id, NEW.tenant_id, NEW.company_id, NEW.id)
         IS DISTINCT FROM (OLD.order_id, OLD.tenant_id, OLD.company_id, OLD.id) THEN
      RAISE EXCEPTION 'order_lines: identitas baris tidak dapat diubah'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'order_lines_immutable';
    END IF;
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    IF NEW.qty_cancelled <> 0 THEN
      RAISE EXCEPTION 'order_lines: baris draft tanpa qty batal'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'order_lines_immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'order_lines: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'order_lines_immutable';
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'order_lines: baris order tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'order_lines_immutable';
  END IF;
  -- Pembatalan per qty (11 §6) hanya menambah, dan hanya untuk order yang sedang dipenuhi.
  IF NEW.qty_cancelled < OLD.qty_cancelled THEN
    RAISE EXCEPTION 'order_lines: qty_cancelled hanya dapat naik'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'order_lines_immutable';
  END IF;
  IF NEW.qty_cancelled <> OLD.qty_cancelled
     AND order_status NOT IN ('CONFIRMED', 'IN_FULFILLMENT', 'PARTIALLY_FULFILLED') THEN
    RAISE EXCEPTION 'order_lines: qty batal hanya untuk order % yang sedang dipenuhi', order_status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'order_lines_immutable';
  END IF;
  RETURN NEW;
END;
$$;

-- Baris baru selalu tanpa qty batal (checkout, draft order manual).
CREATE OR REPLACE FUNCTION order_lines_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.qty_cancelled <> 0 THEN
    RAISE EXCEPTION 'order_lines: baris baru tanpa qty batal'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'order_lines_immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS order_lines_insert_guard ON order_lines;
CREATE TRIGGER order_lines_insert_guard
  BEFORE INSERT ON order_lines
  FOR EACH ROW EXECUTE FUNCTION order_lines_insert_guard();

-- ---------------------------------------------------------------------------
-- 3. orders_transition (11 §2.4)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION orders_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status, NEW.status) IN (
    ('DRAFT', 'PLACED'), ('DRAFT', 'CANCELLED'),
    ('PLACED', 'CONFIRMED'), ('PLACED', 'EXPIRED'), ('PLACED', 'CANCELLED'),
    ('EXPIRED', 'CONFIRMED'),
    ('CONFIRMED', 'CANCELLED'), ('CONFIRMED', 'IN_FULFILLMENT'),
    ('IN_FULFILLMENT', 'PARTIALLY_FULFILLED'), ('IN_FULFILLMENT', 'FULFILLED'),
    ('IN_FULFILLMENT', 'CANCELLED'),
    ('PARTIALLY_FULFILLED', 'FULFILLED')
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'orders: transisi % → % ditolak', OLD.status, NEW.status
    USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_transition';
END;
$$;

-- ---------------------------------------------------------------------------
-- 4a. fulfillments (11 §2.1)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS fulfillments (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  order_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  fulfillment_number text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  split_from_id uuid,
  exception_reason text,
  handed_over_at timestamptz,
  handed_over_by uuid REFERENCES users (id),
  inventory_posting_id uuid,
  sales_invoice_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fulfillments_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  -- Target FK komposit baris (fulfillment_id, order_id).
  CONSTRAINT fulfillments_order_uq UNIQUE (tenant_id, company_id, id, order_id),
  -- Target FK pecahan: order dan gudang sama dengan asal (11 §4.3).
  CONSTRAINT fulfillments_order_warehouse_uq UNIQUE (tenant_id, company_id, id, order_id, warehouse_id),
  CONSTRAINT fulfillments_number_uq UNIQUE (tenant_id, company_id, fulfillment_number),
  CONSTRAINT fulfillments_order_fk FOREIGN KEY (tenant_id, company_id, order_id)
    REFERENCES orders (tenant_id, company_id, id),
  CONSTRAINT fulfillments_warehouse_fk FOREIGN KEY (tenant_id, company_id, warehouse_id)
    REFERENCES warehouses (tenant_id, company_id, id),
  CONSTRAINT fulfillments_split_fk
    FOREIGN KEY (tenant_id, company_id, split_from_id, order_id, warehouse_id)
    REFERENCES fulfillments (tenant_id, company_id, id, order_id, warehouse_id),
  CONSTRAINT fulfillments_posting_fk FOREIGN KEY (tenant_id, company_id, inventory_posting_id)
    REFERENCES inventory_postings (tenant_id, company_id, id),
  CONSTRAINT fulfillments_number_ck CHECK (fulfillment_number ~ '^FUL-[0-9]{4}-[0-9]{6}$'),
  CONSTRAINT fulfillments_status_ck CHECK (status IN (
    'PENDING', 'ALLOCATED', 'PICKING', 'PACKED', 'HANDED_OVER', 'EXCEPTION', 'CANCELLED'
  )),
  CONSTRAINT fulfillments_exception_ck CHECK (
    (status = 'EXCEPTION') = (exception_reason IS NOT NULL)
    AND (exception_reason IS NULL OR char_length(btrim(exception_reason)) BETWEEN 3 AND 500)
  ),
  CONSTRAINT fulfillments_handover_ck CHECK (
    (status = 'HANDED_OVER') = (handed_over_at IS NOT NULL)
    AND (status = 'HANDED_OVER') = (handed_over_by IS NOT NULL)
    AND (status = 'HANDED_OVER') = (sales_invoice_id IS NOT NULL)
    AND (inventory_posting_id IS NULL OR status = 'HANDED_OVER')
  ),
  CONSTRAINT fulfillments_split_self_ck CHECK (split_from_id IS DISTINCT FROM id)
);

-- Pembuatan otomatis idempotent: satu fulfillment asal per (order, gudang) (11 §4.2).
CREATE UNIQUE INDEX IF NOT EXISTS fulfillments_auto_uq
  ON fulfillments (tenant_id, company_id, order_id, warehouse_id) WHERE split_from_id IS NULL;
CREATE INDEX IF NOT EXISTS fulfillments_order_idx ON fulfillments (tenant_id, company_id, order_id);
CREATE INDEX IF NOT EXISTS fulfillments_queue_idx
  ON fulfillments (tenant_id, company_id, warehouse_id, status, created_at);

-- Gudang fulfillment wajib PHYSICAL; fulfillment selalu lahir PENDING tanpa kolom handover
-- (11 §2.1, §4.2–§4.3).
CREATE OR REPLACE FUNCTION fulfillments_warehouse() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'PENDING' OR NEW.exception_reason IS NOT NULL
     OR NEW.handed_over_at IS NOT NULL OR NEW.handed_over_by IS NOT NULL
     OR NEW.inventory_posting_id IS NOT NULL OR NEW.sales_invoice_id IS NOT NULL THEN
    RAISE EXCEPTION 'fulfillments: fulfillment baru wajib PENDING'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillments_warehouse';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM warehouses w
     WHERE w.tenant_id = NEW.tenant_id AND w.company_id = NEW.company_id
       AND w.id = NEW.warehouse_id AND w.warehouse_type = 'PHYSICAL'
  ) THEN
    RAISE EXCEPTION 'fulfillments: gudang wajib PHYSICAL'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillments_warehouse';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS fulfillments_warehouse ON fulfillments;
CREATE TRIGGER fulfillments_warehouse
  BEFORE INSERT ON fulfillments
  FOR EACH ROW EXECUTE FUNCTION fulfillments_warehouse();

-- Penjaga transisi dan kolom (11 §2.1, [K]).
CREATE OR REPLACE FUNCTION fulfillments_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY[
    'status', 'exception_reason', 'handed_over_at', 'handed_over_by', 'inventory_posting_id',
    'sales_invoice_id', 'updated_at'
  ];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'fulfillments: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillments_transition';
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'fulfillments: identitas fulfillment tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillments_transition';
  END IF;
  IF OLD.status IN ('HANDED_OVER', 'CANCELLED') THEN
    RAISE EXCEPTION 'fulfillments: fulfillment % tidak dapat diubah', OLD.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillments_transition';
  END IF;
  -- Kolom handover hanya diisi bersama transisi ke HANDED_OVER.
  IF NEW.status <> 'HANDED_OVER' AND (
       NEW.handed_over_at IS NOT NULL OR NEW.handed_over_by IS NOT NULL
       OR NEW.inventory_posting_id IS NOT NULL OR NEW.sales_invoice_id IS NOT NULL) THEN
    RAISE EXCEPTION 'fulfillments: kolom handover hanya bersama HANDED_OVER'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillments_transition';
  END IF;
  IF NEW.status = OLD.status THEN
    -- Tanpa transisi: hanya updated_at (perubahan baris, pecah, batal qty) dan alasan
    -- exception yang sama.
    IF NEW.exception_reason IS DISTINCT FROM OLD.exception_reason THEN
      RAISE EXCEPTION 'fulfillments: alasan exception hanya berubah bersama status'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillments_transition';
    END IF;
    RETURN NEW;
  END IF;
  IF (OLD.status, NEW.status) IN (
    ('PENDING', 'ALLOCATED'), ('PENDING', 'CANCELLED'),
    ('ALLOCATED', 'PICKING'), ('ALLOCATED', 'HANDED_OVER'), ('ALLOCATED', 'CANCELLED'),
    ('PICKING', 'PACKED'), ('PICKING', 'HANDED_OVER'), ('PICKING', 'EXCEPTION'),
    ('PICKING', 'CANCELLED'),
    ('PACKED', 'HANDED_OVER'), ('PACKED', 'EXCEPTION'), ('PACKED', 'CANCELLED'),
    ('EXCEPTION', 'PICKING'), ('EXCEPTION', 'PACKED'), ('EXCEPTION', 'CANCELLED')
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'fulfillments: transisi % → % ditolak', OLD.status, NEW.status
    USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillments_transition';
END;
$$;

DROP TRIGGER IF EXISTS fulfillments_transition ON fulfillments;
CREATE TRIGGER fulfillments_transition
  BEFORE UPDATE OR DELETE ON fulfillments
  FOR EACH ROW EXECUTE FUNCTION fulfillments_transition();

-- ---------------------------------------------------------------------------
-- 4b. fulfillment_lines (11 §2.2)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS fulfillment_lines (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  fulfillment_id uuid NOT NULL,
  order_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  qty numeric(20, 6) NOT NULL,
  qty_cancelled numeric(20, 6) NOT NULL DEFAULT 0,
  reservation_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fulfillment_lines_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT fulfillment_lines_line_uq UNIQUE (tenant_id, company_id, fulfillment_id, order_line_id),
  -- Target FK baris invoice dan cost snapshot (11 §2.5–§2.6).
  CONSTRAINT fulfillment_lines_invoice_ref_uq
    UNIQUE (tenant_id, company_id, id, fulfillment_id, order_id, order_line_id, sku_id),
  -- Baris dan fulfillment milik order yang sama (FK komposit dua arah ke order).
  CONSTRAINT fulfillment_lines_fulfillment_fk
    FOREIGN KEY (tenant_id, company_id, fulfillment_id, order_id)
    REFERENCES fulfillments (tenant_id, company_id, id, order_id),
  CONSTRAINT fulfillment_lines_order_line_fk FOREIGN KEY (tenant_id, company_id, order_line_id)
    REFERENCES order_lines (tenant_id, company_id, id),
  CONSTRAINT fulfillment_lines_sku_fk FOREIGN KEY (tenant_id, company_id, sku_id)
    REFERENCES skus (tenant_id, company_id, id),
  CONSTRAINT fulfillment_lines_reservation_fk FOREIGN KEY (tenant_id, company_id, reservation_id)
    REFERENCES inventory_reservations (tenant_id, company_id, id),
  CONSTRAINT fulfillment_lines_qty_ck CHECK (
    qty > 0 AND qty_cancelled >= 0 AND qty_cancelled <= qty
  )
);

CREATE INDEX IF NOT EXISTS fulfillment_lines_order_line_idx
  ON fulfillment_lines (tenant_id, company_id, order_line_id);
CREATE INDEX IF NOT EXISTS fulfillment_lines_reservation_idx
  ON fulfillment_lines (tenant_id, company_id, reservation_id) WHERE reservation_id IS NOT NULL;

-- Baris sesuai order line (SKU dan order sama); hanya pada fulfillment non-terminal; qty
-- hanya turun lewat pecah (PENDING/ALLOCATED/EXCEPTION); qty_cancelled hanya naik (11 §2.2).
CREATE OR REPLACE FUNCTION fulfillment_lines_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  f_status text;
  f_warehouse uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'fulfillment_lines: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillment_lines_guard';
  END IF;
  SELECT status, warehouse_id INTO f_status, f_warehouse FROM fulfillments
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = NEW.fulfillment_id;
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1 FROM order_lines ol
       WHERE ol.tenant_id = NEW.tenant_id AND ol.company_id = NEW.company_id
         AND ol.id = NEW.order_line_id AND ol.order_id = NEW.order_id AND ol.sku_id = NEW.sku_id
    ) THEN
      RAISE EXCEPTION 'fulfillment_lines: baris tidak sesuai order line'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillment_lines_guard';
    END IF;
    -- Baris hanya dibuat saat pembuatan otomatis atau pemecahan, keduanya ke PENDING.
    IF f_status <> 'PENDING' THEN
      RAISE EXCEPTION 'fulfillment_lines: baris hanya untuk fulfillment PENDING (status %)', f_status
        USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillment_lines_guard';
    END IF;
    -- Reservasi milik order line, SKU, dan gudang fulfillment ini (Invariant R, 11 §2.2).
    IF NEW.reservation_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM inventory_reservations r
       WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id
         AND r.id = NEW.reservation_id AND r.source_type = 'ORDER_LINE'
         AND r.source_id = NEW.order_line_id AND r.sku_id = NEW.sku_id
         AND r.warehouse_id = f_warehouse
    ) THEN
      RAISE EXCEPTION 'fulfillment_lines: reservasi bukan milik baris ini'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillment_lines_guard';
    END IF;
    IF NEW.qty_cancelled <> 0 THEN
      RAISE EXCEPTION 'fulfillment_lines: baris baru tanpa qty batal'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillment_lines_guard';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.fulfillment_id, NEW.order_id, NEW.order_line_id,
      NEW.sku_id, NEW.reservation_id, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.fulfillment_id, OLD.order_id, OLD.order_line_id,
      OLD.sku_id, OLD.reservation_id, OLD.created_at) THEN
    RAISE EXCEPTION 'fulfillment_lines: identitas baris tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillment_lines_guard';
  END IF;
  IF f_status IN ('HANDED_OVER', 'CANCELLED') THEN
    RAISE EXCEPTION 'fulfillment_lines: baris fulfillment % tidak dapat diubah', f_status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillment_lines_guard';
  END IF;
  IF NEW.qty_cancelled < OLD.qty_cancelled THEN
    RAISE EXCEPTION 'fulfillment_lines: qty_cancelled hanya dapat naik'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillment_lines_guard';
  END IF;
  IF NEW.qty <> OLD.qty AND (
       NEW.qty > OLD.qty OR f_status NOT IN ('PENDING', 'ALLOCATED', 'EXCEPTION')) THEN
    RAISE EXCEPTION 'fulfillment_lines: qty hanya turun lewat pecah sebelum picking'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillment_lines_guard';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS fulfillment_lines_guard ON fulfillment_lines;
CREATE TRIGGER fulfillment_lines_guard
  BEFORE INSERT OR UPDATE OR DELETE ON fulfillment_lines
  FOR EACH ROW EXECUTE FUNCTION fulfillment_lines_guard();

-- ---------------------------------------------------------------------------
-- 4c. fulfillment_events (11 §2.3), append-only
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS fulfillment_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  fulfillment_id uuid NOT NULL,
  event_type text NOT NULL,
  from_status text,
  to_status text,
  actor_type text NOT NULL,
  actor_id uuid,
  reason text,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fulfillment_events_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT fulfillment_events_fulfillment_fk FOREIGN KEY (tenant_id, company_id, fulfillment_id)
    REFERENCES fulfillments (tenant_id, company_id, id),
  CONSTRAINT fulfillment_events_type_ck CHECK (event_type IN ('STATUS', 'SPLIT', 'QTY_CANCELLED')),
  CONSTRAINT fulfillment_events_status_ck CHECK (
    (event_type = 'STATUS') = (to_status IS NOT NULL)
    AND (from_status IS NULL OR from_status IN (
      'PENDING', 'ALLOCATED', 'PICKING', 'PACKED', 'HANDED_OVER', 'EXCEPTION', 'CANCELLED'))
    AND (to_status IS NULL OR to_status IN (
      'PENDING', 'ALLOCATED', 'PICKING', 'PACKED', 'HANDED_OVER', 'EXCEPTION', 'CANCELLED'))
  ),
  CONSTRAINT fulfillment_events_actor_ck CHECK (
    (actor_type = 'USER' AND actor_id IS NOT NULL)
    OR (actor_type = 'SYSTEM' AND actor_id IS NULL)
  ),
  CONSTRAINT fulfillment_events_reason_ck CHECK (
    reason IS NULL OR char_length(btrim(reason)) BETWEEN 1 AND 500
  ),
  CONSTRAINT fulfillment_events_data_ck CHECK (jsonb_typeof(data) = 'object')
);

CREATE INDEX IF NOT EXISTS fulfillment_events_fulfillment_idx
  ON fulfillment_events (tenant_id, company_id, fulfillment_id, occurred_at);

-- ---------------------------------------------------------------------------
-- 5. cost_snapshots (11 §2.5, Costing), append-only
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS cost_snapshots (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  snapshot_type text NOT NULL DEFAULT 'ACTUAL',
  order_id uuid NOT NULL,
  fulfillment_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  fulfillment_line_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  qty numeric(20, 6) NOT NULL,
  unit_cost numeric(24, 8) NOT NULL,
  issue_value numeric(19, 4) NOT NULL,
  inventory_movement_id uuid NOT NULL,
  cost_ledger_id bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cost_snapshots_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT cost_snapshots_fulfillment_line_uq UNIQUE (tenant_id, company_id, fulfillment_line_id),
  CONSTRAINT cost_snapshots_order_line_fk FOREIGN KEY (tenant_id, company_id, order_line_id)
    REFERENCES order_lines (tenant_id, company_id, id),
  CONSTRAINT cost_snapshots_fulfillment_line_fk
    FOREIGN KEY (tenant_id, company_id, fulfillment_line_id, fulfillment_id, order_id,
                 order_line_id, sku_id)
    REFERENCES fulfillment_lines (tenant_id, company_id, id, fulfillment_id, order_id,
                                  order_line_id, sku_id),
  CONSTRAINT cost_snapshots_fulfillment_fk
    FOREIGN KEY (tenant_id, company_id, fulfillment_id, order_id, warehouse_id)
    REFERENCES fulfillments (tenant_id, company_id, id, order_id, warehouse_id),
  CONSTRAINT cost_snapshots_warehouse_fk FOREIGN KEY (tenant_id, company_id, warehouse_id)
    REFERENCES warehouses (tenant_id, company_id, id),
  CONSTRAINT cost_snapshots_sku_fk FOREIGN KEY (tenant_id, company_id, sku_id)
    REFERENCES skus (tenant_id, company_id, id),
  CONSTRAINT cost_snapshots_movement_fk FOREIGN KEY (tenant_id, company_id, inventory_movement_id)
    REFERENCES inventory_movements (tenant_id, company_id, id),
  CONSTRAINT cost_snapshots_ledger_fk FOREIGN KEY (tenant_id, company_id, cost_ledger_id)
    REFERENCES inventory_cost_ledger (tenant_id, company_id, id),
  CONSTRAINT cost_snapshots_type_ck CHECK (snapshot_type = 'ACTUAL'),
  CONSTRAINT cost_snapshots_values_ck CHECK (qty > 0 AND unit_cost >= 0 AND issue_value >= 0)
);

-- ---------------------------------------------------------------------------
-- 6. sales_invoices + sales_invoice_lines (11 §2.6, Accounting), append-only
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sales_invoices (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  invoice_number text NOT NULL,
  order_id uuid NOT NULL,
  fulfillment_id uuid NOT NULL,
  invoice_date date NOT NULL,
  subtotal_net numeric(19, 4) NOT NULL,
  tax_amount numeric(19, 4) NOT NULL DEFAULT 0,
  shipping_reimbursement numeric(19, 4) NOT NULL DEFAULT 0,
  rounding_settlement numeric(19, 4) NOT NULL DEFAULT 0,
  total numeric(19, 4) NOT NULL,
  journal_entry_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sales_invoices_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT sales_invoices_order_uq UNIQUE (tenant_id, company_id, id, order_id),
  CONSTRAINT sales_invoices_line_ref_uq UNIQUE (tenant_id, company_id, id, order_id, fulfillment_id),
  CONSTRAINT sales_invoices_number_uq UNIQUE (tenant_id, company_id, invoice_number),
  CONSTRAINT sales_invoices_fulfillment_uq UNIQUE (tenant_id, company_id, fulfillment_id),
  CONSTRAINT sales_invoices_fulfillment_fk FOREIGN KEY (tenant_id, company_id, fulfillment_id, order_id)
    REFERENCES fulfillments (tenant_id, company_id, id, order_id),
  CONSTRAINT sales_invoices_journal_fk FOREIGN KEY (tenant_id, company_id, journal_entry_id)
    REFERENCES journal_entries (tenant_id, company_id, id),
  CONSTRAINT sales_invoices_number_ck CHECK (invoice_number ~ '^INV-[0-9]{4}-[0-9]{6}$'),
  CONSTRAINT sales_invoices_amounts_ck CHECK (
    subtotal_net >= 0 AND tax_amount >= 0 AND shipping_reimbursement >= 0
    AND abs(rounding_settlement) < 1
    AND total = subtotal_net + tax_amount + shipping_reimbursement
  )
);

CREATE INDEX IF NOT EXISTS sales_invoices_order_idx ON sales_invoices (tenant_id, company_id, order_id);

-- fulfillments.sales_invoice_id → invoice fulfillment itu sendiri (dibuat sebelum handover).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fulfillments_invoice_fk'
                   AND conrelid = 'fulfillments'::regclass) THEN
    ALTER TABLE fulfillments ADD CONSTRAINT fulfillments_invoice_fk
      FOREIGN KEY (tenant_id, company_id, sales_invoice_id, order_id)
      REFERENCES sales_invoices (tenant_id, company_id, id, order_id);
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS sales_invoice_lines (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  sales_invoice_id uuid NOT NULL,
  order_id uuid NOT NULL,
  fulfillment_id uuid NOT NULL,
  line_kind text NOT NULL,
  order_line_id uuid,
  fulfillment_line_id uuid,
  sku_id uuid,
  description text NOT NULL,
  qty numeric(20, 6) NOT NULL,
  unit_price numeric(19, 4) NOT NULL,
  line_net_amount numeric(19, 4) NOT NULL,
  tax_amount numeric(19, 4) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sales_invoice_lines_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT sales_invoice_lines_invoice_fk
    FOREIGN KEY (tenant_id, company_id, sales_invoice_id, order_id, fulfillment_id)
    REFERENCES sales_invoices (tenant_id, company_id, id, order_id, fulfillment_id),
  CONSTRAINT sales_invoice_lines_order_line_fk FOREIGN KEY (tenant_id, company_id, order_line_id)
    REFERENCES order_lines (tenant_id, company_id, id),
  -- Baris barang = baris fulfillment invoice itu (order, order line, SKU sama).
  CONSTRAINT sales_invoice_lines_fulfillment_line_fk
    FOREIGN KEY (tenant_id, company_id, fulfillment_line_id, fulfillment_id, order_id,
                 order_line_id, sku_id)
    REFERENCES fulfillment_lines (tenant_id, company_id, id, fulfillment_id, order_id,
                                  order_line_id, sku_id),
  CONSTRAINT sales_invoice_lines_goods_uq UNIQUE (tenant_id, company_id, sales_invoice_id,
                                                  fulfillment_line_id),
  CONSTRAINT sales_invoice_lines_sku_fk FOREIGN KEY (tenant_id, company_id, sku_id)
    REFERENCES skus (tenant_id, company_id, id),
  CONSTRAINT sales_invoice_lines_kind_ck CHECK (
    (line_kind = 'GOODS' AND order_line_id IS NOT NULL AND fulfillment_line_id IS NOT NULL
       AND sku_id IS NOT NULL)
    OR (line_kind = 'SHIPPING_REIMBURSEMENT' AND order_line_id IS NULL
       AND fulfillment_line_id IS NULL AND sku_id IS NULL)
  ),
  CONSTRAINT sales_invoice_lines_description_ck CHECK (
    char_length(btrim(description)) BETWEEN 1 AND 300
  ),
  CONSTRAINT sales_invoice_lines_values_ck CHECK (
    qty > 0 AND unit_price >= 0 AND line_net_amount >= 0 AND tax_amount >= 0
  )
);

CREATE INDEX IF NOT EXISTS sales_invoice_lines_invoice_idx
  ON sales_invoice_lines (tenant_id, company_id, sales_invoice_id);
-- Baris "Penggantian ongkos kirim" sekali per order (invoice pertama, 11 §2.6).
CREATE UNIQUE INDEX IF NOT EXISTS sales_invoice_lines_shipping_uq
  ON sales_invoice_lines (tenant_id, company_id, order_id) WHERE line_kind = 'SHIPPING_REIMBURSEMENT';

-- Append-only (11 §2.3, §2.5, §2.6).
CREATE OR REPLACE FUNCTION fulfillment_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% bersifat append-only: % ditolak', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'fulfillment_append_only';
END;
$$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['fulfillment_events', 'cost_snapshots', 'sales_invoices',
                           'sales_invoice_lines'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_append_only', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION fulfillment_append_only()',
      t || '_append_only', t
    );
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. refunds_reason_ck + LINE_CANCELLED (11 §2.8)
-- ---------------------------------------------------------------------------
ALTER TABLE refunds DROP CONSTRAINT IF EXISTS refunds_reason_ck;
ALTER TABLE refunds ADD CONSTRAINT refunds_reason_ck CHECK (reason IN (
  'OVERPAYMENT', 'LATE_PAYMENT_UNRESERVABLE', 'LATE_PAYMENT_OUT_OF_WINDOW', 'ORDER_CANCELLED',
  'LINE_CANCELLED'
));

-- P-03 (COGS handover) dicatat di inventory_posting_gl_links seperti P-12/P-13 (11 §5).
DO $$
BEGIN
  ALTER TABLE inventory_posting_gl_links DROP CONSTRAINT IF EXISTS inventory_posting_gl_links_purpose_ck;
  ALTER TABLE inventory_posting_gl_links ADD CONSTRAINT inventory_posting_gl_links_purpose_ck
    CHECK (posting_purpose IN ('P-03', 'P-12', 'P-13'));
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. RLS (ADR-0029, WITH CHECK = USING) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
  tbls text[] := ARRAY['fulfillments', 'fulfillment_lines', 'fulfillment_events',
                       'cost_snapshots', 'sales_invoices', 'sales_invoice_lines'];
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
    GRANT UPDATE (status, exception_reason, handed_over_at, handed_over_by, inventory_posting_id,
                  sales_invoice_id, updated_at) ON fulfillments TO app_rw;
    GRANT UPDATE (qty, qty_cancelled, updated_at) ON fulfillment_lines TO app_rw;
    GRANT UPDATE (qty_cancelled) ON order_lines TO app_rw;
  END IF;
END;
$$;

COMMIT;
