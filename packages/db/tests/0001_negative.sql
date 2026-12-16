-- ============================================================================
-- 0001_negative.sql — GATE uji negatif R0-06 (constraint, trigger, FK komposit)
--
-- Jalankan: psql -v ON_ERROR_STOP=1 -d <db> -f tests/0001_negative.sql
--
-- KONTRAK GATE INI
--   * Dijalankan oleh role privileged (pemilik tabel / superuser). Seed dibuat
--     oleh role privileged karena `tenants`/`users` baca-saja untuk app_rw
--     (N1/N2). Setiap uji yang menguji `app_rw` memakai `SET LOCAL ROLE app_rw`
--     di dalam transaksi — superuser melewati RLS dan memiliki semua hak, jadi
--     menguji sebagai superuser tidak membuktikan apa pun.
--   * `ON_ERROR_STOP on`: assertion yang gagal MENGhentikan skrip dan psql
--     keluar dengan exit code non-nol. Tidak ada assertion yang boleh "lolos
--     diam-diam" lewat NOTICE/WARNING.
--   * Setiap assertion memakai RAISE EXCEPTION saat harapan tidak terpenuhi.
--     Sebelumnya file ini memakai `\set ON_ERROR_STOP off` dan hanya mencetak
--     hasil: setiap pelanggaran tertelan dan psql SELALU keluar 0, sehingga
--     file ini tidak pernah bisa menggagalkan build.
--
-- Cakupan (S-01..S-16): setiap aturan diuji DUA arah bila masuk akal —
--   "harus DITOLAK" (constraint/trigger bekerja) dan "harus DITERIMA"
--   (constraint tidak terlalu ketat). Uji "harus DITOLAK" memakai blok
--   BEGIN/EXCEPTION: bila pernyataan TIDAK melempar, assertion gagal.
-- ============================================================================
\pset pager off
\set ON_ERROR_STOP on

-- ---------------------------------------------------------------------------
-- Fase 0 — SEED (role privileged)
-- ---------------------------------------------------------------------------
INSERT INTO plans (id, code, name) VALUES
  ('01900000-0000-7000-8000-000000000001','STARTER','Starter')
ON CONFLICT (id) DO NOTHING;

INSERT INTO tenants (id, slug, name, plan_id, status) VALUES
  ('01900000-0000-7000-8000-0000000000a1','tenant-a','Tenant A','01900000-0000-7000-8000-000000000001','ACTIVE'),
  ('01900000-0000-7000-8000-0000000000b1','tenant-b','Tenant B','01900000-0000-7000-8000-000000000001','ACTIVE')
ON CONFLICT (id) DO NOTHING;

INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by) VALUES
  ('01900000-0000-7000-8000-0000000000a2','01900000-0000-7000-8000-0000000000a1','PT A','PT A','ACTIVE','01900000-0000-7000-8000-0000000000c1'),
  ('01900000-0000-7000-8000-0000000000b2','01900000-0000-7000-8000-0000000000b1','PT B','PT B','ACTIVE','01900000-0000-7000-8000-0000000000c1')
ON CONFLICT (id) DO NOTHING;

INSERT INTO channels (id, tenant_id, company_id, code, name, created_by) VALUES
  ('01900000-0000-7000-8000-0000000000a3','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','WEBSITE','Web A','01900000-0000-7000-8000-0000000000c1'),
  ('01900000-0000-7000-8000-0000000000b3','01900000-0000-7000-8000-0000000000b1','01900000-0000-7000-8000-0000000000b2','WEBSITE','Web B','01900000-0000-7000-8000-0000000000c1')
ON CONFLICT (id) DO NOTHING;

INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, created_by) VALUES
  ('01900000-0000-7000-8000-0000000000a4','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','01900000-0000-7000-8000-0000000000a3','SF A','01900000-0000-7000-8000-0000000000c1'),
  ('01900000-0000-7000-8000-0000000000b4','01900000-0000-7000-8000-0000000000b1','01900000-0000-7000-8000-0000000000b2','01900000-0000-7000-8000-0000000000b3','SF B','01900000-0000-7000-8000-0000000000c1')
ON CONFLICT (id) DO NOTHING;

INSERT INTO users (id, email_normalized, display_name, status) VALUES
  ('01900000-0000-7000-8000-0000000000c1','u1@example.test','User One','ACTIVE'),
  ('01900000-0000-7000-8000-0000000000c2','u2@example.test','User Two','ACTIVE')
ON CONFLICT (id) DO NOTHING;

INSERT INTO roles (id, tenant_id, key, name, created_by) VALUES
  ('01900000-0000-7000-8000-0000000000d1','01900000-0000-7000-8000-0000000000a1','owner','Owner','01900000-0000-7000-8000-0000000000c1')
