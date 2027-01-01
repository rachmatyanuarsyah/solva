-- 0037 — domain custom (kontrak R1a 19 §1, S2c; FR-022).
--
-- 1. Kolom verifikasi pada storefront_domains; subject_domain pada notification_deliveries
--    (email domain tetap dapat disusun sesudah domainnya dihapus, 19 §7).
-- 2. Unik domain hanya untuk klaim yang sudah terbukti (VERIFIED/ACTIVE), DEF-R1A-158.
-- 3. app_rw: UPDATE per kolom; domain, jenis, token, dan kepemilikan tidak dapat diubah.
--    DELETE hanya baris CUSTOM.
--
-- Tidak melonggarkan RLS atau FK komposit; tidak menambah SECURITY DEFINER.
-- Idempotent (IF NOT EXISTS / CREATE OR REPLACE).

BEGIN;

ALTER TABLE storefront_domains ADD COLUMN IF NOT EXISTS verification_token text;
ALTER TABLE storefront_domains ADD COLUMN IF NOT EXISTS verification_started_at timestamptz;
ALTER TABLE storefront_domains ADD COLUMN IF NOT EXISTS last_checked_at timestamptz;
ALTER TABLE storefront_domains ADD COLUMN IF NOT EXISTS last_failure_counted_on date;
ALTER TABLE storefront_domains ADD COLUMN IF NOT EXISTS last_tls_attempt_at timestamptz;
ALTER TABLE storefront_domains ADD COLUMN IF NOT EXISTS failure_reason text;

ALTER TABLE storefront_domains DROP CONSTRAINT IF EXISTS storefront_domains_failure_reason_ck;
ALTER TABLE storefront_domains ADD CONSTRAINT storefront_domains_failure_reason_ck CHECK (
  failure_reason IS NULL
  OR failure_reason IN ('TXT_MISSING', 'TXT_MISMATCH', 'NOT_POINTED', 'IN_USE', 'TLS_FAILED'));

CREATE UNIQUE INDEX IF NOT EXISTS storefront_domains_claimed_uq
  ON storefront_domains (domain) WHERE status IN ('VERIFIED', 'ACTIVE');
CREATE UNIQUE INDEX IF NOT EXISTS storefront_domains_storefront_domain_uq
  ON storefront_domains (storefront_id, domain);
CREATE UNIQUE INDEX IF NOT EXISTS storefront_domains_custom_uq
  ON storefront_domains (storefront_id) WHERE domain_type = 'CUSTOM';
ALTER TABLE storefront_domains DROP CONSTRAINT IF EXISTS storefront_domains_domain_uq;

ALTER TABLE notification_deliveries ADD COLUMN IF NOT EXISTS subject_domain text;

CREATE OR REPLACE FUNCTION storefront_domains_delete_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Termasuk role login anggota app_rw; superuser (anggota semua role) dikecualikan.
  IF OLD.domain_type <> 'CUSTOM' AND pg_has_role(current_user, 'app_rw', 'MEMBER')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'subdomain platform tidak dapat dihapus' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS storefront_domains_delete_guard ON storefront_domains;
CREATE TRIGGER storefront_domains_delete_guard BEFORE DELETE ON storefront_domains
  FOR EACH ROW EXECUTE FUNCTION storefront_domains_delete_guard();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    REVOKE UPDATE ON storefront_domains FROM app_rw;
    GRANT UPDATE (status, is_primary, verified_at, activated_at, verification_started_at,
                  last_verified_at, last_checked_at, last_failure_counted_on,
                  last_tls_attempt_at, consecutive_verification_failures, failure_reason,
                  updated_at)
      ON storefront_domains TO app_rw;
  END IF;
END;
$$;

COMMIT;
