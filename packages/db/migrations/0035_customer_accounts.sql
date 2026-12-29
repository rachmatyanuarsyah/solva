-- 0035_customer_accounts.sql — S2b akun customer (kontrak R1a 18 §2; DEC-R1A-142–155).
--
-- Forward-only, expand: tidak ada kolom atau data yang dihapus; constraint yang diganti
-- hanya melebar, kecuali CHECK baru yang dipenuhi semua baris lama. Aman dijalankan ulang.
-- Tanpa SECURITY DEFINER, BYPASSRLS, atau permission baru.

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. customer_accounts: REGISTERED + activated_at
-- ---------------------------------------------------------------------------
ALTER TABLE customer_accounts ADD COLUMN IF NOT EXISTS activated_at timestamptz;
ALTER TABLE customer_accounts DROP CONSTRAINT IF EXISTS customer_accounts_kind_ck;
ALTER TABLE customer_accounts ADD CONSTRAINT customer_accounts_kind_ck
  CHECK (kind IN ('GUEST', 'REGISTERED'));
ALTER TABLE customer_accounts DROP CONSTRAINT IF EXISTS customer_accounts_activated_ck;
ALTER TABLE customer_accounts ADD CONSTRAINT customer_accounts_activated_ck
  CHECK ((kind = 'REGISTERED') = (activated_at IS NOT NULL));

CREATE OR REPLACE FUNCTION customer_accounts_identity_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.company_id <> OLD.company_id
     OR NEW.email_normalized <> OLD.email_normalized THEN
    RAISE EXCEPTION 'customer_accounts: identitas dan email tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'customer_accounts_identity_immutable';
  END IF;
  IF OLD.kind = 'REGISTERED'
     AND (NEW.kind <> 'REGISTERED' OR NEW.activated_at IS DISTINCT FROM OLD.activated_at) THEN
    RAISE EXCEPTION 'customer_accounts: akun terdaftar tidak dapat kembali menjadi tamu'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'customer_accounts_identity_immutable';
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. customer_credentials
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS customer_credentials (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  customer_account_id uuid NOT NULL,
  password_hash text NOT NULL,
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_credentials_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT customer_credentials_account_uq UNIQUE (tenant_id, company_id, customer_account_id),
  CONSTRAINT customer_credentials_account_fk
    FOREIGN KEY (tenant_id, company_id, customer_account_id)
    REFERENCES customer_accounts (tenant_id, company_id, id),
  CONSTRAINT customer_credentials_hash_ck CHECK (password_hash LIKE '$argon2id$%')
);

CREATE OR REPLACE FUNCTION customer_credentials_identity_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.company_id <> OLD.company_id
     OR NEW.customer_account_id <> OLD.customer_account_id THEN
    RAISE EXCEPTION 'customer_credentials: identitas tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'customer_credentials_identity_immutable';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS customer_credentials_identity_immutable ON customer_credentials;
CREATE TRIGGER customer_credentials_identity_immutable
  BEFORE UPDATE ON customer_credentials
  FOR EACH ROW EXECUTE FUNCTION customer_credentials_identity_immutable();

