-- 0030_audit_read.sql — R1a slice S10c: pembacaan audit log tenant.
--
-- Kontrak: docs/contracts/r1a/16-kontrak-audit-ekspor.md §3.3. FR-008.
--
-- Isi: indeks daftar audit log per tenant, per company, dan baris bertanda ("Disetujui sendiri").
-- Tanpa tabel, grant, atau policy baru.
--
-- Forward-only, idempotent. CREATE INDEX menahan penulisan audit (dan mutasi yang mengauditnya)
-- selama dibangun; ±1 detik per juta baris.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0030: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS audit_logs_tenant_page_idx
  ON audit_logs (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS audit_logs_company_page_idx
  ON audit_logs (tenant_id, company_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS audit_logs_flagged_idx
  ON audit_logs (tenant_id, created_at DESC, id DESC) WHERE flags <> '{}';

COMMIT;
