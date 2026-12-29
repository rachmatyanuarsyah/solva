-- 0031_export_jobs.sql — R1a slice S10c: pekerjaan ekspor data company.
--
-- Kontrak: docs/contracts/r1a/16-kontrak-audit-ekspor.md §5. FR-008, DEC-R1A-108–122.
--
-- Isi:
--   1. Assert migrator (superuser/BYPASSRLS).
--   2. export_jobs: antrean dan riwayat; satu pekerjaan aktif per company.
--   3. export_objects: setiap berkas yang mungkin ada di bucket, ditulis sebelum diunggah.
--   4. RLS FORCE + grant app_rw. Tanpa BYPASSRLS atau SECURITY DEFINER baru.
--
-- Forward-only, idempotent.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0031: migrator % wajib superuser atau BYPASSRLS', current_user;
  END IF;
END;
$$;

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 2. export_jobs (16 §5.1)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS export_jobs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  datasets text[] NOT NULL,
  status text NOT NULL DEFAULT 'QUEUED',
  claimed_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  expires_at timestamptz,
  object_key text,
  size_bytes bigint,
  row_count bigint,
  error_code text,
  -- Berkas hasil sudah dihapus dari bucket.
  deleted_at timestamptz,
  CONSTRAINT export_jobs_company_fk FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id),
  CONSTRAINT export_jobs_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT export_jobs_datasets_ck CHECK (
    cardinality(datasets) BETWEEN 1 AND 20 AND array_position(datasets, NULL) IS NULL
  ),
  CONSTRAINT export_jobs_attempts_ck CHECK (
    attempts BETWEEN 0 AND 3 AND (attempts = 0) = (claimed_until IS NULL)
  ),
  CONSTRAINT export_jobs_result_ck CHECK (
    CASE
      WHEN status = 'QUEUED' THEN attempts = 0 AND finished_at IS NULL
        AND num_nonnulls(expires_at, object_key, size_bytes, row_count, error_code, deleted_at) = 0
      WHEN status = 'RUNNING' THEN attempts > 0 AND finished_at IS NULL
        AND num_nonnulls(expires_at, object_key, size_bytes, row_count, error_code, deleted_at) = 0
      WHEN status = 'READY' THEN attempts > 0 AND finished_at IS NOT NULL
        AND num_nonnulls(expires_at, object_key, size_bytes, row_count) = 4
        AND expires_at > finished_at AND size_bytes > 0 AND row_count >= 0
        AND num_nonnulls(error_code, deleted_at) = 0
      WHEN status = 'EXPIRED' THEN finished_at IS NOT NULL
        AND num_nonnulls(expires_at, object_key, size_bytes, row_count) = 4
        AND error_code IS NULL
      WHEN status = 'FAILED' THEN attempts > 0 AND finished_at IS NOT NULL
        AND error_code IS NOT NULL
        AND error_code IN ('PERMISSION_REVOKED', 'TOO_LARGE', 'TIMEOUT', 'STORAGE_NOT_CONFIGURED',
                           'INTERNAL')
        AND num_nonnulls(expires_at, object_key, size_bytes, row_count, deleted_at) = 0
      ELSE false
    END
  )
);
-- Paling banyak satu pekerjaan aktif per company [K].
CREATE UNIQUE INDEX IF NOT EXISTS export_jobs_active_uq
  ON export_jobs (tenant_id, company_id) WHERE status IN ('QUEUED', 'RUNNING');
CREATE INDEX IF NOT EXISTS export_jobs_history_idx
  ON export_jobs (tenant_id, company_id, created_at DESC, id DESC);