-- Akun REGISTERED selalu punya kredensial (diperiksa saat COMMIT).
CREATE OR REPLACE FUNCTION customer_accounts_credential_required() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'REGISTERED' AND NOT EXISTS (
    SELECT 1 FROM customer_credentials c
     WHERE c.tenant_id = NEW.tenant_id AND c.company_id = NEW.company_id
       AND c.customer_account_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'customer_accounts: akun terdaftar wajib punya kredensial'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'customer_accounts_credential_required';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS customer_accounts_credential_required ON customer_accounts;
CREATE CONSTRAINT TRIGGER customer_accounts_credential_required
  AFTER INSERT OR UPDATE ON customer_accounts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION customer_accounts_credential_required();

-- ---------------------------------------------------------------------------
-- 3. customer_addresses (kolom alamat 09 §4.1 + label, default; paling banyak 10)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS customer_addresses (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  customer_account_id uuid NOT NULL,
  label text NOT NULL,
  recipient_name text NOT NULL,
  phone text NOT NULL,
  line1 text NOT NULL,
  line2 text,
  district text NOT NULL,
  city text NOT NULL,
  province text NOT NULL,
  postal_code text NOT NULL,
  note text,
  is_default boolean NOT NULL DEFAULT false,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_addresses_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT customer_addresses_account_fk
    FOREIGN KEY (tenant_id, company_id, customer_account_id)
    REFERENCES customer_accounts (tenant_id, company_id, id),
  CONSTRAINT customer_addresses_phone_ck CHECK (phone ~ '^\+62[0-9]{8,13}$'),
  CONSTRAINT customer_addresses_postal_ck CHECK (postal_code ~ '^[0-9]{5}$'),
  CONSTRAINT customer_addresses_length_ck CHECK (
    char_length(btrim(label)) BETWEEN 1 AND 40
    AND char_length(btrim(recipient_name)) BETWEEN 1 AND 120
    AND char_length(btrim(line1)) BETWEEN 1 AND 200
    AND (line2 IS NULL OR char_length(line2) <= 200)
    AND char_length(btrim(district)) BETWEEN 1 AND 100
    AND char_length(btrim(city)) BETWEEN 1 AND 100
    AND char_length(btrim(province)) BETWEEN 1 AND 100
    AND (note IS NULL OR char_length(note) <= 500)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_addresses_default_uq
  ON customer_addresses (tenant_id, company_id, customer_account_id) WHERE is_default;
CREATE INDEX IF NOT EXISTS customer_addresses_account_idx
  ON customer_addresses (tenant_id, company_id, customer_account_id);

CREATE OR REPLACE FUNCTION customer_addresses_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.company_id <> OLD.company_id
       OR NEW.customer_account_id <> OLD.customer_account_id THEN
      RAISE EXCEPTION 'customer_addresses: identitas tidak dapat diubah'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'customer_addresses_identity_immutable';
    END IF;
    RETURN NEW;
  END IF;
  -- Kunci per akun: dua INSERT bersamaan tidak boleh sama-sama melihat 9 alamat.
  PERFORM pg_advisory_xact_lock(hashtextextended('customer_addresses:' || NEW.customer_account_id::text, 0));
  IF (SELECT count(*) FROM customer_addresses a
       WHERE a.tenant_id = NEW.tenant_id AND a.company_id = NEW.company_id
         AND a.customer_account_id = NEW.customer_account_id) >= 10 THEN
    RAISE EXCEPTION 'customer_addresses: paling banyak 10 alamat per akun'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'customer_addresses_max';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS customer_addresses_guard ON customer_addresses;
CREATE TRIGGER customer_addresses_guard
  BEFORE INSERT OR UPDATE ON customer_addresses
  FOR EACH ROW EXECUTE FUNCTION customer_addresses_guard();

-- ---------------------------------------------------------------------------
-- 4. customer_access_requests (tautan aktivasi / atur ulang)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS customer_access_requests (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  storefront_id uuid NOT NULL,
  email_normalized text NOT NULL,
  client_hash bytea NOT NULL,
  token_hash bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_access_requests_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT customer_access_requests_token_uq UNIQUE (token_hash),
  CONSTRAINT customer_access_requests_storefront_fk
    FOREIGN KEY (tenant_id, company_id, storefront_id)
    REFERENCES storefronts (tenant_id, company_id, id),
  CONSTRAINT customer_access_requests_email_ck CHECK (
    char_length(email_normalized) <= 254
    AND email_normalized = lower(btrim(email_normalized))
    AND email_normalized ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
  ),
  CONSTRAINT customer_access_requests_hash_ck CHECK (
    octet_length(client_hash) = 32 AND octet_length(token_hash) = 32
  )
);
CREATE INDEX IF NOT EXISTS customer_access_requests_email_idx
  ON customer_access_requests (tenant_id, company_id, email_normalized, created_at);
CREATE INDEX IF NOT EXISTS customer_access_requests_store_idx
  ON customer_access_requests (tenant_id, company_id, storefront_id, created_at);

-- Hanya masa berlaku (diperpendek) dan tanda terpakai yang dapat berubah.
CREATE OR REPLACE FUNCTION customer_access_requests_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['expires_at', 'used_at'];
BEGIN
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable)
     OR NEW.expires_at > OLD.expires_at
     OR (OLD.used_at IS NOT NULL AND NEW.used_at IS DISTINCT FROM OLD.used_at) THEN
    RAISE EXCEPTION 'customer_access_requests: hanya dapat diperpendek atau dipakai'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'customer_access_requests_guard';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS customer_access_requests_guard ON customer_access_requests;
CREATE TRIGGER customer_access_requests_guard
  BEFORE UPDATE ON customer_access_requests
  FOR EACH ROW EXECUTE FUNCTION customer_access_requests_guard();

-- ---------------------------------------------------------------------------
-- 5. sessions: sesi customer menunjuk customer_accounts (DEF-R1A-149)
-- ---------------------------------------------------------------------------
ALTER TABLE sessions ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS customer_account_id uuid;
ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_customer_account_fk;
ALTER TABLE sessions ADD CONSTRAINT sessions_customer_account_fk
  FOREIGN KEY (tenant_id, company_id, customer_account_id)
  REFERENCES customer_accounts (tenant_id, company_id, id);
ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_principal_ck;
ALTER TABLE sessions ADD CONSTRAINT sessions_principal_ck CHECK (
  CASE WHEN audience = 'CUSTOMER'
       THEN user_id IS NULL AND customer_account_id IS NOT NULL
       ELSE user_id IS NOT NULL AND customer_account_id IS NULL
  END
);
CREATE INDEX IF NOT EXISTS sessions_customer_idx
  ON sessions (tenant_id, company_id, customer_account_id) WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- 6. carts: token ATAU akun
-- ---------------------------------------------------------------------------
ALTER TABLE carts ALTER COLUMN token_hash DROP NOT NULL;
ALTER TABLE carts DROP CONSTRAINT IF EXISTS carts_owner_ck;
ALTER TABLE carts ADD CONSTRAINT carts_owner_ck
  CHECK (num_nonnulls(token_hash, customer_account_id) = 1);
CREATE UNIQUE INDEX IF NOT EXISTS carts_active_account_uq
  ON carts (tenant_id, company_id, storefront_id, customer_account_id)
  WHERE status = 'ACTIVE' AND customer_account_id IS NOT NULL;

CREATE OR REPLACE FUNCTION carts_identity_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.company_id <> OLD.company_id
     OR NEW.storefront_id <> OLD.storefront_id
     OR NEW.token_hash IS DISTINCT FROM OLD.token_hash
     OR NEW.customer_account_id IS DISTINCT FROM OLD.customer_account_id
     OR (OLD.status = 'CONVERTED') THEN
    RAISE EXCEPTION 'carts: identitas tidak dapat diubah dan cart CONVERTED tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'carts_identity_immutable';
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. orders.account_linked_at (hanya NULL -> terisi, hanya order customer)
-- ---------------------------------------------------------------------------
ALTER TABLE orders ADD COLUMN IF NOT EXISTS account_linked_at timestamptz;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_account_linked_ck;
ALTER TABLE orders ADD CONSTRAINT orders_account_linked_ck CHECK (
  account_linked_at IS NULL
  OR (created_actor_type = 'CUSTOMER' AND customer_account_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS orders_account_idx
  ON orders (tenant_id, company_id, storefront_id, customer_account_id, placed_at DESC)
  WHERE account_linked_at IS NOT NULL;

-- Disalin dari versi 0028; tambahan hanya `account_linked_at`.
CREATE OR REPLACE FUNCTION orders_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['status', 'updated_at', 'access_token_hash', 'opening_locked',
                          'account_linked_at'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'orders: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_immutable';
  END IF;
  IF OLD.account_linked_at IS NOT NULL
     AND NEW.account_linked_at IS DISTINCT FROM OLD.account_linked_at THEN
    RAISE EXCEPTION 'orders: order yang sudah masuk ke akun tidak dapat dilepas atau dipindah'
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
$$;

-- ---------------------------------------------------------------------------
-- 8. notification_deliveries: penerima permintaan akses + storefront
-- ---------------------------------------------------------------------------
ALTER TABLE notification_deliveries ADD COLUMN IF NOT EXISTS storefront_id uuid;
ALTER TABLE notification_deliveries
  DROP CONSTRAINT IF EXISTS notification_deliveries_storefront_fk;
ALTER TABLE notification_deliveries ADD CONSTRAINT notification_deliveries_storefront_fk
  FOREIGN KEY (tenant_id, company_id, storefront_id)
  REFERENCES storefronts (tenant_id, company_id, id);
ALTER TABLE notification_deliveries
  DROP CONSTRAINT IF EXISTS notification_deliveries_recipient_type_ck;
ALTER TABLE notification_deliveries ADD CONSTRAINT notification_deliveries_recipient_type_ck
  CHECK (recipient_type IN ('CUSTOMER', 'USER', 'ACCESS_REQUEST'));
-- `recipient_ref` = lower(recipient_type):id:hash sudah berlaku untuk ACCESS_REQUEST
-- (`access_request:…`), jadi CHECK ref tidak berubah.
ALTER TABLE notification_deliveries
  DROP CONSTRAINT IF EXISTS notification_deliveries_account_ck;
ALTER TABLE notification_deliveries ADD CONSTRAINT notification_deliveries_account_ck CHECK (
  (template_key IN ('customer_activate', 'customer_reset_password', 'customer_password_changed'))
    = (storefront_id IS NOT NULL)
  AND (template_key IN ('customer_activate', 'customer_reset_password'))
    = (recipient_type = 'ACCESS_REQUEST')
);

-- ---------------------------------------------------------------------------
-- 9. order_attributions: path halaman akses akun dapat memuat token [K]
-- ---------------------------------------------------------------------------
ALTER TABLE order_attributions DROP CONSTRAINT IF EXISTS order_attributions_path_ck;
ALTER TABLE order_attributions ADD CONSTRAINT order_attributions_path_ck CHECK (
  landing_path IS NULL
  OR (landing_path LIKE '/%' AND landing_path !~* 'pesanan' AND landing_path !~* '/akun/akses'
      AND landing_path !~ '[?#]')
);

-- ---------------------------------------------------------------------------
-- 10. RLS (ADR-0029) dan grant per kolom
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
BEGIN
  FOREACH t IN ARRAY ARRAY['customer_credentials', 'customer_addresses', 'customer_access_requests'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format('CREATE POLICY %I ON %I USING %s WITH CHECK %s', t || '_tenant_isolation', t, pred, pred);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    GRANT SELECT, INSERT ON customer_credentials TO app_rw;
    GRANT UPDATE (password_hash, password_changed_at, updated_at) ON customer_credentials TO app_rw;
    -- Alamat dihapus oleh pemiliknya; pindah akun dicegah trigger.
    GRANT SELECT, INSERT, UPDATE, DELETE ON customer_addresses TO app_rw;
    -- DELETE untuk job harian (data dihapus 7 hari sesudah dibuat).
    GRANT SELECT, INSERT, DELETE ON customer_access_requests TO app_rw;
    GRANT UPDATE (expires_at, used_at) ON customer_access_requests TO app_rw;
    GRANT UPDATE (full_name, phone, kind, activated_at, updated_at) ON customer_accounts TO app_rw;
    GRANT UPDATE (account_linked_at) ON orders TO app_rw;
  END IF;
END;
$$;

COMMIT;
