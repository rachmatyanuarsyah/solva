-- 0019_notifications_manual_orders.sql — R1a slice S5c: notifikasi email, order manual
--
-- Kontrak: docs/contracts/r1a/10-kontrak-pembayaran.md §7. FR-063, FR-125–FR-127, 3.1.8.5,
-- email.md. DEC-R1A-31.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. notification_deliveries (§7.1): satu baris per (event, template, penerima); TANPA alamat
--      plaintext — penerima = referensi customer_accounts/users + hash alamat.
--   3. notification_webhook_events (§7.1): dedup event webhook provider per tenant (id Svix).
--      Webhook menemukan tenant/company dari tag email yang ditandatangani (bukan pencarian
--      lintas tenant): tidak ada SECURITY DEFINER baru.
--   4. Order manual (§7.3): orders_immutable dan order_lines_immutable dilonggarkan HANYA untuk
--      order DRAFT; orders_transition menambah DRAFT → PLACED | CANCELLED; orders_placed_ck
--      menerima draft yang dibuang (CANCELLED tanpa placed_at). Setelah PLACED semua penjaga
--      S4a/S5 berlaku lagi.
--   5. RLS FORCE + grant app_rw (UPDATE kolom header DRAFT, UPDATE/DELETE order_lines; trigger
--      menolak semuanya selain untuk DRAFT).
--
-- Forward-only, idempotent.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0019: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. notification_deliveries (10 §7.1)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS notification_deliveries (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  event_id uuid NOT NULL,
  template_key text NOT NULL,
  channel text NOT NULL DEFAULT 'EMAIL',
  recipient_type text NOT NULL,
  recipient_id uuid NOT NULL,
  -- SHA-256 alamat saat dijadwalkan (bukan alamatnya); alamat dibaca dari pemiliknya saat kirim.
  recipient_hash bytea NOT NULL,
  -- Referensi penerima untuk keunikan: '<type>:<id>:<hash hex>' (tanpa alamat plaintext).
  recipient_ref text NOT NULL,
  order_id uuid,
  status text NOT NULL DEFAULT 'PENDING',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  provider_message_id text,
  last_error text,
  sent_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notification_deliveries_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT notification_deliveries_key_uq UNIQUE (tenant_id, company_id, event_id, template_key, recipient_ref),
  CONSTRAINT notification_deliveries_order_fk FOREIGN KEY (tenant_id, company_id, order_id)
    REFERENCES orders (tenant_id, company_id, id),
  CONSTRAINT notification_deliveries_channel_ck CHECK (channel = 'EMAIL'),
  CONSTRAINT notification_deliveries_recipient_type_ck CHECK (recipient_type IN ('CUSTOMER', 'USER')),
  CONSTRAINT notification_deliveries_hash_ck CHECK (octet_length(recipient_hash) = 32),
  CONSTRAINT notification_deliveries_ref_ck CHECK (
    recipient_ref = lower(recipient_type) || ':' || recipient_id::text || ':' || encode(recipient_hash, 'hex')
  ),
  CONSTRAINT notification_deliveries_template_ck CHECK (template_key ~ '^[a-z][a-z0-9_.]{2,63}$'),
  CONSTRAINT notification_deliveries_status_ck CHECK (status IN (
    'PENDING', 'SENT', 'DELIVERED', 'BOUNCED', 'COMPLAINED', 'FAILED'
  )),
  CONSTRAINT notification_deliveries_attempts_ck CHECK (attempts BETWEEN 0 AND 10),
  -- Pesan galat di-redact aplikasi; dibatasi panjang agar tidak menampung isi email.
  CONSTRAINT notification_deliveries_error_ck CHECK (last_error IS NULL OR char_length(last_error) <= 500),
  CONSTRAINT notification_deliveries_sent_ck CHECK (
    (status IN ('PENDING', 'FAILED')) OR (sent_at IS NOT NULL AND provider_message_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS notification_deliveries_due_idx
  ON notification_deliveries (tenant_id, company_id, next_attempt_at)
  WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS notification_deliveries_provider_idx
  ON notification_deliveries (tenant_id, company_id, provider_message_id)
  WHERE provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS notification_deliveries_order_idx
  ON notification_deliveries (tenant_id, company_id, order_id)
  WHERE order_id IS NOT NULL;

-- Identitas baris tidak berubah setelah dibuat; hanya status pengiriman yang bergerak.
CREATE OR REPLACE FUNCTION notification_deliveries_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['status', 'attempts', 'next_attempt_at', 'provider_message_id',
                          'last_error', 'sent_at', 'delivered_at', 'updated_at'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'notification_deliveries: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'notification_deliveries_guard';
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'notification_deliveries: identitas pengiriman tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'notification_deliveries_guard';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'notification_deliveries: attempts hanya naik'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'notification_deliveries_guard';
  END IF;
  -- FAILED final; status webhook (DELIVERED/BOUNCED/COMPLAINED) hanya dari SENT atau sesamanya.
  IF OLD.status = 'FAILED' AND NEW.status <> 'FAILED' THEN
    RAISE EXCEPTION 'notification_deliveries: FAILED final'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'notification_deliveries_guard';
  END IF;
  IF NEW.status IN ('DELIVERED', 'BOUNCED', 'COMPLAINED') AND OLD.status = 'PENDING' THEN
    RAISE EXCEPTION 'notification_deliveries: status webhook sebelum terkirim'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'notification_deliveries_guard';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS notification_deliveries_guard ON notification_deliveries;
CREATE TRIGGER notification_deliveries_guard
  BEFORE UPDATE OR DELETE ON notification_deliveries
  FOR EACH ROW EXECUTE FUNCTION notification_deliveries_guard();

-- ---------------------------------------------------------------------------
-- 3. notification_webhook_events (10 §7.1): dedup id event provider
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS notification_webhook_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  provider text NOT NULL,
  provider_event_id text NOT NULL,
  event_type text NOT NULL,
  delivery_id uuid,
  received_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notification_webhook_events_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT notification_webhook_events_provider_uq UNIQUE (tenant_id, provider, provider_event_id),
  CONSTRAINT notification_webhook_events_delivery_fk FOREIGN KEY (tenant_id, company_id, delivery_id)
    REFERENCES notification_deliveries (tenant_id, company_id, id),
  CONSTRAINT notification_webhook_events_provider_ck CHECK (provider = 'RESEND'),
  CONSTRAINT notification_webhook_events_event_ck CHECK (char_length(provider_event_id) BETWEEN 1 AND 128),
  CONSTRAINT notification_webhook_events_type_ck CHECK (char_length(event_type) BETWEEN 1 AND 64)
);

CREATE OR REPLACE FUNCTION notification_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%: append-only', TG_TABLE_NAME
    USING ERRCODE = 'check_violation', CONSTRAINT = 'notification_append_only';
END;
$$;

DROP TRIGGER IF EXISTS notification_webhook_events_append_only ON notification_webhook_events;
CREATE TRIGGER notification_webhook_events_append_only
  BEFORE UPDATE OR DELETE ON notification_webhook_events
  FOR EACH ROW EXECUTE FUNCTION notification_append_only();

-- ---------------------------------------------------------------------------
-- 4. Order manual (10 §7.3)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION orders_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY['status', 'updated_at', 'access_token_hash'];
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
      'prices_include_tax', 'shipping_amount', 'unique_code_amount', 'total_amount', 'snapshot'
    ];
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

CREATE OR REPLACE FUNCTION order_lines_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY[]::text[];
  order_status text;
BEGIN
  -- Baris order DRAFT boleh diubah/dihapus (10 §7.3); order dikunci agar status tidak berubah
  -- di tengah pengeditan.
  SELECT status INTO order_status FROM orders
   WHERE tenant_id = OLD.tenant_id AND company_id = OLD.company_id AND id = OLD.order_id
   FOR SHARE;
  IF order_status = 'DRAFT' THEN
    IF TG_OP = 'UPDATE' AND (NEW.order_id, NEW.tenant_id, NEW.company_id, NEW.id)
         IS DISTINCT FROM (OLD.order_id, OLD.tenant_id, OLD.company_id, OLD.id) THEN
      RAISE EXCEPTION 'order_lines: identitas baris tidak dapat diubah'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'order_lines_immutable';
    END IF;
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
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
  RETURN NEW;
END;
$$;

-- Draft yang dibuang (DRAFT → CANCELLED) tidak pernah ditempatkan: tanpa placed_at/batas waktu.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_placed_ck;
ALTER TABLE orders ADD CONSTRAINT orders_placed_ck CHECK (
  status = 'DRAFT'
  OR (placed_at IS NOT NULL AND payment_deadline_at IS NOT NULL AND payment_deadline_at > placed_at)
  OR (status = 'CANCELLED' AND placed_at IS NULL AND payment_deadline_at IS NULL)
);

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
    ('CONFIRMED', 'CANCELLED')
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'orders: transisi % → % ditolak', OLD.status, NEW.status
    USING ERRCODE = 'check_violation', CONSTRAINT = 'orders_transition';
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. RLS (ADR-0029, WITH CHECK = USING sesuai 0008) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
  tbls text[] := ARRAY['notification_deliveries', 'notification_webhook_events'];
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
    GRANT UPDATE (status, attempts, next_attempt_at, provider_message_id, last_error, sent_at,
                  delivered_at, updated_at)
      ON notification_deliveries TO app_rw;
    -- Header DRAFT (trigger orders_immutable menolak kolom ini untuk status lain).
    GRANT UPDATE (order_number, placed_at, payment_deadline_at, customer_account_id,
                  shipping_method_id, subtotal_amount, discount_amount, tax_amount,
                  prices_include_tax, shipping_amount, unique_code_amount, total_amount, snapshot)
      ON orders TO app_rw;
    -- Baris DRAFT (trigger order_lines_immutable menolak untuk status lain).
    GRANT UPDATE, DELETE ON order_lines TO app_rw;
  END IF;
END;
$$;

COMMIT;
