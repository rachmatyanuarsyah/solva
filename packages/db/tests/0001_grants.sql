-- ============================================================================
-- 0001_grants.sql — GATE hak akses role aplikasi (B2/B3/B4 + N1/N2)
--
-- Jalankan: psql -v ON_ERROR_STOP=1 -d <db> -f tests/0001_grants.sql
--
-- KONTRAK GATE INI
--   * Dijalankan oleh role privileged (pemilik tabel / superuser), karena
--     fixture harus dibuat oleh role yang memang berhak menulis `tenants`.
--     Setiap assertion yang menguji `app_rw` memakai `SET LOCAL ROLE app_rw`
--     di dalam transaksi, jadi yang diuji tetap koneksi aplikasi non-superuser
--     (superuser melewati RLS dan memiliki semua hak — menguji sebagai
--     superuser tidak membuktikan apa pun).
--   * `ON_ERROR_STOP on`: assertion yang gagal MENGhentikan skrip dan psql
--     keluar dengan exit code non-nol. Tidak ada assertion yang boleh "lolos
--     diam-diam" lewat NOTICE/WARNING.
--   * Setiap assertion memakai RAISE EXCEPTION saat harapan tidak terpenuhi.
--
-- Cakupan:
--   G1..G5  app_rw DITOLAK (B3/B4)
--   G6..G9  app_rw DIIZINKAN (baca platform, baca users, resolver, fail-closed)
--   G10     app_rw BISA menulis tabel bisnis (companies) — butuh fixture tenant
--   S3      N1/N2: app_rw TIDAK memegang INSERT/UPDATE/DELETE pada
--           `tenants` dan `users`, tetapi tetap memegang SELECT
-- ============================================================================
\pset pager off
\set ON_ERROR_STOP on

-- ---------------------------------------------------------------------------
-- Fase 0 — FIXTURE (role privileged)
--
-- G10 sebelumnya gagal dengan FK violation karena tenant `…00a1` tidak pernah
-- dibuat: `companies.tenant_id` punya FK ke `tenants.id`, dan fixture hanya
-- meng-INSERT companies. Fixture tenant harus ada lebih dulu, dan karena
-- `tenants` sekarang baca-saja untuk app_rw (N1/N2), fixture ini WAJIB dibuat
-- oleh role privileged — bukan oleh app_rw.
-- ---------------------------------------------------------------------------
INSERT INTO plans (id, code, name)
VALUES ('01900000-0000-7000-8000-000000000001', 'STARTER', 'Starter')
ON CONFLICT (id) DO NOTHING;

INSERT INTO tenants (id, slug, name, plan_id, status)
VALUES ('01900000-0000-7000-8000-0000000000a1', 'grant-test', 'Grant Test Tenant',
        '01900000-0000-7000-8000-000000000001', 'ACTIVE')
ON CONFLICT (id) DO NOTHING;

\echo '=== F0 fixture tenant …00a1 siap (dibuat role privileged) ==='

