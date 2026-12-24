-- 0023_shipments.sql — R1a slice S7b: shipment, titipan ongkir COLLECTED, penyelesaian order.
--
-- Kontrak: docs/contracts/r1a/11-kontrak-fulfillment.md §8. FR-062, FR-076, FR-077, FR-079
-- (sebagian), DEC-R1A-46–50, DEF-R1A-92–94.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. orders_transition + FULFILLED → COMPLETED (11 §8.6).
--   3. shipments + satu shipment aktif per fulfillment + penjaga insert/transisi (11 §8.1).
--   4. shipment_events append-only (11 §8.1).
--   5. shipping_pass_through_entries append-only (11 §8.7, data-model 9.7).
--   6. notification_deliveries.shipment_id (11 §8.8).
--   7. RLS FORCE + grant app_rw. Tanpa BYPASSRLS atau SECURITY DEFINER baru.
--   8. Backfill COLLECTED dari jurnal P-01.
--
-- Forward-only, idempotent. Setelah API/worker di-restart, jalankan
-- packages/db/scripts/backfill-shipping-collected.sql (pernyataan butir 8 saja, tanpa DDL):
-- receipt yang dicatat API lama di antara migration dan restart belum punya entri COLLECTED.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0023: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 2. orders_transition (11 §8.6)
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
    ('PARTIALLY_FULFILLED', 'FULFILLED'),
    ('FULFILLED', 'COMPLETED')
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'orders: transisi % → % ditolak', OLD.status, NEW.status
    USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_transition';
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. shipments (11 §8.1)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS shipments (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  order_id uuid NOT NULL,
  fulfillment_id uuid NOT NULL,
  status text NOT NULL,
  -- Daftar kurir ada di kode (11 §9); DB hanya menjaga bentuknya.
  courier_code text NOT NULL,
  courier_name text,
  tracking_number text,
  -- Untuk peringatan resi ganda; upper() di WHERE tidak dapat memakai index di bawah RLS.
  tracking_key text GENERATED ALWAYS AS (upper(tracking_number)) STORED,
  booked_at timestamptz,
  booked_by uuid REFERENCES users (id),
  delivery_basis text,
  -- Tanggal di zona waktu company.
  delivered_on date,
  status_reason text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shipments_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  -- Target FK titipan dan notifikasi: shipment milik order yang sama.
  CONSTRAINT shipments_order_uq UNIQUE (tenant_id, company_id, id, order_id),
  CONSTRAINT shipments_fulfillment_fk FOREIGN KEY (tenant_id, company_id, fulfillment_id, order_id)
    REFERENCES fulfillments (tenant_id, company_id, id, order_id),
  CONSTRAINT shipments_status_ck CHECK (status IN (
    'DRAFT', 'BOOKED', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'CANCELLED', 'RETURN_TO_SENDER'
  )),
  CONSTRAINT shipments_courier_ck CHECK (
    courier_code ~ '^[A-Z]{2,20}$'
    AND (courier_code = 'OTHER') = (courier_name IS NOT NULL)
    AND (courier_name IS NULL OR char_length(btrim(courier_name)) BETWEEN 2 AND 60)
  ),
  CONSTRAINT shipments_tracking_ck CHECK (
    (tracking_number IS NULL AND (courier_code = 'SELF' OR status = 'DRAFT'))
    -- IS NOT NULL eksplisit: NULL ~ pola = NULL, dan CHECK menerima NULL.
    OR (tracking_number IS NOT NULL AND tracking_number ~ '^[A-Za-z0-9./-]{3,64}$')
  ),
  CONSTRAINT shipments_booked_ck CHECK (
    (booked_at IS NULL) = (booked_by IS NULL) AND (booked_at IS NULL) = (status = 'DRAFT')
  ),
  CONSTRAINT shipments_delivered_ck CHECK (
    (status = 'DELIVERED') = (delivery_basis IS NOT NULL)
    AND (status = 'DELIVERED') = (delivered_on IS NOT NULL)
    AND (delivery_basis IS NULL OR delivery_basis IN ('ACTUAL', 'ASSUMED'))
  ),
  CONSTRAINT shipments_reason_ck CHECK (
    (status IN ('FAILED', 'CANCELLED', 'RETURN_TO_SENDER')) = (status_reason IS NOT NULL)
    AND (status_reason IS NULL OR char_length(btrim(status_reason)) BETWEEN 3 AND 500)
  )
);

