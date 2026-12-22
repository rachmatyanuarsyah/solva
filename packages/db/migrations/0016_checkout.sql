-- 0016_checkout.sql — R1a slice S4a: cart, checkout guest, order PLACED, payment PENDING
--
-- Kontrak: docs/contracts/r1a/09-kontrak-checkout.md §2. FR-026, FR-027 (sebagian), FR-029,
-- FR-042, FR-058 (sebagian), FR-065 (sebagian), FR-078 (sebagian). DEC-R1A-19..23, ADR-0046.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. storefronts: UNIQUE (tenant_id, company_id, id, channel_id) — target FK order (ADR-012);
--      price_list_items: UNIQUE (tenant_id, company_id, price_list_id, id) — item milik list line.
--   3. customer_accounts (guest; tidak pernah ditimpa checkout, 09 §2.1).
--   4. carts, cart_lines (maks. 50 baris, qty bulat 1–999, 09 §2.2).
--   5. shipping_methods (PICKUP / FLAT_RATE per storefront, 09 §2.3).
--   6. orders, order_lines, order_status_history (09 §2.4–§2.6).
--   7. payments (09 §2.7).
--   8. cash_bank_accounts.show_for_transfer + account_holder (09 §2.8).
--   9. Trigger penjaga: baris cart (maks. 50, cart CONVERTED terkunci), kolom order
--      immutable, line immutable, riwayat append-only, kolom payment immutable.
--  10. RLS FORCE + grant app_rw.
--
-- Nama constraint/trigger dikunci: dipetakan ke kode error di domain S4a.
-- Trigger memakai ERRCODE check_violation + CONSTRAINT <nama>.
-- Forward-only, idempotent (IF NOT EXISTS / DROP … IF EXISTS).
-- Tidak ada SECURITY DEFINER atau BYPASSRLS baru.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0016: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. storefronts: target FK (storefront, channel) untuk orders
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'storefronts_channel_uq' AND conrelid = 'storefronts'::regclass
  ) THEN
    ALTER TABLE storefronts
      ADD CONSTRAINT storefronts_channel_uq UNIQUE (tenant_id, company_id, id, channel_id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'price_list_items_list_id_uq' AND conrelid = 'price_list_items'::regclass
  ) THEN
    ALTER TABLE price_list_items
      ADD CONSTRAINT price_list_items_list_id_uq UNIQUE (tenant_id, company_id, price_list_id, id);
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. customer_accounts (09 §2.1, data-model 9.5)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS customer_accounts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  email_normalized text NOT NULL,
  email text NOT NULL,
  full_name text NOT NULL,
  phone text,
  kind text NOT NULL DEFAULT 'GUEST',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_accounts_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id),
  CONSTRAINT customer_accounts_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT customer_accounts_email_uq UNIQUE (tenant_id, company_id, email_normalized),
  CONSTRAINT customer_accounts_email_ck CHECK (
    char_length(email) BETWEEN 3 AND 254
    AND email_normalized = lower(btrim(email))
    AND email_normalized ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
  ),
  CONSTRAINT customer_accounts_name_ck CHECK (char_length(btrim(full_name)) BETWEEN 1 AND 120),
  CONSTRAINT customer_accounts_phone_ck CHECK (phone IS NULL OR phone ~ '^\+62[0-9]{8,13}$'),
  -- REGISTERED ditambahkan S2b (expand: CHECK diganti di migration S2b).
  CONSTRAINT customer_accounts_kind_ck CHECK (kind IN ('GUEST'))
);

-- ---------------------------------------------------------------------------
-- 4. carts, cart_lines (09 §2.2)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS carts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  -- SHA-256 dari token acak 32 byte; token mentah hanya di cookie httpOnly apps/storefront.
  token_hash bytea NOT NULL,
  customer_account_id uuid,
  status text NOT NULL DEFAULT 'ACTIVE',
  expires_at timestamptz NOT NULL,
  converted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT carts_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT carts_token_hash_uq UNIQUE (token_hash),
  CONSTRAINT carts_storefront_fk FOREIGN KEY (tenant_id, company_id, storefront_id)
    REFERENCES storefronts (tenant_id, company_id, id),
  CONSTRAINT carts_customer_fk FOREIGN KEY (tenant_id, company_id, customer_account_id)
    REFERENCES customer_accounts (tenant_id, company_id, id),
  CONSTRAINT carts_token_hash_ck CHECK (octet_length(token_hash) = 32),
  CONSTRAINT carts_status_ck CHECK (status IN ('ACTIVE', 'CONVERTED')),
  CONSTRAINT carts_converted_ck CHECK ((status = 'CONVERTED') = (converted_at IS NOT NULL))
);
-- Job pembersihan harian (09 §2.2).
CREATE INDEX IF NOT EXISTS carts_expiry_idx ON carts (tenant_id, company_id, status, expires_at);