CREATE OR REPLACE FUNCTION export_jobs_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  mutable text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'QUEUED' THEN
      RETURN NEW;
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    mutable := CASE
      -- Klaim: selalu satu percobaan baru.
      WHEN NEW.status = 'RUNNING' AND OLD.status IN ('QUEUED', 'RUNNING')
        AND NEW.attempts = OLD.attempts + 1 THEN ARRAY['status', 'attempts', 'claimed_until']
      -- Menunggu sebelum percobaan berikutnya.
      WHEN NEW.status = 'RUNNING' AND OLD.status = 'RUNNING' THEN ARRAY['claimed_until']
      WHEN OLD.status = 'RUNNING' AND NEW.status = 'READY' THEN
        ARRAY['status', 'finished_at', 'expires_at', 'object_key', 'size_bytes', 'row_count']
      WHEN OLD.status = 'RUNNING' AND NEW.status = 'FAILED' THEN
        ARRAY['status', 'finished_at', 'error_code']
      WHEN OLD.status = 'READY' AND NEW.status = 'EXPIRED' AND OLD.expires_at <= clock_timestamp()
        THEN ARRAY['status']
      WHEN OLD.status = 'EXPIRED' AND NEW.status = 'EXPIRED' AND OLD.deleted_at IS NULL
        THEN ARRAY['deleted_at']
    END;
    IF mutable IS NOT NULL
       AND (to_jsonb(NEW) - mutable) IS NOT DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'export_jobs: % ditolak', TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'export_jobs_guard';
END;
$$;
DROP TRIGGER IF EXISTS export_jobs_guard ON export_jobs;
CREATE TRIGGER export_jobs_guard
  BEFORE INSERT OR UPDATE OR DELETE ON export_jobs
  FOR EACH ROW EXECUTE FUNCTION export_jobs_guard();

-- ---------------------------------------------------------------------------
-- 3. export_objects (16 §5.1, §5.2)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS export_objects (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  export_job_id uuid NOT NULL,
  attempt integer NOT NULL,
  object_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deleted_at timestamptz,
  CONSTRAINT export_objects_tenant_company_id_uq UNIQUE (tenant_id, company_id, id),
  CONSTRAINT export_objects_attempt_uq UNIQUE (tenant_id, company_id, export_job_id, attempt),
  CONSTRAINT export_objects_key_uq UNIQUE (object_key),
  CONSTRAINT export_objects_job_fk FOREIGN KEY (tenant_id, company_id, export_job_id)
    REFERENCES export_jobs (tenant_id, company_id, id),
  -- Kunci berbeda per percobaan: percobaan lama tidak dapat menimpa hasil yang sudah READY [K].
  CONSTRAINT export_objects_key_ck CHECK (
    attempt BETWEEN 1 AND 3
    AND object_key = 'exports/' || tenant_id::text || '/' || company_id::text || '/'
                  || export_job_id::text || '/' || attempt::text || '.zip'
  )
);
CREATE INDEX IF NOT EXISTS export_objects_pending_idx
  ON export_objects (tenant_id, company_id, created_at) WHERE deleted_at IS NULL;

CREATE OR REPLACE FUNCTION export_objects_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.deleted_at IS NULL THEN
      RETURN NEW;
    END IF;
  ELSIF TG_OP = 'UPDATE' AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
        AND (to_jsonb(NEW) - 'deleted_at') IS NOT DISTINCT FROM (to_jsonb(OLD) - 'deleted_at') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'export_objects: % ditolak', TG_OP
    USING ERRCODE = 'check_violation', CONSTRAINT = 'export_objects_guard';
END;
$$;
DROP TRIGGER IF EXISTS export_objects_guard ON export_objects;
CREATE TRIGGER export_objects_guard
  BEFORE INSERT OR UPDATE OR DELETE ON export_objects
  FOR EACH ROW EXECUTE FUNCTION export_objects_guard();

-- ---------------------------------------------------------------------------
-- 4. RLS (ADR-0029, WITH CHECK = USING) dan grant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
BEGIN
  FOREACH t IN ARRAY ARRAY['export_jobs', 'export_objects'] LOOP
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
    GRANT UPDATE (status, claimed_until, attempts, finished_at, expires_at, object_key, size_bytes,
                  row_count, error_code, deleted_at) ON export_jobs TO app_rw;
    GRANT UPDATE (deleted_at) ON export_objects TO app_rw;
  END IF;
END;
$$;

COMMIT;