-- Satu shipment aktif per fulfillment (DEC-R1A-46, [K]).
CREATE UNIQUE INDEX IF NOT EXISTS shipments_active_uq
  ON shipments (tenant_id, company_id, fulfillment_id) WHERE status NOT IN ('FAILED', 'CANCELLED');
CREATE INDEX IF NOT EXISTS shipments_fulfillment_idx
  ON shipments (tenant_id, company_id, fulfillment_id, created_at DESC);
CREATE INDEX IF NOT EXISTS shipments_order_idx ON shipments (tenant_id, company_id, order_id);
-- Job DELIVERED asumsi (11 §8.4).
CREATE INDEX IF NOT EXISTS shipments_undelivered_idx
  ON shipments (tenant_id, company_id, booked_at, id) WHERE status IN ('BOOKED', 'IN_TRANSIT');
-- Peringatan resi ganda (11 §8.3).
CREATE INDEX IF NOT EXISTS shipments_tracking_idx
  ON shipments (tenant_id, company_id, courier_code, tracking_key)
  WHERE tracking_key IS NOT NULL;
-- Halaman shipment.list: serah terima terbaru dulu (11 §8.3).
CREATE INDEX IF NOT EXISTS fulfillments_handed_over_idx
  ON fulfillments (tenant_id, company_id, handed_over_at DESC, id DESC) WHERE status = 'HANDED_OVER';

CREATE OR REPLACE FUNCTION shipments_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status NOT IN ('DRAFT', 'BOOKED') THEN
    RAISE EXCEPTION 'shipments: shipment baru wajib DRAFT atau BOOKED'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'shipments_insert_guard';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM fulfillments f
     WHERE f.tenant_id = NEW.tenant_id AND f.company_id = NEW.company_id
       AND f.id = NEW.fulfillment_id AND f.status = 'HANDED_OVER'
  ) THEN
    RAISE EXCEPTION 'shipments: fulfillment wajib HANDED_OVER'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'shipments_insert_guard';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS shipments_insert_guard ON shipments;
CREATE TRIGGER shipments_insert_guard
  BEFORE INSERT ON shipments
  FOR EACH ROW EXECUTE FUNCTION shipments_insert_guard();