ON CONFLICT (id) DO NOTHING;

INSERT INTO permissions (id, key, category, description, available_from, is_platform_only) VALUES
  ('01900000-0000-7000-8000-0000000000e1','tenant.company.read','tenancy','Baca company','R0',false),
  ('01900000-0000-7000-8000-0000000000e2','platform.tenant.provision','platform','Provision tenant','R0',true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO module_definitions (id, module_key, scope, default_state, available_from) VALUES
  ('01900000-0000-7000-8000-0000000000f1','catalog','COMPANY','ACTIVE','R0'),
  ('01900000-0000-7000-8000-0000000000f2','analytics','TENANT','DISABLED','R0')
ON CONFLICT (id) DO NOTHING;

INSERT INTO config_parameter_definitions (id, parameter_key, scope, value_type, default_value, available_from) VALUES
  ('01900000-0000-7000-8000-000000000101','tax.default_rate','COMPANY','DECIMAL','{"v":0.11}'::jsonb,'R0')
ON CONFLICT (id) DO NOTHING;

INSERT INTO branches (id, tenant_id, company_id, code, name, created_by) VALUES
  ('01900000-0000-7000-8000-0000000000a5','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','HQ','HQ A','01900000-0000-7000-8000-0000000000c1'),
  ('01900000-0000-7000-8000-0000000000b5','01900000-0000-7000-8000-0000000000b1','01900000-0000-7000-8000-0000000000b2','HQ','HQ B','01900000-0000-7000-8000-0000000000c1')
ON CONFLICT (id) DO NOTHING;

INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain, domain_type, status, is_primary, activated_at, created_by) VALUES
  ('01900000-0000-7000-8000-0000000000a6','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','01900000-0000-7000-8000-0000000000a4','a.example.test','CUSTOM','ACTIVE',true, now(),'01900000-0000-7000-8000-0000000000c1')
ON CONFLICT (id) DO NOTHING;

\echo '=== F0 seed siap (role privileged) ==='