CREATE TABLE IF NOT EXISTS cart_lines (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  cart_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  qty numeric(20, 6) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cart_lines_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT cart_lines_sku_uq UNIQUE (tenant_id, company_id, cart_id, sku_id),
  CONSTRAINT cart_lines_cart_fk FOREIGN KEY (tenant_id, company_id, cart_id)
    REFERENCES carts (tenant_id, company_id, id) ON DELETE CASCADE,
  CONSTRAINT cart_lines_sku_fk FOREIGN KEY (tenant_id, company_id, sku_id)
    REFERENCES skus (tenant_id, company_id, id),
  CONSTRAINT cart_lines_qty_ck CHECK (qty = trunc(qty) AND qty BETWEEN 1 AND 999)
);

-- ---------------------------------------------------------------------------
-- 5. shipping_methods (09 §2.3, DEC-R1A-19)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS shipping_methods (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  method_type text NOT NULL,
  flat_fee numeric(19, 4),
  pickup_note text,
  status text NOT NULL DEFAULT 'ACTIVE',
  sort_order integer NOT NULL DEFAULT 0,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shipping_methods_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  -- Target FK orders: metode kirim wajib milik storefront order.
  CONSTRAINT shipping_methods_storefront_id_uq UNIQUE (tenant_id, company_id, id, storefront_id),
  CONSTRAINT shipping_methods_code_uq UNIQUE (tenant_id, company_id, storefront_id, code),
  CONSTRAINT shipping_methods_storefront_fk FOREIGN KEY (tenant_id, company_id, storefront_id)
    REFERENCES storefronts (tenant_id, company_id, id),
  CONSTRAINT shipping_methods_code_ck CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,31}$'),
  CONSTRAINT shipping_methods_name_ck CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT shipping_methods_type_ck CHECK (method_type IN ('PICKUP', 'FLAT_RATE')),
  CONSTRAINT shipping_methods_fee_ck CHECK (
    (method_type <> 'FLAT_RATE' OR (flat_fee IS NOT NULL AND flat_fee >= 0))
    AND (method_type <> 'PICKUP' OR flat_fee IS NULL)
  ),
  CONSTRAINT shipping_methods_pickup_note_ck CHECK (
    (pickup_note IS NULL OR char_length(pickup_note) <= 500)
    AND (method_type <> 'PICKUP' OR coalesce(btrim(pickup_note), '') <> '')
  ),
  CONSTRAINT shipping_methods_status_ck CHECK (status IN ('ACTIVE', 'INACTIVE'))
);

