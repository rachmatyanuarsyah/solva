-- bootstrap-roles.sql — role database Solva (B2b)
--
-- Dijalankan SEKALI per cluster/database, oleh role superuser atau role dengan
-- CREATEROLE, SEBELUM migration 0001. Migration 0001 hanya MERUJUK role-role ini
-- (GRANT ... TO app_rw); ia tidak pernah membuatnya. Tanpa file ini, database
-- bersih tidak punya `app_rw` dan seluruh blok grant di migration akan dilewati
-- guard `IF EXISTS (SELECT 1 FROM pg_roles ...)`.
--
-- Idempotent: aman dijalankan berulang.
--
--   psql -v ON_ERROR_STOP=1 -f scripts/bootstrap-roles.sql
--
-- Password TIDAK ditulis di sini. Setelah role dibuat, set password lewat
-- secret manager / CI, bukan lewat file yang masuk repo:
--
--   ALTER ROLE app_rw WITH PASSWORD :'app_rw_password';
--
-- Role yang dibuat:
--
--   app_rw          LOGIN, NOSUPERUSER, NOBYPASSRLS, NOCREATEDB, NOCREATEROLE
--                   Role koneksi aplikasi. Tidak memiliki tabel, tidak memiliki
--                   BYPASSRLS, jadi RLS berlaku penuh. Hak aksesnya diberikan
--                   oleh migration 0001 §9 (SELECT semua tabel; tulis hanya pada
--                   tabel non-platform dan non-sensitif).
--
--   solva_resolver  NOLOGIN, BYPASSRLS
--                   Hanya pemilik fungsi `resolve_storefront_by_host`. Tidak ada
--                   yang bisa login sebagai role ini, jadi ia bukan jalur koneksi
--                   yang bisa lupa diaudit — ia properti owner fungsi.
--                   (Migration 0001 juga membuat role ini bila belum ada, karena
--                   ia dibutuhkan untuk ALTER FUNCTION ... OWNER TO.)
--
--   app_auth        LOGIN, NOSUPERUSER, NOBYPASSRLS
--                   Opsional. Jalur verifikasi kredensial: satu-satunya role
--                   aplikasi yang boleh membaca `user_credentials.password_hash`
--                   dan `mfa_recovery_codes.code_hash`. Dibuat di sini tetapi
--                   grant-nya sengaja TIDAK diberikan oleh migration 0001 —
--                   berikan pada migration R1 saat alur login dipindahkan.
--                   Bila belum dipakai, blok di bawah bisa dikomentari.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
    CREATE ROLE app_rw LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  ELSE
    ALTER ROLE app_rw LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'solva_resolver') THEN
    CREATE ROLE solva_resolver NOLOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE;
  ELSE
    ALTER ROLE solva_resolver NOLOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;

  -- 0017 (DEC-R1A-29): pemilik scheduled_job_companies(); tanpa login dan tanpa BYPASSRLS.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'solva_scheduler') THEN
    CREATE ROLE solva_scheduler NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  ELSE
    ALTER ROLE solva_scheduler NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_auth') THEN
    CREATE ROLE app_auth LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  ELSE
    ALTER ROLE app_auth LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END;
$$;

-- Role aplikasi tidak boleh membuat objek di schema public; hanya role migrasi
-- yang memiliki tabel. Ini menutup jalur "app_rw membuat tabel sendiri lalu
-- memberinya grant".
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO app_rw;
GRANT USAGE ON SCHEMA public TO app_auth;
GRANT USAGE ON SCHEMA public TO solva_resolver;