-- ---------------------------------------------------------------------------
-- Assertion
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  n bigint;
BEGIN
  -- S-01: dua assignment TENANT identik harus DITOLAK (role_assignments_active_uq,
  -- NULLS NOT DISTINCT). Tanpa NULLS NOT DISTINCT, PostgreSQL menganggap NULL
  -- distinct dan baris kedua akan masuk.
  INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
    VALUES ('01900000-0000-7000-8000-000000000201','01900000-0000-7000-8000-0000000000a1',NULL,'01900000-0000-7000-8000-0000000000c1','01900000-0000-7000-8000-0000000000d1','TENANT', '01900000-0000-7000-8000-0000000000c1');
  BEGIN
    INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
      VALUES ('01900000-0000-7000-8000-000000000202','01900000-0000-7000-8000-0000000000a1',NULL,'01900000-0000-7000-8000-0000000000c1','01900000-0000-7000-8000-0000000000d1','TENANT', '01900000-0000-7000-8000-0000000000c1');
    RAISE EXCEPTION 'S-01 GAGAL: dua assignment TENANT identik DITERIMA (role_assignments_active_uq tidak bekerja)';
  EXCEPTION WHEN unique_violation THEN
    RAISE NOTICE 'OK  S-01 dua assignment TENANT identik ditolak';
  END;

  -- S-02: setelah satu dicabut, insert baru harus DITERIMA.
  UPDATE role_assignments SET revoked_at = now() WHERE id = '01900000-0000-7000-8000-000000000201';
  INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
    VALUES ('01900000-0000-7000-8000-000000000203','01900000-0000-7000-8000-0000000000a1',NULL,'01900000-0000-7000-8000-0000000000c1','01900000-0000-7000-8000-0000000000d1','TENANT', '01900000-0000-7000-8000-0000000000c1');
  RAISE NOTICE 'OK  S-02 setelah dicabut, assignment baru diterima';

  -- S-03: permission platform-only ke role tenant harus DITOLAK (trigger M2).
  BEGIN
    INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
      VALUES ('01900000-0000-7000-8000-000000000301','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000d1','platform.tenant.provision','TENANT', '01900000-0000-7000-8000-0000000000c1');
    RAISE EXCEPTION 'S-03 GAGAL: permission platform-only DITERIMA ke role tenant (trigger M2 tidak bekerja)';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'OK  S-03 permission platform-only ke role tenant ditolak';
  END;

  -- S-04: permission_key tak terdaftar harus DITOLAK (FK).
  BEGIN
    INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
      VALUES ('01900000-0000-7000-8000-000000000302','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000d1','ghost.permission','TENANT', '01900000-0000-7000-8000-0000000000c1');
    RAISE EXCEPTION 'S-04 GAGAL: permission_key tak terdaftar DITERIMA (FK tidak bekerja)';
  EXCEPTION WHEN foreign_key_violation THEN
    RAISE NOTICE 'OK  S-04 permission_key tak terdaftar ditolak';
  END;

  -- S-04b: permission sah harus DITERIMA.
  INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
    VALUES ('01900000-0000-7000-8000-000000000303','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000d1','tenant.company.read','TENANT', '01900000-0000-7000-8000-0000000000c1');
  RAISE NOTICE 'OK  S-04b permission sah diterima';

  -- S-05: scope BRANCH menunjuk cabang company lain harus DITOLAK (FK komposit M3).
  BEGIN
    INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, branch_id, created_by)
      VALUES ('01900000-0000-7000-8000-000000000304','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','01900000-0000-7000-8000-0000000000c1','01900000-0000-7000-8000-0000000000d1','BRANCH','01900000-0000-7000-8000-0000000000b5', '01900000-0000-7000-8000-0000000000c1');
    RAISE EXCEPTION 'S-05 GAGAL: scope BRANCH ke cabang company lain DITERIMA (FK komposit M3 tidak bekerja)';
  EXCEPTION WHEN foreign_key_violation THEN
    RAISE NOTICE 'OK  S-05 scope BRANCH ke cabang company lain ditolak';
  END;

  -- S-05b: scope BRANCH cabang sendiri harus DITERIMA.
  INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, branch_id, created_by)
    VALUES ('01900000-0000-7000-8000-000000000305','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','01900000-0000-7000-8000-0000000000c1','01900000-0000-7000-8000-0000000000d1','BRANCH','01900000-0000-7000-8000-0000000000a5', '01900000-0000-7000-8000-0000000000c1');
  RAISE NOTICE 'OK  S-05b scope BRANCH cabang sendiri diterima';

  -- S-08: UPDATE audit_logs harus DITOLAK (trigger append-only).
  INSERT INTO audit_logs (id, tenant_id, company_id, actor_type, action, resource_type, correlation_id)
    VALUES ('01900000-0000-7000-8000-000000000401','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','USER','company.create','company','01900000-0000-7000-8000-000000000402');
  BEGIN
    UPDATE audit_logs SET action = 'tampered' WHERE id = '01900000-0000-7000-8000-000000000401';
    RAISE EXCEPTION 'S-08 GAGAL: UPDATE audit_logs DITERIMA (trigger append-only tidak bekerja)';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'OK  S-08 UPDATE audit_logs ditolak';
  END;

  -- S-09: UPDATE fiscal_year_start_month setelah dikunci harus DITOLAK.
  UPDATE companies SET fiscal_year_locked_at = now() WHERE id = '01900000-0000-7000-8000-0000000000a2';
  BEGIN
    UPDATE companies SET fiscal_year_start_month = 7 WHERE id = '01900000-0000-7000-8000-0000000000a2';
    RAISE EXCEPTION 'S-09 GAGAL: fiscal_year_start_month berubah setelah dikunci (trigger lock tidak bekerja)';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'OK  S-09 perubahan fiscal year setelah dikunci ditolak';
  END;

  -- S-10: module_settings company_id NULL untuk modul COMPANY harus DITOLAK.
  BEGIN
    INSERT INTO module_settings (id, tenant_id, company_id, module_key, state, created_by)
      VALUES ('01900000-0000-7000-8000-000000000501','01900000-0000-7000-8000-0000000000a1',NULL,'catalog','ACTIVE', '01900000-0000-7000-8000-0000000000c1');
    RAISE EXCEPTION 'S-10 GAGAL: modul COMPANY dengan company_id NULL DITERIMA (scope guard tidak bekerja)';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'OK  S-10 modul COMPANY dengan company_id NULL ditolak';
  END;

  -- S-10b: module_settings company_id NULL untuk modul TENANT harus DITERIMA.
  INSERT INTO module_settings (id, tenant_id, company_id, module_key, state, created_by)
    VALUES ('01900000-0000-7000-8000-000000000502','01900000-0000-7000-8000-0000000000a1',NULL,'analytics','ACTIVE', '01900000-0000-7000-8000-0000000000c1');
  RAISE NOTICE 'OK  S-10b modul TENANT dengan company_id NULL diterima';

  -- S-11: domain unik global — tenant B mengklaim host tenant A harus DITOLAK.
  BEGIN
    INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain, domain_type, status, is_primary, activated_at, created_by)
      VALUES ('01900000-0000-7000-8000-000000000601','01900000-0000-7000-8000-0000000000b1','01900000-0000-7000-8000-0000000000b2','01900000-0000-7000-8000-0000000000b4','a.example.test','CUSTOM','ACTIVE',true, now(), '01900000-0000-7000-8000-0000000000c1');
    RAISE EXCEPTION 'S-11 GAGAL: domain sama di tenant lain DITERIMA (unik global tidak bekerja)';
  EXCEPTION WHEN unique_violation THEN
    RAISE NOTICE 'OK  S-11 domain sama di tenant lain ditolak';
  END;

  -- S-12: domain menunjuk storefront company lain harus DITOLAK (FK komposit).
  BEGIN
    INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain, domain_type, status, is_primary, activated_at, created_by)
      VALUES ('01900000-0000-7000-8000-000000000602','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','01900000-0000-7000-8000-0000000000b4','x.example.test','CUSTOM','ACTIVE',true, now(), '01900000-0000-7000-8000-0000000000c1');
    RAISE EXCEPTION 'S-12 GAGAL: domain ke storefront company lain DITERIMA (FK komposit tidak bekerja)';
  EXCEPTION WHEN foreign_key_violation THEN
    RAISE NOTICE 'OK  S-12 domain ke storefront company lain ditolak';
  END;

  -- S-13: session PLATFORM dengan tenant_id harus DITOLAK (CHECK).
  BEGIN
    INSERT INTO sessions (id, user_id, audience, tenant_id, token_hash, csrf_secret_hash, expires_at)
      VALUES ('01900000-0000-7000-8000-000000000701','01900000-0000-7000-8000-0000000000c1','PLATFORM','01900000-0000-7000-8000-0000000000a1','t1','c1', now() + interval '1 day');
    RAISE EXCEPTION 'S-13 GAGAL: session PLATFORM dengan tenant_id DITERIMA (CHECK tidak bekerja)';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'OK  S-13 session PLATFORM dengan tenant_id ditolak';
  END;

  -- S-14: idempotency unik per (tenant, operation, key) harus DITOLAK.
  INSERT INTO idempotency_records (id, tenant_id, company_id, operation, idempotency_key, request_hash, expires_at)
    VALUES ('01900000-0000-7000-8000-000000000801','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','payment.recordReceipt','01900000-0000-7000-8000-000000000802','h1', now() + interval '1 day');
  BEGIN
    INSERT INTO idempotency_records (id, tenant_id, company_id, operation, idempotency_key, request_hash, expires_at)
      VALUES ('01900000-0000-7000-8000-000000000803','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','payment.recordReceipt','01900000-0000-7000-8000-000000000802','h2', now() + interval '1 day');
    RAISE EXCEPTION 'S-14 GAGAL: idempotency key duplikat DITERIMA (unik per tenant/operation/key tidak bekerja)';
  EXCEPTION WHEN unique_violation THEN
    RAISE NOTICE 'OK  S-14 idempotency key duplikat ditolak';
  END;

  -- S-15: outbox_events — ubah payload harus DITOLAK, ubah status harus DITERIMA.
  INSERT INTO outbox_events (id, tenant_id, company_id, event_type, aggregate_type, aggregate_id, payload, occurred_at)
    VALUES ('01900000-0000-7000-8000-000000000901','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','company.created','company','01900000-0000-7000-8000-0000000000a2','{"a":1}'::jsonb, now());
  BEGIN
    UPDATE outbox_events SET payload = '{"a":2}'::jsonb WHERE id = '01900000-0000-7000-8000-000000000901';
    RAISE EXCEPTION 'S-15 GAGAL: payload outbox_events berubah (trigger append-only tidak bekerja)';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'OK  S-15 perubahan payload outbox_events ditolak';
  END;
  UPDATE outbox_events SET status = 'PUBLISHED', published_at = now() WHERE id = '01900000-0000-7000-8000-000000000901';
  RAISE NOTICE 'OK  S-15b perubahan status outbox_events diterima';

  -- S-16: resolver host ACTIVE harus 1 baris, host tak dikenal 0 baris.
  SELECT count(*) INTO n FROM resolve_storefront_by_host('a.example.test');
  IF n <> 1 THEN
    RAISE EXCEPTION 'S-16 GAGAL: resolver host ACTIVE mengembalikan % baris (harus 1)', n;
  END IF;
  SELECT count(*) INTO n FROM resolve_storefront_by_host('nope.example.test');
  IF n <> 0 THEN
    RAISE EXCEPTION 'S-16 GAGAL: resolver host tak dikenal mengembalikan % baris (harus 0)', n;
  END IF;
  RAISE NOTICE 'OK  S-16 resolver host ACTIVE=1 baris, tak dikenal=0 baris';
END;
$$;

\echo '=== GATE LULUS: semua uji negatif berperilaku benar ==='
