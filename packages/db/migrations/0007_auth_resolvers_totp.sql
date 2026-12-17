-- 0007_auth_resolvers_totp.sql — ADR-0044
--
-- 1. Dua fungsi resolver read-only SECURITY DEFINER (pola ADR-0034):
--      auth_resolve_staff_memberships(user_id)  → tenant/company untuk login STAFF
--      auth_find_session(token_hash)            → session dari cookie sebelum tenant diketahui
-- 2. Tabel user_mfa_totp_secrets (secret TOTP terenkripsi AES-256-GCM oleh
--    aplikasi; kunci di MFA_SECRET_KEY, tidak pernah di database) — DEF-41.
--
-- Forward-only, idempotent.

\set ON_ERROR_STOP on

-- ---------------------------------------------------------------------------
-- 1a. Resolver membership STAFF (hanya untuk role auth)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION auth_resolve_staff_memberships(p_user_id uuid)
RETURNS TABLE (tenant_id uuid, company_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT tm.tenant_id,
         (SELECT cm.company_id
            FROM company_memberships cm
            JOIN companies c ON c.tenant_id = cm.tenant_id AND c.id = cm.company_id
           WHERE cm.tenant_id = tm.tenant_id
             AND cm.user_id = tm.user_id
             AND cm.status = 'ACTIVE'
             AND c.status = 'ACTIVE'
           ORDER BY cm.company_id
           LIMIT 1) AS company_id
    FROM tenant_memberships tm
    JOIN tenants t ON t.id = tm.tenant_id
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
SET search_path = pg_catalog, public
AS $$
  SELECT s.id, s.user_id, s.audience, s.tenant_id, s.company_id, s.storefront_id,
         s.mfa_satisfied, s.expires_at, s.revoked_at
    FROM sessions s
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
CREATE TABLE IF NOT EXISTS user_mfa_totp_secrets (
  user_id uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  secret_ciphertext bytea NOT NULL,
  nonce bytea NOT NULL,
  auth_tag bytea NOT NULL,
  key_version smallint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  CONSTRAINT user_mfa_totp_secrets_nonce_ck CHECK (octet_length(nonce) = 12),
  CONSTRAINT user_mfa_totp_secrets_tag_ck CHECK (octet_length(auth_tag) = 16),
  CONSTRAINT user_mfa_totp_secrets_key_version_ck CHECK (key_version > 0)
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