-- Penjaga transisi dan kolom (11 §8.1, [K]).
CREATE OR REPLACE FUNCTION shipments_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  -- tracking_key: kolom generated belum terisi di trigger BEFORE; sumbernya tetap dijaga.
  mutable text[] := ARRAY['status', 'delivery_basis', 'delivered_on', 'status_reason', 'updated_at',
                          'tracking_key'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'shipments: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'shipments_transition';
  END IF;
  IF OLD.status = 'DRAFT' AND NEW.status = 'BOOKED' THEN
    mutable := mutable || ARRAY['booked_at', 'booked_by'];
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'shipments: kurir, resi, dan identitas tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'shipments_transition';
  END IF;
  IF NEW.status = OLD.status THEN
    -- Tanpa transisi, isi status (dasar, tanggal, alasan) tetap.
    IF (NEW.delivery_basis, NEW.delivered_on, NEW.status_reason)
       IS DISTINCT FROM (OLD.delivery_basis, OLD.delivered_on, OLD.status_reason) THEN
      RAISE EXCEPTION 'shipments: isi status hanya berubah bersama status'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'shipments_transition';
    END IF;
    RETURN NEW;
  END IF;
  IF (OLD.status, NEW.status) IN (
    ('DRAFT', 'BOOKED'),
    ('BOOKED', 'IN_TRANSIT'), ('BOOKED', 'DELIVERED'), ('BOOKED', 'FAILED'),
    ('BOOKED', 'CANCELLED'), ('BOOKED', 'RETURN_TO_SENDER'),
    ('IN_TRANSIT', 'DELIVERED'), ('IN_TRANSIT', 'FAILED'), ('IN_TRANSIT', 'RETURN_TO_SENDER')
  ) THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'DELIVERED' AND OLD.delivery_basis = 'ASSUMED'
     AND NEW.status IN ('FAILED', 'RETURN_TO_SENDER') THEN
    RETURN NEW;
  END IF;
  -- Hanya shipment terakhir fulfillment itu yang bukan CANCELLED (DEC-R1A-50).
  IF OLD.status = 'FAILED' AND NEW.status = 'RETURN_TO_SENDER' AND NOT EXISTS (
    SELECT 1 FROM shipments s
     WHERE s.tenant_id = OLD.tenant_id AND s.company_id = OLD.company_id
       AND s.fulfillment_id = OLD.fulfillment_id AND s.id <> OLD.id
       AND s.status <> 'CANCELLED' AND (s.created_at, s.id) > (OLD.created_at, OLD.id)
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'shipments: transisi % → % ditolak', OLD.status, NEW.status
    USING ERRCODE = 'check_violation', CONSTRAINT = 'shipments_transition';
END;
$$;

DROP TRIGGER IF EXISTS shipments_transition ON shipments;
CREATE TRIGGER shipments_transition
  BEFORE UPDATE OR DELETE ON shipments
  FOR EACH ROW EXECUTE FUNCTION shipments_transition();

-- ---------------------------------------------------------------------------
-- 4. shipment_events (11 §8.1), append-only
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS shipment_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  shipment_id uuid NOT NULL,
  from_status text,
  to_status text NOT NULL,
  delivery_basis text,
  delivered_on date,
  reason text,
  actor_type text NOT NULL,
  actor_id uuid,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shipment_events_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT shipment_events_shipment_fk FOREIGN KEY (tenant_id, company_id, shipment_id)
    REFERENCES shipments (tenant_id, company_id, id),
  CONSTRAINT shipment_events_status_ck CHECK (
    to_status IN ('DRAFT', 'BOOKED', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'CANCELLED', 'RETURN_TO_SENDER')
    AND (from_status IS NULL OR from_status IN
      ('DRAFT', 'BOOKED', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'CANCELLED', 'RETURN_TO_SENDER'))
    AND from_status IS DISTINCT FROM to_status
  ),
  CONSTRAINT shipment_events_delivered_ck CHECK (
    (to_status = 'DELIVERED') = (delivery_basis IS NOT NULL)
    AND (to_status = 'DELIVERED') = (delivered_on IS NOT NULL)
    AND (delivery_basis IS NULL OR delivery_basis IN ('ACTUAL', 'ASSUMED'))
  ),
  CONSTRAINT shipment_events_actor_ck CHECK (
    (actor_type = 'USER' AND actor_id IS NOT NULL)
    OR (actor_type = 'SYSTEM' AND actor_id IS NULL)
  ),
  CONSTRAINT shipment_events_reason_ck CHECK (
    (to_status IN ('FAILED', 'CANCELLED', 'RETURN_TO_SENDER')) = (reason IS NOT NULL)
    AND (reason IS NULL OR char_length(btrim(reason)) BETWEEN 3 AND 500)
  )
);

CREATE INDEX IF NOT EXISTS shipment_events_shipment_idx
  ON shipment_events (tenant_id, company_id, shipment_id, occurred_at);

-- ---------------------------------------------------------------------------
-- 5. shipping_pass_through_entries (11 §8.7), append-only
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS shipping_pass_through_entries (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  order_id uuid NOT NULL,
  shipment_id uuid,
  entry_type text NOT NULL,
  amount numeric(19, 4) NOT NULL,
  source_type text NOT NULL,
  source_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shipping_pass_through_entries_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT shipping_pass_through_entries_source_uq
    UNIQUE (tenant_id, company_id, entry_type, source_type, source_id),
  CONSTRAINT shipping_pass_through_entries_order_fk FOREIGN KEY (tenant_id, company_id, order_id)
    REFERENCES orders (tenant_id, company_id, id),
  CONSTRAINT shipping_pass_through_entries_shipment_fk
    FOREIGN KEY (tenant_id, company_id, shipment_id, order_id)
    REFERENCES shipments (tenant_id, company_id, id, order_id),
  CONSTRAINT shipping_pass_through_entries_type_ck CHECK (
    entry_type IN ('COLLECTED', 'COURIER_BILLED', 'REFUNDED', 'SURPLUS_CLOSED')
  ),
  CONSTRAINT shipping_pass_through_entries_collected_ck CHECK (
    entry_type <> 'COLLECTED' OR (source_type = 'PAYMENT_RECEIPT' AND shipment_id IS NULL)
  ),
  CONSTRAINT shipping_pass_through_entries_amount_ck CHECK (amount > 0),
  CONSTRAINT shipping_pass_through_entries_source_ck CHECK (source_type ~ '^[A-Z][A-Z_]{2,39}$')
);

CREATE INDEX IF NOT EXISTS shipping_pass_through_entries_order_idx
  ON shipping_pass_through_entries (tenant_id, company_id, order_id);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['shipment_events', 'shipping_pass_through_entries'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_append_only', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION fulfillment_append_only()',
      t || '_append_only', t
    );
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. notification_deliveries.shipment_id (11 §8.8)
-- ---------------------------------------------------------------------------
ALTER TABLE notification_deliveries ADD COLUMN IF NOT EXISTS shipment_id uuid;
DO $$
BEGIN
  ALTER TABLE notification_deliveries DROP CONSTRAINT IF EXISTS notification_deliveries_shipment_fk;
  ALTER TABLE notification_deliveries ADD CONSTRAINT notification_deliveries_shipment_fk
    FOREIGN KEY (tenant_id, company_id, shipment_id, order_id)
    REFERENCES shipments (tenant_id, company_id, id, order_id);
  -- Dua template ini merender satu paket; tanpa shipment_id isinya bisa salah resi.
  ALTER TABLE notification_deliveries DROP CONSTRAINT IF EXISTS notification_deliveries_shipment_ck;
  ALTER TABLE notification_deliveries ADD CONSTRAINT notification_deliveries_shipment_ck CHECK (
    (template_key IN ('order_shipped', 'order_delivered')) = (shipment_id IS NOT NULL)
    AND (shipment_id IS NULL OR order_id IS NOT NULL)
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. RLS (ADR-0029, WITH CHECK = USING) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
  tbls text[] := ARRAY['shipments', 'shipment_events', 'shipping_pass_through_entries'];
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
    GRANT UPDATE (status, booked_at, booked_by, delivery_basis, delivered_on, status_reason,
                  updated_at) ON shipments TO app_rw;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. Backfill COLLECTED dari baris SHIPPING_PASS_THROUGH jurnal P-01 (11 §8.7)
-- ---------------------------------------------------------------------------
INSERT INTO shipping_pass_through_entries
  (id, tenant_id, company_id, order_id, entry_type, amount, source_type, source_id, created_at)
SELECT gen_random_uuid(), r.tenant_id, r.company_id, p.order_id, 'COLLECTED', sum(l.credit),
       'PAYMENT_RECEIPT', r.id, r.recorded_at
  FROM payment_receipts r
  JOIN payments p ON p.tenant_id = r.tenant_id AND p.company_id = r.company_id AND p.id = r.payment_id
  JOIN journal_entries e ON e.tenant_id = r.tenant_id AND e.company_id = r.company_id
   AND e.id = r.journal_entry_id AND e.source_type = 'PAYMENT_RECEIPT' AND e.posting_purpose = 'P-01'
  JOIN journal_lines l ON l.tenant_id = e.tenant_id AND l.company_id = e.company_id
   AND l.journal_entry_id = e.id AND l.posting_purpose_line = 'SHIPPING_PASS_THROUGH' AND l.credit > 0
 GROUP BY r.tenant_id, r.company_id, p.order_id, r.id, r.recorded_at
ON CONFLICT ON CONSTRAINT shipping_pass_through_entries_source_uq DO NOTHING;

COMMIT;
