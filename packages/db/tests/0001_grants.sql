-- 0001_grants.sql — verifikasi B2/B3/B4 sebagai app_rw (NON-superuser)
-- Jalankan: psql -d <db> -v ON_ERROR_STOP=0 -f tests/0001_grants.sql
-- Setiap uji mencetak HARAPAN vs HASIL. Tidak ada yang boleh "lolos" diam-diam.
\pset pager off
\set ON_ERROR_STOP off

\echo '=== G1 app_rw TIDAK bisa SELECT user_credentials (B4) ==='
SELECT 'G1' AS uji, count(*) AS baris FROM user_credentials;

\echo '=== G2 app_rw TIDAK bisa SELECT mfa_recovery_codes (B4) ==='
SELECT 'G2' AS uji, count(*) AS baris FROM mfa_recovery_codes;

\echo '=== G3 app_rw TIDAK bisa INSERT platform_role_assignments (B3) ==='
INSERT INTO platform_role_assignments (id, user_id, platform_role_id)
VALUES ('01900000-0000-7000-8000-0000000000ff',
        '01900000-0000-7000-8000-0000000000ff',
        '01900000-0000-7000-8000-0000000000ff');

\echo '=== G4 app_rw TIDAK bisa UPDATE platform_roles (B3) ==='
UPDATE platform_roles SET name = 'pwned' WHERE key = 'PLATFORM_SUPER_ADMIN';

\echo '=== G5 app_rw TIDAK bisa DELETE permissions (B3) ==='
DELETE FROM permissions WHERE key = 'nonexistent';

\echo '=== G6 app_rw BISA SELECT platform_roles (B3: baca tetap) ==='
SELECT 'G6' AS uji, count(*) AS baris FROM platform_roles;

\echo '=== G7 app_rw BISA SELECT users (global by design) ==='
SELECT 'G7' AS uji, count(*) AS baris FROM users;

\echo '=== G8 app_rw BISA EXECUTE resolver (B2) ==='
SELECT 'G8' AS uji, count(*) AS baris FROM resolve_storefront_by_host('nope.example.test');

\echo '=== G9 tanpa konteks tenant: companies -> 0 baris, TANPA error ==='
SELECT 'G9' AS uji, count(*) AS baris FROM companies;

\echo '=== G10 app_rw BISA INSERT companies (tabel bisnis tetap writable) ==='
BEGIN;
SET LOCAL app.tenant_id = '01900000-0000-7000-8000-0000000000a1';
INSERT INTO companies (id, tenant_id, legal_name, display_name, status)
VALUES ('01900000-0000-7000-8000-0000000000c1',
        '01900000-0000-7000-8000-0000000000a1',
        'PT Grant Test', 'PT Grant Test', 'ACTIVE');
SELECT 'G10' AS uji, count(*) AS baris FROM companies;
ROLLBACK;
