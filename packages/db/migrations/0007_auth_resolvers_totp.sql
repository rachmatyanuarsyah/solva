-- 0007_auth_resolvers_totp.sql — ADR-0044
--
-- 1. Dua fungsi resolver read-only SECURITY DEFINER (pola ADR-0034):
--      auth_resolve_staff_memberships(user_id)  → tenant/company untuk login STAFF
--      auth_find_session(token_hash)            → session dari cookie sebelum tenant diketahui
-- 2. Tabel user_mfa_totp_secrets (secret TOTP terenkripsi AES-256-GCM oleh
--    aplikasi; kunci di MFA_SECRET_KEY, tidak pernah di database) — DEF-41.
--    Termasuk: langkah TOTP terakhir yang dipakai (anti-replay, RFC 6238 §5.2),
--    penguncian MFA setelah kegagalan berturut-turut, dan enrolment tertunda
--    yang baru berlaku setelah dikonfirmasi dengan kode dari secret baru.
-- 3. search_path fungsi SECURITY DEFINER menaruh pg_temp TERAKHIR — termasuk
--    resolve_storefront_by_host (0001) — supaya tabel sementara tidak bisa
--    membayangi tabel yang dibaca fungsi.
--
-- Satu transaksi: tidak ada jendela di mana fungsi baru sudah ada dengan
-- EXECUTE untuk PUBLIC (default PostgreSQL) sebelum REVOKE berjalan.
-- Forward-only, idempotent.

\set ON_ERROR_STOP on

BEGIN;

-- ---------------------------------------------------------------------------
-- 1a. Resolver membership STAFF (hanya untuk role auth)
-- ---------------------------------------------------------------------------
-- Urutan tenant_id deterministik. User dengan membership di beberapa tenant
-- masuk ke tenant pertama; pemilihan tenant saat login belum didukung
-- (ADR-0044 §Konsekuensi).
CREATE OR REPLACE FUNCTION auth_resolve_staff_memberships(p_user_id uuid)
RETURNS TABLE (tenant_id uuid, company_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT tm.tenant_id,
         (SELECT cm.company_id
            FROM public.company_memberships cm
            JOIN public.companies c ON c.tenant_id = cm.tenant_id AND c.id = cm.company_id
           WHERE cm.tenant_id = tm.tenant_id
             AND cm.user_id = tm.user_id
             AND cm.status = 'ACTIVE'
             AND c.status = 'ACTIVE'
           ORDER BY cm.company_id
           LIMIT 1) AS company_id
    FROM public.tenant_memberships tm
    JOIN public.tenants t ON t.id = tm.tenant_id
   WHERE tm.user_id = p_user_id
     AND tm.status = 'ACTIVE'
     AND t.status = 'ACTIVE'
   ORDER BY tm.tenant_id;
$$;

-- ---------------------------------------------------------------------------
-- 1b. Resolver session dari hash token (tanpa kolom rahasia)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION auth_find_session(p_token_hash text)
RETURNS TABLE (
  id uuid,
  user_id uuid,
  audience text,
  tenant_id uuid,
  company_id uuid,
  storefront_id uuid,
  mfa_satisfied boolean,
  expires_at timestamptz,
  revoked_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT s.id, s.user_id, s.audience, s.tenant_id, s.company_id, s.storefront_id,
         s.mfa_satisfied, s.expires_at, s.revoked_at
    FROM public.sessions s
   WHERE p_token_hash ~ '^[0-9a-f]{64}$'
     AND s.token_hash = p_token_hash;
$$;

GRANT USAGE ON SCHEMA public TO solva_resolver;
GRANT SELECT ON tenant_memberships, company_memberships, companies, tenants, sessions
  TO solva_resolver;

ALTER FUNCTION auth_resolve_staff_memberships(uuid) OWNER TO solva_resolver;
ALTER FUNCTION auth_find_session(text) OWNER TO solva_resolver;

REVOKE ALL ON FUNCTION auth_resolve_staff_memberships(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_find_session(text) FROM PUBLIC;

-- N1 review #81: resolver domain 0001 mendapat search_path yang sama.
ALTER FUNCTION resolve_storefront_by_host(text) SET search_path = pg_catalog, public, pg_temp;

DO $$
BEGIN
  -- Membership hanya untuk jalur auth: koneksi trafik aplikasi (app_rw) tidak
  -- boleh memetakan user id ke tenant.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_auth') THEN
    GRANT EXECUTE ON FUNCTION auth_resolve_staff_memberships(uuid) TO app_auth;
    GRANT EXECUTE ON FUNCTION auth_find_session(text) TO app_auth;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    REVOKE ALL ON FUNCTION auth_resolve_staff_memberships(uuid) FROM app_rw;
    GRANT EXECUTE ON FUNCTION auth_find_session(text) TO app_rw;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. Secret TOTP terenkripsi (platform-scoped, seperti user_credentials)
-- ---------------------------------------------------------------------------
-- active_*  : secret yang berlaku untuk login (NULL sampai enrolment pertama dikonfirmasi)
-- pending_* : secret hasil enrolment yang belum dikonfirmasi; tidak dipakai login
-- pending_recovery_hashes : hash recovery code batch baru; menggantikan batch
--                           lama hanya saat konfirmasi
CREATE TABLE IF NOT EXISTS user_mfa_totp_secrets (
  user_id uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  active_ciphertext bytea,
  active_nonce bytea,
  active_auth_tag bytea,
  active_key_version smallint,
  confirmed_at timestamptz,
  last_used_step bigint,
  pending_ciphertext bytea,
  pending_nonce bytea,
  pending_auth_tag bytea,
  pending_key_version smallint,
  pending_recovery_hashes text[],
  pending_created_at timestamptz,
  failed_attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT user_mfa_totp_secrets_active_ck CHECK (
    (active_ciphertext IS NULL AND active_nonce IS NULL AND active_auth_tag IS NULL
       AND active_key_version IS NULL AND confirmed_at IS NULL)
    OR (active_ciphertext IS NOT NULL AND octet_length(active_nonce) = 12
       AND octet_length(active_auth_tag) = 16 AND active_key_version > 0
       AND confirmed_at IS NOT NULL)
  ),
  CONSTRAINT user_mfa_totp_secrets_pending_ck CHECK (
    (pending_ciphertext IS NULL AND pending_nonce IS NULL AND pending_auth_tag IS NULL
       AND pending_key_version IS NULL AND pending_recovery_hashes IS NULL
       AND pending_created_at IS NULL)
    OR (pending_ciphertext IS NOT NULL AND octet_length(pending_nonce) = 12
       AND octet_length(pending_auth_tag) = 16 AND pending_key_version > 0
       AND pending_recovery_hashes IS NOT NULL AND pending_created_at IS NOT NULL)
  ),
  CONSTRAINT user_mfa_totp_secrets_any_ck CHECK (
    active_ciphertext IS NOT NULL OR pending_ciphertext IS NOT NULL
  ),
  CONSTRAINT user_mfa_totp_secrets_attempts_ck CHECK (failed_attempts >= 0),
  CONSTRAINT user_mfa_totp_secrets_step_ck CHECK (last_used_step IS NULL OR last_used_step >= 0)
);

-- B4 (0001): koneksi aplikasi tidak menyentuh rahasia faktor auth sama sekali.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    REVOKE ALL ON TABLE user_mfa_totp_secrets FROM app_rw;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_auth') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE user_mfa_totp_secrets TO app_auth;
  END IF;
END;
$$;

COMMIT;
