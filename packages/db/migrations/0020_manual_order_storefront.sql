-- 0020_manual_order_storefront.sql — R1a slice S5c: storefront internal order manual,
-- verifikasi bukti oleh pengunggah.
--
-- Kontrak: docs/contracts/r1a/10-kontrak-pembayaran.md §7.3. FR-063, 3.1.8.5, DEC-R1A-34–36,
-- DEF-R1A-83.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. storefronts.kind ('PUBLIC' default, 'MANUAL_ORDER'): kind tidak berubah setelah dibuat;
--      MANUAL_ORDER ⇔ channel ber-kode MANUAL; satu MANUAL_ORDER per company (indeks unik
--      parsial).
--   3. storefront_domains menolak storefront MANUAL_ORDER (tanpa domain → tidak pernah
--      ditemukan resolver host, tanpa cart/checkout/halaman publik).
--   4. Data: channel MANUAL + storefront "Order manual" untuk setiap company yang ada
--      (ON CONFLICT, aktor sistem). Provisioning membuat yang sama untuk company baru.
--   5. payment_proofs.self_verification_reason (DEC-R1A-36): receipt atas bukti yang
--      diunggah pengguna yang sama wajib alasan 10–500 karakter; payment_proofs_immutable
--      menambah kolom itu ke daftar kolom hasil review; grant UPDATE kolom.
--   Catatan: komentar header 0019 menyebut dedup webhook "per tenant"; constraint-nya
--   global (provider, provider_event_id), sesuai kontrak 10 §7.1.
--
-- Forward-only, idempotent. Tidak mengubah RLS atau FK.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0020: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. storefronts.kind
-- ---------------------------------------------------------------------------
ALTER TABLE storefronts ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'PUBLIC';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'storefronts_kind_ck') THEN
    ALTER TABLE storefronts
      ADD CONSTRAINT storefronts_kind_ck CHECK (kind IN ('PUBLIC', 'MANUAL_ORDER'));
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS storefronts_manual_order_uq
  ON storefronts (tenant_id, company_id) WHERE kind = 'MANUAL_ORDER';

-- kind tetap; MANUAL_ORDER ⇔ channel MANUAL (channel dibaca dari company yang sama).
CREATE OR REPLACE FUNCTION storefronts_kind_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  channel_code text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION 'storefronts: kind tidak dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'storefronts_kind_guard';
  END IF;
  SELECT c.code INTO channel_code FROM channels c
   WHERE c.tenant_id = NEW.tenant_id AND c.company_id = NEW.company_id AND c.id = NEW.channel_id;
  IF (NEW.kind = 'MANUAL_ORDER') IS DISTINCT FROM (channel_code = 'MANUAL') THEN
    RAISE EXCEPTION 'storefronts: MANUAL_ORDER wajib dan hanya di channel MANUAL'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'storefronts_kind_guard';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS storefronts_kind_guard ON storefronts;
CREATE TRIGGER storefronts_kind_guard
  BEFORE INSERT OR UPDATE OF kind, channel_id ON storefronts
  FOR EACH ROW EXECUTE FUNCTION storefronts_kind_guard();

-- ---------------------------------------------------------------------------
-- 3. Storefront internal tanpa domain
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION storefront_domains_public_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM storefronts s
     WHERE s.tenant_id = NEW.tenant_id AND s.company_id = NEW.company_id
       AND s.id = NEW.storefront_id AND s.kind = 'MANUAL_ORDER'
  ) THEN
    RAISE EXCEPTION 'storefront_domains: storefront order manual tidak boleh punya domain'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'storefront_domains_public_only';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS storefront_domains_public_only ON storefront_domains;
CREATE TRIGGER storefront_domains_public_only
  BEFORE INSERT OR UPDATE OF storefront_id, tenant_id, company_id ON storefront_domains
  FOR EACH ROW EXECUTE FUNCTION storefront_domains_public_only();

-- ---------------------------------------------------------------------------
-- 4. Data: channel MANUAL + storefront "Order manual" per company
-- ---------------------------------------------------------------------------
INSERT INTO channels (id, tenant_id, company_id, code, name, status, created_by)
SELECT gen_random_uuid(), c.tenant_id, c.id, 'MANUAL', 'Order manual', 'ACTIVE',
       '00000000-0000-7000-8000-000000000000'::uuid
  FROM companies c
ON CONFLICT (tenant_id, company_id, code) DO NOTHING;

INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, status, kind, created_by)
SELECT gen_random_uuid(), ch.tenant_id, ch.company_id, ch.id, 'Order manual', 'ACTIVE',
       'MANUAL_ORDER', '00000000-0000-7000-8000-000000000000'::uuid
  FROM channels ch
 WHERE ch.code = 'MANUAL'
ON CONFLICT (tenant_id, company_id) WHERE kind = 'MANUAL_ORDER' DO NOTHING;

-- ---------------------------------------------------------------------------
-- 5. Verifikasi bukti oleh pengunggah (DEC-R1A-36)
-- ---------------------------------------------------------------------------
ALTER TABLE payment_proofs ADD COLUMN IF NOT EXISTS self_verification_reason text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_proofs_self_verify_ck') THEN
    ALTER TABLE payment_proofs
      ADD CONSTRAINT payment_proofs_self_verify_ck CHECK (
        -- Alasan hanya untuk bukti yang diterima oleh pengunggahnya sendiri, dan wajib ada
        -- dalam keadaan itu.
        (self_verification_reason IS NULL
          AND NOT (status = 'ACCEPTED' AND uploaded_by_user_id IS NOT NULL
                   AND uploaded_by_user_id = reviewed_by_user_id))
        OR (self_verification_reason IS NOT NULL
          AND status = 'ACCEPTED' AND uploaded_by_user_id IS NOT NULL
          AND uploaded_by_user_id = reviewed_by_user_id
          AND char_length(btrim(self_verification_reason)) BETWEEN 10 AND 500)
      );
  END IF;
END;
$$;

-- Sama dengan 0017, ditambah self_verification_reason sebagai kolom hasil review.
CREATE OR REPLACE FUNCTION payment_proofs_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[] := ARRAY[
    'status', 'reject_reason', 'reviewed_by_user_id', 'reviewed_at',
    'duplicate_override_reason', 'self_verification_reason', 'updated_at'
  ];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment_proofs: DELETE ditolak'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_proofs_immutable';
  END IF;
  IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
    RAISE EXCEPTION 'payment_proofs: hanya hasil review yang dapat diubah'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_proofs_immutable';
  END IF;
  IF OLD.status <> 'SUBMITTED' THEN
    RAISE EXCEPTION 'payment_proofs: bukti % sudah direview', OLD.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_proofs_immutable';
  END IF;
  -- Bukti ACCEPTED wajib punya receipt (receipt di-insert lebih dulu, 10 §5 butir 7).
  IF NEW.status = 'ACCEPTED' AND NOT EXISTS (
    SELECT 1 FROM payment_receipts r
     WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id AND r.proof_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'payment_proofs: bukti diterima tanpa receipt'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_proofs_accept_receipt';
  END IF;
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    GRANT UPDATE (self_verification_reason) ON payment_proofs TO app_rw;
  END IF;
END;
$$;

COMMIT;