-- ---------------------------------------------------------------------------
-- Assertion hak akses katalog (tidak perlu berpindah role)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  priv text;
BEGIN
  -- S3 / N1/N2: app_rw TIDAK boleh memegang hak tulis pada tenants & users.
  FOREACH t IN ARRAY ARRAY['tenants', 'users'] LOOP
    FOREACH priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE'] LOOP
      IF has_table_privilege('app_rw', format('public.%I', t), priv) THEN
        RAISE EXCEPTION 'S3 GAGAL: app_rw masih memegang % pada % (N1/N2: harus dicabut)', priv, t;
      END IF;
    END LOOP;
    -- SELECT harus TETAP ada: resolver & join identitas membutuhkannya.
    IF NOT has_table_privilege('app_rw', format('public.%I', t), 'SELECT') THEN
      RAISE EXCEPTION 'S3 GAGAL: app_rw kehilangan SELECT pada % (dibutuhkan resolver/join identitas)', t;
    END IF;
  END LOOP;

  -- B4: app_rw tidak boleh punya akses apa pun ke hash kredensial.
  FOREACH t IN ARRAY ARRAY['user_credentials', 'mfa_recovery_codes'] LOOP
    IF has_table_privilege('app_rw', format('public.%I', t), 'SELECT')
       OR has_table_privilege('app_rw', format('public.%I', t), 'INSERT')
       OR has_table_privilege('app_rw', format('public.%I', t), 'UPDATE')
       OR has_table_privilege('app_rw', format('public.%I', t), 'DELETE') THEN
      RAISE EXCEPTION 'B4 GAGAL: app_rw masih punya akses ke %', t;
    END IF;
  END LOOP;

  -- B3: tabel platform hanya SELECT.
  FOREACH t IN ARRAY ARRAY['platform_roles', 'platform_role_assignments', 'permissions', 'plans'] LOOP
    IF has_table_privilege('app_rw', format('public.%I', t), 'INSERT')
       OR has_table_privilege('app_rw', format('public.%I', t), 'UPDATE')
       OR has_table_privilege('app_rw', format('public.%I', t), 'DELETE') THEN
      RAISE EXCEPTION 'B3 GAGAL: app_rw masih memegang hak tulis pada tabel platform %', t;
    END IF;
  END LOOP;

  -- Tabel bisnis tetap writable (kalau ini gagal, gate terlalu ketat).
  IF NOT has_table_privilege('app_rw', 'public.companies', 'INSERT') THEN
    RAISE EXCEPTION 'G10 GAGAL: app_rw kehilangan INSERT pada companies (tabel bisnis harus tetap writable)';
  END IF;

  RAISE NOTICE 'OK  S3/B3/B4 — hak katalog sesuai keputusan N1/N2';
END;
$$;

