-- 0028_opening_deposits.sql — R1a slice S10a: order saldo awal dan deposit customer.
--
-- Kontrak: docs/contracts/r1a/14-kontrak-saldo-awal.md §2, §4, §6. DEC-R1A-78, 79, 84–95.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. orders: is_opening, opening_locked, opening_editors; harga TYPED hanya di order itu.
--   3. opening_deposits (milik Payment): pengganti payment_receipts untuk order saldo awal.
--   4. payments: metode OPENING_DEPOSIT, PAID → CANCELLED hanya untuk metode itu, dan
--      amount_received = Σ receipt + Σ deposit yang belum dibalik.
--   5. Titipan ongkir: COLLECTED dari OPENING_DEPOSIT dan COLLECTION_REVERSED.
--   6. RLS FORCE + grant app_rw. Tanpa BYPASSRLS atau SECURITY DEFINER baru.
--
-- Fungsi trigger yang ditulis ulang di sini sama dengan versi 0016–0026 ditambah aturan S10a.
-- Forward-only, idempotent. Tanpa backfill: order lama is_opening = false.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0028: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 2. Order saldo awal (14 §4.1)
-- ---------------------------------------------------------------------------
ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_opening boolean NOT NULL DEFAULT false;
-- Masuk dokumen saldo awal VALIDATED/APPROVED; dipasang dan dilepas modul Saldo awal.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS opening_locked boolean NOT NULL DEFAULT false;
-- Semua pengguna yang membuat atau mengubah draft (14 §3.2).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS opening_editors uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_opening_ck;
ALTER TABLE orders ADD CONSTRAINT orders_opening_ck CHECK (
  (is_opening AND created_actor_type = 'STAFF' AND cardinality(opening_editors) > 0)
  OR (NOT is_opening AND NOT opening_locked AND cardinality(opening_editors) = 0)
);
CREATE INDEX IF NOT EXISTS orders_opening_draft_idx
  ON orders (tenant_id, company_id) WHERE is_opening AND status = 'DRAFT';