-- ---------------------------------------------------------------------------
-- 6. orders, order_lines, order_status_history (09 §2.4–§2.6)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  channel_id uuid NOT NULL,
  order_number text NOT NULL,
  customer_account_id uuid NOT NULL,
  shipping_method_id uuid NOT NULL,
  status text NOT NULL,
  placed_at timestamptz,
  payment_deadline_at timestamptz,
  currency text NOT NULL DEFAULT 'IDR',
  subtotal_amount numeric(19, 4) NOT NULL,
  discount_amount numeric(19, 4) NOT NULL DEFAULT 0,
  tax_amount numeric(19, 4) NOT NULL DEFAULT 0,
  prices_include_tax boolean NOT NULL,
  shipping_amount numeric(19, 4) NOT NULL DEFAULT 0,
  unique_code_amount numeric(19, 4) NOT NULL DEFAULT 0,
  total_amount numeric(19, 4) NOT NULL,
  -- HMAC-SHA256 (09 §2.0); identitas mentah tidak disimpan.
  checkout_email_hash bytea,
  checkout_device_hash bytea,
  checkout_ip_hash bytea,
  -- SHA-256 dari token order (09 §2.0); NULL = dicabut (§3.3).
  access_token_hash bytea,
  snapshot jsonb NOT NULL,
  created_actor_type text NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT orders_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT orders_number_uq UNIQUE (tenant_id, company_id, order_number),
  CONSTRAINT orders_access_token_uq UNIQUE (access_token_hash),
  CONSTRAINT orders_storefront_fk FOREIGN KEY (tenant_id, company_id, storefront_id, channel_id)
    REFERENCES storefronts (tenant_id, company_id, id, channel_id),
  CONSTRAINT orders_customer_fk FOREIGN KEY (tenant_id, company_id, customer_account_id)
    REFERENCES customer_accounts (tenant_id, company_id, id),
  CONSTRAINT orders_shipping_method_fk FOREIGN KEY (tenant_id, company_id, shipping_method_id, storefront_id)
    REFERENCES shipping_methods (tenant_id, company_id, id, storefront_id),
  CONSTRAINT orders_number_ck CHECK (order_number ~ '^SO-[0-9]{4}-[0-9]{6,}$'),
  CONSTRAINT orders_status_ck CHECK (status IN (
    'DRAFT', 'PLACED', 'CONFIRMED', 'IN_FULFILLMENT', 'PARTIALLY_FULFILLED',
    'FULFILLED', 'COMPLETED', 'EXPIRED', 'CANCELLED'
  )),
  CONSTRAINT orders_placed_ck CHECK (
    status = 'DRAFT'
    OR (placed_at IS NOT NULL AND payment_deadline_at IS NOT NULL AND payment_deadline_at > placed_at)
  ),
  CONSTRAINT orders_currency_ck CHECK (currency = 'IDR'),
  CONSTRAINT orders_amounts_ck CHECK (
    subtotal_amount >= 0 AND discount_amount >= 0 AND tax_amount >= 0
    AND shipping_amount >= 0 AND unique_code_amount >= 0
    AND discount_amount <= subtotal_amount
  ),
  -- 09 §2.4: pajak ditambahkan hanya bila harga belum termasuk pajak; kode unik bukan tagihan (ADR-024).
  CONSTRAINT orders_total_ck CHECK (
    total_amount = subtotal_amount - discount_amount + shipping_amount
      + CASE WHEN prices_include_tax THEN 0 ELSE tax_amount END
  ),
  CONSTRAINT orders_hashes_ck CHECK (
    (checkout_email_hash IS NULL OR octet_length(checkout_email_hash) = 32)
    AND (checkout_device_hash IS NULL OR octet_length(checkout_device_hash) = 32)
    AND (checkout_ip_hash IS NULL OR octet_length(checkout_ip_hash) = 32)
    AND (access_token_hash IS NULL OR octet_length(access_token_hash) = 32)
  ),
  -- Checkout customer wajib membawa hash batas guest (3.1.3.4).
  CONSTRAINT orders_customer_identity_ck CHECK (
    created_actor_type <> 'CUSTOMER'
    OR (checkout_email_hash IS NOT NULL AND checkout_device_hash IS NOT NULL AND checkout_ip_hash IS NOT NULL)
  ),
  CONSTRAINT orders_actor_ck CHECK (
    (created_actor_type = 'CUSTOMER' AND created_by IS NULL)
    OR (created_actor_type = 'STAFF' AND created_by IS NOT NULL)
  ),
  CONSTRAINT orders_snapshot_ck CHECK (jsonb_typeof(snapshot) = 'object'),
  -- Checkout customer selalu membuat payment transfer (amount_due > 0, 09 §2.7).
  CONSTRAINT orders_customer_total_ck CHECK (created_actor_type <> 'CUSTOMER' OR total_amount > 0)
);
-- Batas order belum lunas (09 §4.2 butir 7, K-S4-1): hanya order PLACED.
CREATE INDEX IF NOT EXISTS orders_unpaid_email_idx
  ON orders (tenant_id, company_id, storefront_id, checkout_email_hash) WHERE status = 'PLACED';
CREATE INDEX IF NOT EXISTS orders_unpaid_device_idx
  ON orders (tenant_id, company_id, storefront_id, checkout_device_hash) WHERE status = 'PLACED';
