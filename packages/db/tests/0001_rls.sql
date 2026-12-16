-- ============================================================================
-- 0001_rls.sql — GATE isolasi RLS R0-06/R0-08
--
-- Jalankan: psql -v ON_ERROR_STOP=1 -d <db> -f tests/0001_rls.sql
--
-- KONTRAK GATE INI
--   * Dijalankan oleh role privileged (pemilik tabel / superuser) untuk seed,
--     tetapi SETIAP uji dijalankan sebagai `app_rw` (NON-SUPERUSER, FORCE RLS)
--     lewat `SET LOCAL ROLE app_rw` di dalam transaksi. Superuser melewati RLS,
--     jadi menguji sebagai superuser tidak membuktikan apa pun.
--   * `ON_ERROR_STOP on`: assertion yang gagal MENGhentikan skrip dan psql
--     keluar dengan exit code non-nol. Sebelumnya file ini memakai
--     `\set ON_ERROR_STOP off` dan hanya mencetak hasil: setiap pelanggaran
--     tertelan dan psql SELALU keluar 0, sehingga file ini tidak pernah bisa
--     menggagalkan build.
--   * Setiap assertion memakai RAISE EXCEPTION saat harapan tidak terpenuhi.
--
-- Cakupan R1..R10: isolasi tenant, isolasi company, INSERT lintas tenant
-- ditolak, tanpa konteks 0 baris tanpa error (fail-closed), konteks tidak
-- bocor setelah transaksi berakhir, dan resolver tetap bekerja.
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

INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain, domain_type, status, is_primary, activated_at, created_by) VALUES
  ('01900000-0000-7000-8000-0000000000a6','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','01900000-0000-7000-8000-0000000000a4','a.example.test','CUSTOM','ACTIVE',true, now(),'01900000-0000-7000-8000-0000000000c1')
ON CONFLICT (id) DO NOTHING;

INSERT INTO audit_logs (id, tenant_id, company_id, actor_type, action, resource_type, correlation_id) VALUES
  ('01900000-0000-7000-8000-000000000401','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','USER','company.create','company','01900000-0000-7000-8000-000000000402')
ON CONFLICT (id) DO NOTHING;

\echo '=== F0 seed siap (role privileged) ==='

-- ---------------------------------------------------------------------------
-- Assertion — semuanya sebagai app_rw
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  n bigint;
  s text;
