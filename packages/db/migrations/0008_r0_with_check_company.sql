-- 0008_r0_with_check_company.sql — DEF-R1A-08 (issue #77)
--
-- Policy RLS company-scoped di 0001 memakai WITH CHECK yang hanya membandingkan
-- tenant_id. Dengan konteks company A1, INSERT/UPDATE baris milik company A2
-- (tenant sama) lolos, padahal USING menyembunyikan baris itu dari konteks A1.
--
-- Migration ini menyamakan WITH CHECK dengan USING pada 14 tabel company-scoped
-- R0, pola yang sama dengan 0006:
--   * konteks company kosong  -> seluruh tenant (DEF-03, ADR-0029 §2), tidak berubah;
--   * konteks company di-set  -> baris yang ditulis WAJIB milik company itu.
--     Baris ber-company_id NULL juga ditolak, konsisten dengan USING yang sudah
--     menyembunyikannya dari konteks company (pola R1a-03 idempotency).
--
-- Ini PENGETATAN, bukan pelonggaran (ADR-0043). Tabel tenant-scoped murni
-- (tanpa company_id) tidak disentuh.
--
-- Forward-only, idempotent (DROP POLICY IF EXISTS sebelum CREATE).

\set ON_ERROR_STOP on

DO $$
DECLARE
  t text;
  company_tables text[] := ARRAY[
    'company_memberships',
    'branches',
    'channels',
    'storefronts',
    'storefront_domains',
    'module_settings',
    'config_parameters',
    'document_sequences',
    'outbox_events',
    'idempotency_records',
    'audit_logs',
    'job_runs',
    'sessions',
    'role_assignments'
  ];
  pred text := '(tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid AND (coalesce(nullif(current_setting(''app.company_id'', true), ''''), '''') = '''' OR company_id = nullif(current_setting(''app.company_id'', true), '''')::uuid))';
BEGIN
  FOREACH t IN ARRAY company_tables LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_tenant_isolation', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING %s WITH CHECK %s',
      t || '_tenant_isolation', t, pred, pred
    );
  END LOOP;
END;
$$;