CREATE OR REPLACE FUNCTION orders_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  mutable text[] := ARRAY['status', 'updated_at', 'access_token_hash', 'opening_locked'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'orders: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_immutable';
  END IF;
  -- DRAFT (order manual, 10 §7.3): header dapat diubah, kecuali identitas, kepemilikan, dan
  -- pembuat. Setelah status bukan DRAFT, aturan S4a berlaku.
  IF OLD.status = 'DRAFT' THEN
    mutable := mutable || ARRAY[
      'order_number', 'placed_at', 'payment_deadline_at', 'customer_account_id',
      'shipping_method_id', 'subtotal_amount', 'discount_amount', 'tax_amount',
      'prices_include_tax', 'shipping_amount', 'unique_code_amount', 'total_amount', 'snapshot', 'opening_editors'
    ];
    -- Draft yang sudah masuk dokumen saldo awal tervalidasi: isinya terkunci (14 §4.1, [K]).
    IF OLD.opening_locked AND NEW.status = 'DRAFT' THEN
      mutable := ARRAY['updated_at', 'opening_locked'];
    ELSIF OLD.opening_locked AND NEW.status = 'CANCELLED' THEN
      RAISE EXCEPTION 'orders: draft ada di dokumen saldo awal'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_immutable';
    ELSIF OLD.is_opening AND NOT OLD.opening_locked AND NEW.status = 'PLACED' THEN
      RAISE EXCEPTION 'orders: order saldo awal hanya ditempatkan oleh posting saldo awal'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_immutable';
    END IF;
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'orders: hanya status dan token akses yang dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_immutable';
  END IF;
  -- Token yang sudah dicabut tidak dapat dipasang lagi (09 §3.3); DRAFT boleh mendapat token
  -- pertama saat ditempatkan.
  IF OLD.access_token_hash IS NULL AND NEW.access_token_hash IS NOT NULL
     AND NOT (OLD.status = 'DRAFT' AND NEW.status = 'PLACED') THEN
    RAISE EXCEPTION 'orders: token akses yang dicabut tidak dapat dipulihkan'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_immutable';
  END IF;
  IF OLD.access_token_hash IS NOT NULL AND NEW.access_token_hash IS DISTINCT FROM OLD.access_token_hash
     AND NEW.access_token_hash IS NOT NULL THEN
    RAISE EXCEPTION 'orders: token akses hanya dapat dicabut'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_immutable';
  END IF;
  RETURN NEW;
END;
$function$;

ALTER TABLE order_lines DROP CONSTRAINT IF EXISTS order_lines_price_source_ck;
ALTER TABLE order_lines ADD CONSTRAINT order_lines_price_source_ck CHECK (
  (price_source IN ('CHANNEL', 'DEFAULT') AND price_list_id IS NOT NULL
     AND price_list_item_id IS NOT NULL)
  OR (price_source IN ('SKU_BASE', 'TYPED') AND price_list_id IS NULL
     AND price_list_item_id IS NULL)
);

CREATE OR REPLACE FUNCTION order_lines_insert_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.qty_cancelled <> 0 THEN
    RAISE EXCEPTION 'order_lines: baris baru tanpa qty batal'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'order_lines_immutable';
  END IF;
  -- Harga ketikan tepat untuk order saldo awal (14 §4.1, [K]).
  IF (NEW.price_source = 'TYPED') IS DISTINCT FROM (
    SELECT o.is_opening FROM orders o
     WHERE o.tenant_id = NEW.tenant_id AND o.company_id = NEW.company_id AND o.id = NEW.order_id
  ) THEN
    RAISE EXCEPTION 'order_lines: harga ketikan hanya untuk order saldo awal'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'order_lines_price_source_guard';
  END IF;
  IF EXISTS (
    SELECT 1 FROM orders o
     WHERE o.tenant_id = NEW.tenant_id AND o.company_id = NEW.company_id AND o.id = NEW.order_id
       AND o.opening_locked
  ) THEN
    RAISE EXCEPTION 'order_lines: draft ada di dokumen saldo awal'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'order_lines_opening_locked';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION order_lines_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  mutable text[] := ARRAY['qty_cancelled']::text[];
  order_status text;
  locked boolean;
BEGIN
  -- Baris order DRAFT boleh diubah/dihapus (10 §7.3); order dikunci agar status tidak berubah
  -- di tengah pengeditan. Lock order diambil SETELAH lock baris; aman karena setiap pemanggil
  -- mengunci orders FOR UPDATE lebih dulu (11 §1.2) — pemanggil baru wajib mengikuti urutan itu.
  -- FOR NO KEY UPDATE (bukan FOR SHARE): dua pengeditan baris draft yang sama lalu
  -- memperbarui header tidak saling menunggu upgrade kunci (deadlock).
  SELECT status, opening_locked INTO order_status, locked FROM orders
   WHERE tenant_id = OLD.tenant_id AND company_id = OLD.company_id AND id = OLD.order_id
   FOR NO KEY UPDATE;
  IF order_status = 'DRAFT' THEN
    IF locked THEN
      RAISE EXCEPTION 'order_lines: draft ada di dokumen saldo awal'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'order_lines_opening_locked';
    END IF;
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
$function$;

-- ---------------------------------------------------------------------------
-- 3. Deposit saldo awal (Payment; 14 §2, §4.3)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS opening_deposits (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  opening_balance_id uuid NOT NULL,
  order_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  goods_amount numeric(19, 4) NOT NULL,
  shipping_amount numeric(19, 4) NOT NULL,
  -- Jurnal P-16 dokumennya (satu jurnal untuk semua order).
  journal_entry_id uuid NOT NULL,
  reversed_at timestamptz,
  reversal_journal_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT opening_deposits_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT opening_deposits_payment_uq UNIQUE (tenant_id, company_id, payment_id),
  CONSTRAINT opening_deposits_order_uq UNIQUE (tenant_id, company_id, order_id),
  CONSTRAINT opening_deposits_document_fk FOREIGN KEY (tenant_id, company_id, opening_balance_id)
    REFERENCES opening_balances (tenant_id, company_id, id),
  CONSTRAINT opening_deposits_payment_fk FOREIGN KEY (tenant_id, company_id, payment_id, order_id)
    REFERENCES payments (tenant_id, company_id, id, order_id),
  CONSTRAINT opening_deposits_journal_fk FOREIGN KEY (tenant_id, company_id, journal_entry_id)
    REFERENCES journal_entries (tenant_id, company_id, id),
  CONSTRAINT opening_deposits_reversal_journal_fk
    FOREIGN KEY (tenant_id, company_id, reversal_journal_id)
    REFERENCES journal_entries (tenant_id, company_id, id),
  CONSTRAINT opening_deposits_amount_ck CHECK (
    goods_amount >= 0 AND shipping_amount >= 0 AND goods_amount + shipping_amount > 0
  ),
  CONSTRAINT opening_deposits_reversed_ck CHECK (
    (reversed_at IS NULL) = (reversal_journal_id IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS opening_deposits_document_idx
  ON opening_deposits (tenant_id, company_id, opening_balance_id);

CREATE OR REPLACE FUNCTION opening_deposits_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.reversed_at IS NULL THEN
    -- Payment transfer hanya bertambah lewat receipt.
    IF NOT EXISTS (
      SELECT 1 FROM payments p
       WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id
         AND p.id = NEW.payment_id AND p.method = 'OPENING_DEPOSIT'
    ) THEN
      RAISE EXCEPTION 'opening_deposits: payment bukan OPENING_DEPOSIT'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'opening_deposits_guard';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.reversed_at IS NULL AND NEW.reversed_at IS NOT NULL
     AND (to_jsonb(NEW) - ARRAY['reversed_at', 'reversal_journal_id'])
           IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY['reversed_at', 'reversal_journal_id']) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'opening_deposits: % ditolak', TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'opening_deposits_guard';
END;
$$;
DROP TRIGGER IF EXISTS opening_deposits_guard ON opening_deposits;
CREATE TRIGGER opening_deposits_guard
  BEFORE INSERT OR UPDATE OR DELETE ON opening_deposits
  FOR EACH ROW EXECUTE FUNCTION opening_deposits_guard();

-- ---------------------------------------------------------------------------
-- 4. Payment
-- ---------------------------------------------------------------------------
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_method_ck;
ALTER TABLE payments ADD CONSTRAINT payments_method_ck
  CHECK (method IN ('MANUAL_TRANSFER', 'OPENING_DEPOSIT'));

CREATE OR REPLACE FUNCTION payments_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payments: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.company_id <> OLD.company_id
     OR NEW.order_id <> OLD.order_id OR NEW.method <> OLD.method
     OR NEW.amount_due <> OLD.amount_due OR NEW.unique_code_mode <> OLD.unique_code_mode
     OR NEW.unique_code IS DISTINCT FROM OLD.unique_code OR NEW.created_at <> OLD.created_at
     OR NEW.deadline_at <> OLD.deadline_at THEN
    RAISE EXCEPTION 'payments: hanya status dan kolom penerimaan yang dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  -- amount_received selalu = jumlah receipt (receipt di-insert lebih dulu, 10 §5).
  IF NEW.amount_received <> OLD.amount_received AND NEW.amount_received <> (
    SELECT coalesce(sum(r.amount), 0) FROM payment_receipts r
     WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id AND r.payment_id = NEW.id
  ) + (
    SELECT coalesce(sum(d.goods_amount + d.shipping_amount), 0) FROM opening_deposits d
     WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id AND d.payment_id = NEW.id
       AND d.reversed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'payments: amount_received wajib sama dengan jumlah receipt'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  -- Waktu review dan transisi hanya berubah bersama status yang sesuai.
  IF NEW.under_review_since IS DISTINCT FROM OLD.under_review_since AND NEW.status = OLD.status THEN
    RAISE EXCEPTION 'payments: under_review_since hanya berubah bersama status'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  IF (NEW.paid_at IS DISTINCT FROM OLD.paid_at AND NEW.status <> 'PAID')
     OR (NEW.expired_at IS DISTINCT FROM OLD.expired_at AND NEW.status <> 'EXPIRED')
     OR (NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at AND NEW.status <> 'CANCELLED')
     OR (NEW.status <> OLD.status AND NEW.status = 'PAID' AND NEW.paid_at IS NOT DISTINCT FROM OLD.paid_at)
     OR (NEW.status <> OLD.status AND NEW.status = 'EXPIRED' AND NEW.expired_at IS NOT DISTINCT FROM OLD.expired_at)
     OR (NEW.status <> OLD.status AND NEW.status = 'CANCELLED' AND NEW.cancelled_at IS NOT DISTINCT FROM OLD.cancelled_at) THEN
    RAISE EXCEPTION 'payments: waktu transisi hanya disetel bersama transisinya'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  IF NEW.under_review_since IS DISTINCT FROM OLD.under_review_since
     AND NEW.under_review_since > now() THEN
    RAISE EXCEPTION 'payments: under_review_since tidak boleh di masa depan'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  IF OLD.partially_received AND NOT NEW.partially_received THEN
    RAISE EXCEPTION 'payments: partially_received tidak dapat dikembalikan ke false'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  IF (OLD.paid_at IS NOT NULL AND NEW.paid_at IS DISTINCT FROM OLD.paid_at)
     OR (OLD.expired_at IS NOT NULL AND NEW.expired_at IS DISTINCT FROM OLD.expired_at)
     OR (OLD.cancelled_at IS NOT NULL AND NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at) THEN
    RAISE EXCEPTION 'payments: waktu transisi hanya disetel sekali'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION payments_transition()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF (OLD.status, NEW.status) IN (
    ('PENDING', 'UNDER_REVIEW'), ('PENDING', 'EXPIRED'), ('PENDING', 'CANCELLED'),
    ('UNDER_REVIEW', 'PENDING'), ('UNDER_REVIEW', 'PAID'),
    ('EXPIRED', 'PAID'), ('EXPIRED', 'REFUNDED'),
    ('PAID', 'PARTIALLY_REFUNDED'), ('PAID', 'REFUNDED'), ('PARTIALLY_REFUNDED', 'REFUNDED')
  ) THEN
    RETURN NEW;
  END IF;
  -- Pembalikan saldo awal: uangnya tidak pernah diterima lewat Solva (14 §6).
  IF NEW.method = 'OPENING_DEPOSIT' AND (OLD.status, NEW.status) = ('PAID', 'CANCELLED')
     AND NEW.amount_received = 0 THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'payments: transisi % → % ditolak', OLD.status, NEW.status
    USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_transition';
END;
$function$;

CREATE OR REPLACE FUNCTION payments_order_not_draft()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF EXISTS (
    SELECT 1 FROM orders o
     WHERE o.tenant_id = NEW.tenant_id AND o.company_id = NEW.company_id AND o.id = NEW.order_id
       AND o.status = 'DRAFT'
  ) THEN
    RAISE EXCEPTION 'payments: order DRAFT belum dapat dibayar'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_order_not_draft';
  END IF;
  IF (NEW.method = 'OPENING_DEPOSIT') IS DISTINCT FROM (
    SELECT o.is_opening FROM orders o
     WHERE o.tenant_id = NEW.tenant_id AND o.company_id = NEW.company_id AND o.id = NEW.order_id
  ) THEN
    RAISE EXCEPTION 'payments: OPENING_DEPOSIT tepat untuk order saldo awal'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_order_not_draft';
  END IF;
  RETURN NEW;
END;
$function$;

-- Payment saldo awal dibuat langsung PAID, sehingga penjaga UPDATE di atas tidak melihatnya:
-- diperiksa saat commit dari kedua sisi ([K]).
CREATE OR REPLACE FUNCTION opening_deposit_matches() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  pay uuid;
  received numeric;
  deposit numeric;
BEGIN
  IF TG_TABLE_NAME = 'payments' THEN
    pay := NEW.id;
  ELSE
    pay := NEW.payment_id;
  END IF;
  SELECT amount_received INTO received FROM payments
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND id = pay;
  SELECT coalesce(sum(goods_amount + shipping_amount), 0) INTO deposit FROM opening_deposits
   WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND payment_id = pay
     AND reversed_at IS NULL;
  IF received IS DISTINCT FROM deposit THEN
    RAISE EXCEPTION 'deposit saldo awal payment % tidak sama dengan amount_received', pay
      USING ERRCODE = 'check_violation', CONSTRAINT = 'opening_deposit_matches';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS opening_deposit_matches ON payments;
CREATE CONSTRAINT TRIGGER opening_deposit_matches
  AFTER INSERT OR UPDATE ON payments DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.method = 'OPENING_DEPOSIT') EXECUTE FUNCTION opening_deposit_matches();
DROP TRIGGER IF EXISTS opening_deposit_matches ON opening_deposits;
CREATE CONSTRAINT TRIGGER opening_deposit_matches
  AFTER INSERT OR UPDATE ON opening_deposits DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION opening_deposit_matches();

-- ---------------------------------------------------------------------------
-- 5. Titipan ongkir (14 §2)
-- ---------------------------------------------------------------------------
ALTER TABLE shipping_pass_through_entries
  DROP CONSTRAINT IF EXISTS shipping_pass_through_entries_type_ck,
  DROP CONSTRAINT IF EXISTS shipping_pass_through_entries_collected_ck,
  DROP CONSTRAINT IF EXISTS shipping_pass_through_entries_reversal_ck,
  DROP CONSTRAINT IF EXISTS shipping_pass_through_entries_shape_ck;
ALTER TABLE shipping_pass_through_entries
  ADD CONSTRAINT shipping_pass_through_entries_type_ck CHECK (
    entry_type IN ('COLLECTED', 'COURIER_BILLED', 'REFUNDED', 'SURPLUS_CLOSED',
                   'COURIER_BILL_VOIDED', 'SURPLUS_REOPENED', 'COLLECTION_REVERSED')
  ),
  ADD CONSTRAINT shipping_pass_through_entries_collected_ck CHECK (
    entry_type <> 'COLLECTED'
    OR (source_type IN ('PAYMENT_RECEIPT', 'OPENING_DEPOSIT') AND shipment_id IS NULL)
  ),
  ADD CONSTRAINT shipping_pass_through_entries_reversal_ck CHECK (
    (reversal_of_id IS NOT NULL)
      = (entry_type IN ('COURIER_BILL_VOIDED', 'SURPLUS_REOPENED', 'COLLECTION_REVERSED'))
    AND reversal_of_id IS DISTINCT FROM id
  ),
  ADD CONSTRAINT shipping_pass_through_entries_shape_ck CHECK (
    CASE
      WHEN entry_type IN ('COURIER_BILLED', 'COURIER_BILL_VOIDED')
        THEN source_type = 'SUPPLIER_BILL_LINE' AND shipment_id IS NOT NULL
      WHEN entry_type IN ('SURPLUS_CLOSED', 'SURPLUS_REOPENED')
        THEN source_type = 'PASS_THROUGH_CLOSURE' AND shipment_id IS NULL
      -- Hanya COLLECTED saldo awal yang dapat dibalik (14 §6).
      WHEN entry_type = 'COLLECTION_REVERSED'
        THEN source_type = 'OPENING_DEPOSIT' AND shipment_id IS NULL
      ELSE true
    END
  );
DROP TRIGGER IF EXISTS shipping_pass_through_balance ON shipping_pass_through_entries;
CREATE CONSTRAINT TRIGGER shipping_pass_through_balance
  AFTER INSERT ON shipping_pass_through_entries DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.entry_type IN ('COURIER_BILLED', 'REFUNDED', 'SURPLUS_CLOSED',
                                        'COLLECTION_REVERSED'))
  EXECUTE FUNCTION shipping_pass_through_balance();

-- ---------------------------------------------------------------------------
-- 6. RLS (ADR-0029, WITH CHECK = USING) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text := 'opening_deposits';
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
BEGIN
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
  EXECUTE format('CREATE POLICY %I ON %I USING %s WITH CHECK %s', t || '_tenant_isolation', t, pred, pred);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM app_rw', t);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO app_rw', t);
    GRANT UPDATE (reversed_at, reversal_journal_id) ON opening_deposits TO app_rw;
    GRANT UPDATE (opening_locked, opening_editors) ON orders TO app_rw;
  END IF;
END;
$$;

COMMIT;