CREATE INDEX IF NOT EXISTS orders_unpaid_ip_idx
  ON orders (tenant_id, company_id, storefront_id, checkout_ip_hash) WHERE status = 'PLACED';
CREATE INDEX IF NOT EXISTS orders_list_idx
  ON orders (tenant_id, company_id, placed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS orders_customer_idx
  ON orders (tenant_id, company_id, customer_account_id);

CREATE TABLE IF NOT EXISTS order_lines (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  order_id uuid NOT NULL,
  line_no integer NOT NULL,
  sku_id uuid NOT NULL,
  product_id uuid NOT NULL,
  sku_code text NOT NULL,
  product_name text NOT NULL,
  sku_name text NOT NULL,
  track_inventory boolean NOT NULL,
  qty numeric(20, 6) NOT NULL,
  unit_price numeric(19, 4) NOT NULL,
  price_source text NOT NULL,
  price_list_id uuid,
  price_list_item_id uuid,
  line_gross_amount numeric(19, 4) NOT NULL,
  discount_amount numeric(19, 4) NOT NULL DEFAULT 0,
  tax_amount numeric(19, 4) NOT NULL DEFAULT 0,
  line_net_amount numeric(19, 4) NOT NULL,
  estimated_unit_cost numeric(24, 8),
  warehouse_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_lines_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT order_lines_line_no_uq UNIQUE (tenant_id, company_id, order_id, line_no),
  CONSTRAINT order_lines_order_fk FOREIGN KEY (tenant_id, company_id, order_id)
    REFERENCES orders (tenant_id, company_id, id),
  -- SKU wajib milik produk yang dicatat.
  CONSTRAINT order_lines_sku_fk FOREIGN KEY (tenant_id, company_id, product_id, sku_id)
    REFERENCES skus (tenant_id, company_id, product_id, id),
  CONSTRAINT order_lines_price_list_fk FOREIGN KEY (tenant_id, company_id, price_list_id)
    REFERENCES price_lists (tenant_id, company_id, id),
  -- Item wajib milik price list yang dicatat di line.
  CONSTRAINT order_lines_price_list_item_fk
    FOREIGN KEY (tenant_id, company_id, price_list_id, price_list_item_id)
    REFERENCES price_list_items (tenant_id, company_id, price_list_id, id),
  CONSTRAINT order_lines_warehouse_fk FOREIGN KEY (tenant_id, company_id, warehouse_id)
    REFERENCES warehouses (tenant_id, company_id, id),
  CONSTRAINT order_lines_line_no_ck CHECK (line_no >= 1),
  CONSTRAINT order_lines_qty_ck CHECK (qty > 0),
  -- Enum PriceSource pricing (kontrak 02): sumber list wajib membawa list + item.
  CONSTRAINT order_lines_price_source_ck CHECK (
    (price_source IN ('CHANNEL', 'DEFAULT') AND price_list_id IS NOT NULL AND price_list_item_id IS NOT NULL)
    OR (price_source = 'SKU_BASE' AND price_list_id IS NULL AND price_list_item_id IS NULL)
  ),
  CONSTRAINT order_lines_amounts_ck CHECK (
    unit_price >= 0 AND discount_amount >= 0 AND tax_amount >= 0 AND line_net_amount >= 0
    AND line_gross_amount = round(unit_price * qty, 4)
    AND discount_amount <= line_gross_amount
    AND (estimated_unit_cost IS NULL OR estimated_unit_cost >= 0)
  ),
  -- 09 §4.2 butir 11: hanya line ber-stok yang direservasi dan punya gudang.
  CONSTRAINT order_lines_warehouse_ck CHECK (track_inventory = (warehouse_id IS NOT NULL)),
  CONSTRAINT order_lines_cost_ck CHECK (warehouse_id IS NOT NULL OR estimated_unit_cost IS NULL)
);
CREATE INDEX IF NOT EXISTS order_lines_warehouse_idx
  ON order_lines (tenant_id, company_id, warehouse_id, order_id) WHERE warehouse_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS order_status_history (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  order_id uuid NOT NULL,
  from_status text,
  to_status text NOT NULL,
  reason text,
  actor_type text NOT NULL,
  actor_id uuid,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_status_history_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT order_status_history_order_fk FOREIGN KEY (tenant_id, company_id, order_id)
    REFERENCES orders (tenant_id, company_id, id),
  CONSTRAINT order_status_history_status_ck CHECK (
    (from_status IS NULL OR from_status IN (
      'DRAFT', 'PLACED', 'CONFIRMED', 'IN_FULFILLMENT', 'PARTIALLY_FULFILLED',
      'FULFILLED', 'COMPLETED', 'EXPIRED', 'CANCELLED'
    ))
    AND to_status IN (
      'DRAFT', 'PLACED', 'CONFIRMED', 'IN_FULFILLMENT', 'PARTIALLY_FULFILLED',
      'FULFILLED', 'COMPLETED', 'EXPIRED', 'CANCELLED'
    )
    AND from_status IS DISTINCT FROM to_status
  ),
  CONSTRAINT order_status_history_reason_ck CHECK (reason IS NULL OR char_length(reason) <= 500),
  CONSTRAINT order_status_history_actor_ck CHECK (
    (actor_type = 'STAFF' AND actor_id IS NOT NULL)
    OR (actor_type IN ('CUSTOMER', 'SYSTEM') AND actor_id IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS order_status_history_order_idx
  ON order_status_history (tenant_id, company_id, order_id, occurred_at);

-- ---------------------------------------------------------------------------
-- 7. payments (09 §2.7, DEC-R1A-20)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payments (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  order_id uuid NOT NULL,
  method text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  amount_due numeric(19, 4) NOT NULL,
  unique_code_mode text NOT NULL,
  unique_code integer,
  deadline_at timestamptz NOT NULL,
  partially_received boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payments_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  -- Satu payment per order di R1a.
  CONSTRAINT payments_order_uq UNIQUE (tenant_id, company_id, order_id),
  CONSTRAINT payments_order_fk FOREIGN KEY (tenant_id, company_id, order_id)
    REFERENCES orders (tenant_id, company_id, id),
  CONSTRAINT payments_method_ck CHECK (method IN ('MANUAL_TRANSFER')),
  CONSTRAINT payments_status_ck CHECK (status IN (
    'PENDING', 'UNDER_REVIEW', 'PAID', 'EXPIRED', 'CANCELLED', 'PARTIALLY_REFUNDED', 'REFUNDED'
  )),
  CONSTRAINT payments_amount_ck CHECK (amount_due > 0),
  CONSTRAINT payments_unique_code_ck CHECK (
    (unique_code_mode = 'NONE' AND unique_code IS NULL)
    OR (unique_code_mode = 'ADD_1_999' AND unique_code IS NOT NULL AND unique_code BETWEEN 1 AND 999)
  )
);

-- ---------------------------------------------------------------------------
-- 8. cash_bank_accounts: rekening untuk instruksi transfer (09 §2.8)
-- ---------------------------------------------------------------------------
ALTER TABLE cash_bank_accounts ADD COLUMN IF NOT EXISTS show_for_transfer boolean NOT NULL DEFAULT false;
ALTER TABLE cash_bank_accounts ADD COLUMN IF NOT EXISTS account_holder text;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'cash_bank_accounts_transfer_ck' AND conrelid = 'cash_bank_accounts'::regclass
  ) THEN
    ALTER TABLE cash_bank_accounts ADD CONSTRAINT cash_bank_accounts_transfer_ck CHECK (
      (account_holder IS NULL OR char_length(btrim(account_holder)) BETWEEN 1 AND 120)
      AND (
        NOT show_for_transfer
        OR (
          kind = 'BANK' AND status = 'ACTIVE'
          AND coalesce(btrim(bank_name), '') <> ''
          AND coalesce(btrim(account_number), '') <> ''
          AND coalesce(btrim(account_holder), '') <> ''
        )
      )
    );
  END IF;
END;
$$;
CREATE INDEX IF NOT EXISTS cash_bank_accounts_transfer_idx
  ON cash_bank_accounts (tenant_id, company_id) WHERE show_for_transfer;

-- ---------------------------------------------------------------------------
-- 9. Trigger penjaga
-- ---------------------------------------------------------------------------

-- 9a. Baris cart (09 §2.2): cart CONVERTED tidak dapat diubah, maks. 50 baris.
-- Baris cart dikunci FOR UPDATE supaya dua insert paralel tidak sama-sama lolos.
-- Asumsi: transaksi READ COMMITTED (default; domain tidak menaikkan isolasi). Di
-- REPEATABLE READ hitungan memakai snapshot lama dan dapat melewati 50.
-- Upsert pada SKU yang sudah ada tidak menambah baris, jadi tidak dihitung.
-- Hapus cart (job pembersihan) men-cascade baris; saat itu cart induk sudah tidak
-- terlihat, jadi DELETE baris tetap lolos.
CREATE OR REPLACE FUNCTION cart_lines_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r cart_lines;
  cart_status text;
  n integer;
BEGIN
  IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
  SELECT status INTO cart_status FROM carts
   WHERE tenant_id = r.tenant_id AND company_id = r.company_id AND id = r.cart_id
   FOR UPDATE;
  IF FOUND AND cart_status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'cart_lines: cart % tidak dapat diubah', cart_status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'cart_lines_cart_active';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT count(*) INTO n FROM cart_lines
     WHERE tenant_id = NEW.tenant_id AND company_id = NEW.company_id AND cart_id = NEW.cart_id
       AND sku_id <> NEW.sku_id;
    IF n >= 50 THEN
      RAISE EXCEPTION 'cart_lines: maksimal 50 baris per cart'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'cart_lines_max_lines';
    END IF;
  END IF;
  RETURN r;
END;
$$;

DROP TRIGGER IF EXISTS cart_lines_max_lines ON cart_lines;
DROP TRIGGER IF EXISTS cart_lines_guard ON cart_lines;
CREATE TRIGGER cart_lines_guard
  BEFORE INSERT OR UPDATE OR DELETE ON cart_lines
  FOR EACH ROW EXECUTE FUNCTION cart_lines_guard();
DROP FUNCTION IF EXISTS cart_lines_max_lines();

-- 9b. Cart dan baris tidak berpindah cart/storefront/company.
CREATE OR REPLACE FUNCTION carts_identity_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.company_id <> OLD.company_id
     OR NEW.storefront_id <> OLD.storefront_id OR NEW.token_hash <> OLD.token_hash
     OR (OLD.status = 'CONVERTED') THEN
    RAISE EXCEPTION 'carts: identitas tidak dapat diubah dan cart CONVERTED tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'carts_identity_immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS carts_identity_immutable ON carts;
CREATE TRIGGER carts_identity_immutable
  BEFORE UPDATE ON carts
  FOR EACH ROW EXECUTE FUNCTION carts_identity_immutable();

CREATE OR REPLACE FUNCTION cart_lines_identity_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.company_id <> OLD.company_id
     OR NEW.cart_id <> OLD.cart_id OR NEW.sku_id <> OLD.sku_id THEN
    RAISE EXCEPTION 'cart_lines: kolom identitas tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'cart_lines_identity_immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS cart_lines_identity_immutable ON cart_lines;
CREATE TRIGGER cart_lines_identity_immutable
  BEFORE UPDATE ON cart_lines
  FOR EACH ROW EXECUTE FUNCTION cart_lines_identity_immutable();

-- 9c. customer_accounts: identitas dan email tidak berubah (09 §2.1). Nama/telepon
-- hanya diubah oleh customer sendiri setelah S2b; checkout tidak pernah UPDATE.
CREATE OR REPLACE FUNCTION customer_accounts_identity_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.company_id <> OLD.company_id
     OR NEW.email_normalized <> OLD.email_normalized THEN
    RAISE EXCEPTION 'customer_accounts: identitas dan email tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'customer_accounts_identity_immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS customer_accounts_identity_immutable ON customer_accounts;
CREATE TRIGGER customer_accounts_identity_immutable
  BEFORE UPDATE ON customer_accounts
  FOR EACH ROW EXECUTE FUNCTION customer_accounts_identity_immutable();

-- 9d. orders: hanya status, updated_at, dan pencabutan token yang boleh berubah.
-- Transisi status ditegakkan domain (S5); trigger ini menjaga snapshot dan angka.
CREATE OR REPLACE FUNCTION orders_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['status', 'updated_at', 'access_token_hash'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'orders: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_immutable';
  END IF;
  -- DRAFT (order manual, setelah S5) mendapat nomor dan waktu saat ditempatkan.
  IF OLD.status = 'DRAFT' THEN
    mutable := mutable || ARRAY['order_number', 'placed_at', 'payment_deadline_at'];
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'orders: hanya status dan token akses yang dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_immutable';
  END IF;
  -- Token yang sudah dicabut tidak dapat dipasang lagi (09 §3.3).
  IF OLD.access_token_hash IS NULL AND NEW.access_token_hash IS NOT NULL THEN
    RAISE EXCEPTION 'orders: token akses yang dicabut tidak dapat dipulihkan'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_immutable';
  END IF;
  IF NEW.access_token_hash IS DISTINCT FROM OLD.access_token_hash AND NEW.access_token_hash IS NOT NULL THEN
    RAISE EXCEPTION 'orders: token akses hanya dapat dicabut'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS orders_immutable ON orders;
CREATE TRIGGER orders_immutable
  BEFORE UPDATE OR DELETE ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_immutable();

-- 9e. order_lines immutable (09 §2.5). Daftar kolom yang boleh berubah kosong di
-- S4a; S5 menambahkan kolom pembatalan ke daftar ini (CREATE OR REPLACE), tanpa
-- melonggarkan daftar append-only schema-lint.
CREATE OR REPLACE FUNCTION order_lines_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY[]::text[];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'order_lines: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'order_lines_immutable';
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'order_lines: baris order tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'order_lines_immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS order_lines_append_only ON order_lines;
DROP TRIGGER IF EXISTS order_lines_immutable ON order_lines;
CREATE TRIGGER order_lines_immutable
  BEFORE UPDATE OR DELETE ON order_lines
  FOR EACH ROW EXECUTE FUNCTION order_lines_immutable();

-- 9f. order_status_history append-only (09 §2.6, AT-CHK-09).
CREATE OR REPLACE FUNCTION order_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% bersifat append-only: % ditolak', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'order_append_only';
END;
$$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['order_status_history'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_append_only', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION order_append_only()',
      t || '_append_only', t
    );
  END LOOP;
END;
$$;

-- 9g. payments: order, metode, jumlah, mode kode unik tidak berubah.
CREATE OR REPLACE FUNCTION payments_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payments: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.company_id <> OLD.company_id
     OR NEW.order_id <> OLD.order_id OR NEW.method <> OLD.method
     OR NEW.amount_due <> OLD.amount_due OR NEW.unique_code_mode <> OLD.unique_code_mode
     OR NEW.unique_code IS DISTINCT FROM OLD.unique_code OR NEW.created_at <> OLD.created_at
     -- Sama dengan orders.payment_deadline_at (immutable); keduanya dibuka bersama bila S5 perlu.
     OR NEW.deadline_at <> OLD.deadline_at THEN
    RAISE EXCEPTION 'payments: hanya status dan tanda penerimaan yang dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payments_immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS payments_immutable ON payments;
CREATE TRIGGER payments_immutable
  BEFORE UPDATE OR DELETE ON payments
  FOR EACH ROW EXECUTE FUNCTION payments_immutable();

-- ---------------------------------------------------------------------------
-- 10. RLS (ADR-0029, WITH CHECK = USING sesuai 0008) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
  tbls text[] := ARRAY[
    'customer_accounts', 'carts', 'cart_lines', 'shipping_methods',
    'orders', 'order_lines', 'order_status_history', 'payments'
  ];
BEGIN
  FOREACH t IN ARRAY tbls LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format('CREATE POLICY %I ON %I USING %s WITH CHECK %s', t || '_tenant_isolation', t, pred, pred);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
      IF t IN ('carts', 'cart_lines') THEN
        -- qty 0 menghapus baris; job pembersihan menghapus cart kedaluwarsa (09 §2.2).
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO app_rw', t);
      ELSIF t = 'shipping_methods' THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO app_rw', t);
      ELSE
        -- S4a hanya INSERT; UPDATE (status order/payment, pencabutan token, profil
        -- customer) diberikan di migration S5/S2b yang membutuhkannya.
        EXECUTE format('GRANT SELECT, INSERT ON TABLE public.%I TO app_rw', t);
      END IF;
    END IF;
  END LOOP;
END;
$$;

COMMIT;