-- ---------------------------------------------------------------------------
-- Assertion perilaku sebagai app_rw
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  n bigint;
BEGIN
  SET LOCAL ROLE app_rw;

  -- G1: app_rw TIDAK bisa SELECT user_credentials (B4)
  BEGIN
    PERFORM count(*) FROM user_credentials;
    RAISE EXCEPTION 'G1 GAGAL: app_rw bisa SELECT user_credentials';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK  G1 app_rw ditolak SELECT user_credentials';
  END;

  -- G2: app_rw TIDAK bisa SELECT mfa_recovery_codes (B4)
  BEGIN
    PERFORM count(*) FROM mfa_recovery_codes;
    RAISE EXCEPTION 'G2 GAGAL: app_rw bisa SELECT mfa_recovery_codes';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK  G2 app_rw ditolak SELECT mfa_recovery_codes';
  END;

  -- G3: app_rw TIDAK bisa INSERT platform_role_assignments (B3)
  BEGIN
    INSERT INTO platform_role_assignments (id, user_id, platform_role_id)
    VALUES ('01900000-0000-7000-8000-0000000000ff',
            '01900000-0000-7000-8000-0000000000ff',
            '01900000-0000-7000-8000-0000000000ff');
    RAISE EXCEPTION 'G3 GAGAL: app_rw bisa INSERT platform_role_assignments';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK  G3 app_rw ditolak INSERT platform_role_assignments';
  END;

  -- G4: app_rw TIDAK bisa UPDATE platform_roles (B3)
  BEGIN
    UPDATE platform_roles SET name = 'pwned' WHERE key = 'PLATFORM_SUPER_ADMIN';
    RAISE EXCEPTION 'G4 GAGAL: app_rw bisa UPDATE platform_roles';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK  G4 app_rw ditolak UPDATE platform_roles';
  END;

  -- G5: app_rw TIDAK bisa DELETE permissions (B3)
  BEGIN
    DELETE FROM permissions WHERE key = 'nonexistent';
    RAISE EXCEPTION 'G5 GAGAL: app_rw bisa DELETE permissions';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK  G5 app_rw ditolak DELETE permissions';
  END;

  -- N1/N2 perilaku: app_rw TIDAK bisa INSERT/UPDATE/DELETE tenants & users.
  BEGIN
    INSERT INTO tenants (id, slug, name, plan_id, status)
    VALUES ('01900000-0000-7000-8000-0000000000a9', 'pwned-tenant', 'Pwned',
            '01900000-0000-7000-8000-000000000001', 'ACTIVE');
    RAISE EXCEPTION 'N1 GAGAL: app_rw bisa INSERT tenants';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK  N1 app_rw ditolak INSERT tenants';
  END;

  BEGIN
    UPDATE tenants SET name = 'pwned' WHERE id = '01900000-0000-7000-8000-0000000000a1';
    RAISE EXCEPTION 'N1 GAGAL: app_rw bisa UPDATE tenants';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK  N1 app_rw ditolak UPDATE tenants';
  END;

  BEGIN
    DELETE FROM tenants WHERE id = '01900000-0000-7000-8000-0000000000a1';
    RAISE EXCEPTION 'N1 GAGAL: app_rw bisa DELETE tenants';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK  N1 app_rw ditolak DELETE tenants';
  END;

  BEGIN
    INSERT INTO users (id, email_normalized, display_name, status)
    VALUES ('01900000-0000-7000-8000-0000000000c9', 'pwned@example.test', 'Pwned', 'ACTIVE');
    RAISE EXCEPTION 'N2 GAGAL: app_rw bisa INSERT users';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK  N2 app_rw ditolak INSERT users';
  END;

  BEGIN
    UPDATE users SET display_name = 'pwned' WHERE id = '01900000-0000-7000-8000-0000000000c1';
    RAISE EXCEPTION 'N2 GAGAL: app_rw bisa UPDATE users';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK  N2 app_rw ditolak UPDATE users';
  END;

  BEGIN
    DELETE FROM users WHERE id = '01900000-0000-7000-8000-0000000000c1';
    RAISE EXCEPTION 'N2 GAGAL: app_rw bisa DELETE users';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK  N2 app_rw ditolak DELETE users';
  END;

  -- G6: app_rw BISA SELECT platform_roles (baca tetap)
  SELECT count(*) INTO n FROM platform_roles;
  RAISE NOTICE 'OK  G6 app_rw bisa SELECT platform_roles (% baris)', n;

  -- G7: app_rw BISA SELECT users (global by design, baca tetap)
  SELECT count(*) INTO n FROM users;
  RAISE NOTICE 'OK  G7 app_rw bisa SELECT users (% baris)', n;

  -- G8: app_rw BISA EXECUTE resolver (B2)
  SELECT count(*) INTO n FROM resolve_storefront_by_host('nope.example.test');
  RAISE NOTICE 'OK  G8 app_rw bisa EXECUTE resolver (% baris)', n;

  -- G9: tanpa konteks tenant -> companies 0 baris, TANPA error
  SELECT count(*) INTO n FROM companies;
  IF n <> 0 THEN
    RAISE EXCEPTION 'G9 GAGAL: tanpa konteks tenant companies mengembalikan % baris (harus 0)', n;
  END IF;
  RAISE NOTICE 'OK  G9 tanpa konteks tenant companies = 0 baris, tanpa error';

  RESET ROLE;
END;
$$;

-- ---------------------------------------------------------------------------
-- G10 — app_rw BISA INSERT companies (tabel bisnis tetap writable)
-- Fixture tenant …00a1 sudah dibuat di Fase 0, jadi FK terpenuhi.
-- ---------------------------------------------------------------------------
BEGIN;
SET LOCAL ROLE app_rw;
SET LOCAL app.tenant_id = '01900000-0000-7000-8000-0000000000a1';
INSERT INTO companies (id, tenant_id, legal_name, display_name, status)
VALUES ('01900000-0000-7000-8000-0000000000c1',
        '01900000-0000-7000-8000-0000000000a1',
        'PT Grant Test', 'PT Grant Test', 'ACTIVE');
DO $$
DECLARE n bigint;
BEGIN
  -- Hitung baris yang BARU SAJA di-INSERT, bukan total tabel: gate harus tetap
  -- benar pada database yang sudah berisi data (mis. setelah seed).
  SELECT count(*) INTO n FROM companies
   WHERE id = '01900000-0000-7000-8000-0000000000c1';
  IF n <> 1 THEN
    RAISE EXCEPTION 'G10 GAGAL: baris companies yang di-INSERT tidak terlihat (% baris, harus 1)', n;
  END IF;
  RAISE NOTICE 'OK  G10 app_rw bisa INSERT companies dan melihat barisnya';
END;
$$;
ROLLBACK;

\echo '=== GATE LULUS: semua assertion hak akses terpenuhi ==='
