-- ============================================================================
-- Uji RLS R0-08 — dijalankan sebagai app_rw (NON-SUPERUSER, FORCE RLS).
-- Superuser melewati RLS, jadi uji dengan superuser tidak membuktikan apa pun.
-- ============================================================================
\pset pager off
\set ON_ERROR_STOP off

\echo '=== R1 tenant A membaca companies -> 1 baris (PT A) ==='
BEGIN;
SET LOCAL app.tenant_id = '01900000-0000-7000-8000-0000000000a1';
SELECT 'R1' AS uji, count(*) AS baris, string_agg(display_name, ',') AS isi FROM companies;
COMMIT;

\echo '=== R2 tenant B membaca companies -> 1 baris (PT B) ==='
BEGIN;
SET LOCAL app.tenant_id = '01900000-0000-7000-8000-0000000000b1';
SELECT 'R2' AS uji, count(*) AS baris, string_agg(display_name, ',') AS isi FROM companies;
COMMIT;

\echo '=== R3 tenant A INSERT company milik tenant B -> DITOLAK ==='
BEGIN;
SET LOCAL app.tenant_id = '01900000-0000-7000-8000-0000000000a1';
INSERT INTO companies (id, tenant_id, legal_name, display_name, status)
  VALUES ('01900000-0000-7000-8000-0000000000ff','01900000-0000-7000-8000-0000000000b1','PT X','PT X','ACTIVE');
COMMIT;

\echo '=== R4 tenant A + company_id PT B membaca storefronts -> 0 baris ==='
BEGIN;
SET LOCAL app.tenant_id = '01900000-0000-7000-8000-0000000000a1';
SET LOCAL app.company_id = '01900000-0000-7000-8000-0000000000b2';
SELECT 'R4' AS uji, count(*) AS baris FROM storefronts;
COMMIT;

\echo '=== R5 tenant A + company_id PT A membaca storefronts -> 1 baris ==='
BEGIN;
SET LOCAL app.tenant_id = '01900000-0000-7000-8000-0000000000a1';
SET LOCAL app.company_id = '01900000-0000-7000-8000-0000000000a2';
SELECT 'R5' AS uji, count(*) AS baris FROM storefronts;
COMMIT;

\echo '=== R6 tanpa SET LOCAL membaca companies -> 0 baris, TANPA error (nullif) ==='
SELECT 'R6' AS uji, count(*) AS baris FROM companies;

\echo '=== R7 setelah SET LOCAL berakhir (transaksi baru) -> 0 baris, tanpa error ==='
BEGIN;
SET LOCAL app.tenant_id = '01900000-0000-7000-8000-0000000000a1';
SELECT 'R7a' AS uji, count(*) AS baris FROM companies;
COMMIT;
SELECT 'R7b' AS uji, count(*) AS baris FROM companies;

\echo '=== R8 tenant A tidak bisa melihat audit_logs tenant B ==='
BEGIN;
SET LOCAL app.tenant_id = '01900000-0000-7000-8000-0000000000b1';
SELECT 'R8' AS uji, count(*) AS baris FROM audit_logs;
COMMIT;

\echo '=== R9 resolver host ACTIVE -> 1 baris (SECURITY DEFINER, owner BYPASSRLS) ==='
SELECT 'R9' AS uji, count(*) AS baris FROM resolve_storefront_by_host('a.example.test');

\echo '=== R10 resolver host tak dikenal -> 0 baris ==='
SELECT 'R10' AS uji, count(*) AS baris FROM resolve_storefront_by_host('nope.example.test');