BEGIN
  SET LOCAL ROLE app_rw;

  -- R1: tenant A membaca companies -> 1 baris (PT A)
  SET LOCAL app.tenant_id = '01900000-0000-7000-8000-0000000000a1';
  SELECT count(*), string_agg(display_name, ',') INTO n, s FROM companies;
  IF n <> 1 OR s <> 'PT A' THEN
    RAISE EXCEPTION 'R1 GAGAL: tenant A melihat % baris (%) — harus 1 baris (PT A)', n, s;
  END IF;
  RAISE NOTICE 'OK  R1 tenant A membaca companies = 1 baris (PT A)';

  -- R2: tenant B membaca companies -> 1 baris (PT B)
  SET LOCAL app.tenant_id = '01900000-0000-7000-8000-0000000000b1';
  SELECT count(*), string_agg(display_name, ',') INTO n, s FROM companies;
  IF n <> 1 OR s <> 'PT B' THEN
    RAISE EXCEPTION 'R2 GAGAL: tenant B melihat % baris (%) — harus 1 baris (PT B)', n, s;
  END IF;
  RAISE NOTICE 'OK  R2 tenant B membaca companies = 1 baris (PT B)';

  -- R3: tenant A INSERT company milik tenant B -> DITOLAK (RLS WITH CHECK)
  SET LOCAL app.tenant_id = '01900000-0000-7000-8000-0000000000a1';
  BEGIN
    INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
      VALUES ('01900000-0000-7000-8000-0000000000ff','01900000-0000-7000-8000-0000000000b1','PT X','PT X','ACTIVE','01900000-0000-7000-8000-0000000000c1');
    RAISE EXCEPTION 'R3 GAGAL: tenant A bisa INSERT company milik tenant B (RLS WITH CHECK tidak bekerja)';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'OK  R3 INSERT lintas tenant ditolak';
  END;

  -- R4: tenant A + company_id PT B membaca storefronts -> 0 baris
  SET LOCAL app.tenant_id = '01900000-0000-7000-8000-0000000000a1';
  SET LOCAL app.company_id = '01900000-0000-7000-8000-0000000000b2';
  SELECT count(*) INTO n FROM storefronts;
  IF n <> 0 THEN
    RAISE EXCEPTION 'R4 GAGAL: tenant A + company_id PT B melihat % storefront (harus 0)', n;
  END IF;
  RAISE NOTICE 'OK  R4 tenant A + company_id PT B membaca storefronts = 0 baris';

  -- R5: tenant A + company_id PT A membaca storefronts -> 1 baris
  SET LOCAL app.tenant_id = '01900000-0000-7000-8000-0000000000a1';
  SET LOCAL app.company_id = '01900000-0000-7000-8000-0000000000a2';
  SELECT count(*) INTO n FROM storefronts;
  IF n <> 1 THEN
    RAISE EXCEPTION 'R5 GAGAL: tenant A + company_id PT A melihat % storefront (harus 1)', n;
  END IF;
  RAISE NOTICE 'OK  R5 tenant A + company_id PT A membaca storefronts = 1 baris';

  -- R6: tanpa SET LOCAL membaca companies -> 0 baris, TANPA error (nullif)
  RESET app.tenant_id;
  RESET app.company_id;
  SELECT count(*) INTO n FROM companies;
  IF n <> 0 THEN
    RAISE EXCEPTION 'R6 GAGAL: tanpa konteks tenant companies mengembalikan % baris (harus 0, fail-closed)', n;
  END IF;
  RAISE NOTICE 'OK  R6 tanpa konteks tenant companies = 0 baris, tanpa error';

  -- R7: setelah SET LOCAL berakhir (transaksi baru) -> 0 baris, tanpa error
  RESET ROLE;
END;
$$;

-- R7 dijalankan di transaksi terpisah: konteks transaksi sebelumnya tidak boleh bocor.
DO $$
DECLARE n bigint;
BEGIN
  SET LOCAL ROLE app_rw;
  SELECT count(*) INTO n FROM companies;
  IF n <> 0 THEN
    RAISE EXCEPTION 'R7 GAGAL: konteks tenant bocor ke transaksi berikutnya (% baris, harus 0)', n;
  END IF;
  RAISE NOTICE 'OK  R7 konteks tidak bocor setelah transaksi berakhir = 0 baris';
  RESET ROLE;
END;
$$;

DO $$
DECLARE n bigint;
BEGIN
  SET LOCAL ROLE app_rw;

  -- R8: tenant B tidak bisa melihat audit_logs tenant A -> 0 baris
  SET LOCAL app.tenant_id = '01900000-0000-7000-8000-0000000000b1';
  SELECT count(*) INTO n FROM audit_logs;
  IF n <> 0 THEN
    RAISE EXCEPTION 'R8 GAGAL: tenant B melihat % audit_logs tenant A (harus 0)', n;
  END IF;
  RAISE NOTICE 'OK  R8 tenant B tidak melihat audit_logs tenant A = 0 baris';

  -- R9: resolver host ACTIVE -> 1 baris (SECURITY DEFINER, owner BYPASSRLS)
  SELECT count(*) INTO n FROM resolve_storefront_by_host('a.example.test');
  IF n <> 1 THEN
    RAISE EXCEPTION 'R9 GAGAL: resolver host ACTIVE mengembalikan % baris (harus 1)', n;
  END IF;
  RAISE NOTICE 'OK  R9 resolver host ACTIVE = 1 baris';

  -- R10: resolver host tak dikenal -> 0 baris
  SELECT count(*) INTO n FROM resolve_storefront_by_host('nope.example.test');
  IF n <> 0 THEN
    RAISE EXCEPTION 'R10 GAGAL: resolver host tak dikenal mengembalikan % baris (harus 0)', n;
  END IF;
  RAISE NOTICE 'OK  R10 resolver host tak dikenal = 0 baris';

  RESET ROLE;
END;
$$;

\echo '=== GATE LULUS: semua uji RLS berperilaku benar ==='
