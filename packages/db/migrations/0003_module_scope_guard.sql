-- 0003_module_scope_guard.sql — DEF-04 (ADR-0042) penegakan scope modul
--
-- Kenapa file baru, bukan mengubah 0001:
--   Migration bersifat forward-only (agents/backend.md, data-model.md §9.8).
--   Memperbaiki 0001 di tempat berarti database yang sudah menjalankannya tidak
--   pernah menerima perbaikan. Semua perubahan di sini bersifat ADDITIVE
--   (expand): tidak ada DROP TABLE / DROP COLUMN / DROP CONSTRAINT.
--
-- Keputusan yang diimplementasikan (ADR-0042 §2, status Diterima 2026-12-15):
--   `module_settings.company_id IS NULL` HANYA sah untuk modul ber-scope
--   PLATFORM atau TENANT. Modul ber-scope COMPANY wajib punya company_id terisi.
--
-- Keadaan awal yang ditemukan (diverifikasi langsung ke PostgreSQL 15, bukan
-- dibaca dari dokumen):
--   * `module_definitions.scope` SUDAH ada di 0001 (baris 199) beserta
--     `module_definitions_scope_ck` (baris 206). Jadi tidak ada kolom baru yang
--     perlu ditambahkan — pernyataan ADD COLUMN di bawah hanya jaring pengaman
--     idempoten untuk database yang 0001-nya berasal dari revisi lebih lama.
--   * Trigger `module_settings_scope_guard` SUDAH ada di 0001 (baris 654-680)
--     dan SUDAH menegakkan aturan ADR-0042 untuk INSERT/UPDATE module_settings.
--     Fungsi itu di-assert ulang di sini (CREATE OR REPLACE, teks setara) supaya
--     0003 dapat berdiri sendiri.
--   * CELAH NYATA yang ditutup 0003: trigger 0001 hanya menjaga sisi
--     `module_settings`. Mengubah `module_definitions.scope` dari TENANT/PLATFORM
--     menjadi COMPANY saat sudah ada baris `module_settings` ber-company_id NULL
--     DITERIMA (dibuktikan: `UPDATE 1`), dan meninggalkan tepat keadaan yang
--     dilarang ADR-0042. Trigger `module_definitions_scope_guard` menutupnya.
--
-- Idempotent: setiap pernyataan dijaga IF NOT EXISTS / DROP ... IF EXISTS,
-- sehingga aman dijalankan ulang pada database bersih maupun yang sudah 0001+0002.
--
-- Apply: psql -v ON_ERROR_STOP=1 -f 0003_module_scope_guard.sql

\set ON_ERROR_STOP on

-- ============================================================================
-- 1. Kolom `module_definitions.scope` + constraint nilai sah
-- ============================================================================
-- Jaring pengaman idempoten. Pada database yang menjalankan 0001 revisi ini,
-- kedua pernyataan di bawah adalah no-op (kolom & constraint sudah ada).
ALTER TABLE "module_definitions"
  ADD COLUMN IF NOT EXISTS "scope" text;

DO $$
BEGIN
  -- Nilai sah mengikuti kontrak 01-erd-fisik-r0.md §4.1:
  --   scope text NOT NULL CK (scope IN ('PLATFORM','TENANT','COMPANY'))
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE con.contype = 'c'
       AND n.nspname = 'public'
       AND c.relname = 'module_definitions'
       AND con.conname = 'module_definitions_scope_ck'
  ) THEN
    ALTER TABLE "module_definitions"
      ADD CONSTRAINT "module_definitions_scope_ck"
      CHECK ("scope" IN ('PLATFORM','TENANT','COMPANY'));
  END IF;
END;
$$;

-- ============================================================================
-- 2. `module_settings_scope_guard` — sisi module_settings (ADR-0042 §2)
-- ============================================================================
-- Teks setara dengan 0001 §4. Di-assert ulang agar 0003 tidak bergantung pada
-- revisi 0001 tertentu. Aturan:
--   * module_key wajib terdaftar (FR-006 ditegakkan DB, bukan konvensi).
--   * scope COMPANY  → company_id WAJIB terisi.
--   * scope PLATFORM/TENANT → company_id WAJIB NULL.
CREATE OR REPLACE FUNCTION module_settings_scope_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_scope text;
BEGIN
  SELECT scope INTO v_scope FROM module_definitions WHERE module_key = NEW.module_key;
  IF v_scope IS NULL THEN
    RAISE EXCEPTION 'module_key % tidak terdaftar di module_definitions', NEW.module_key
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.company_id IS NULL AND v_scope = 'COMPANY' THEN
    RAISE EXCEPTION 'module % berscope COMPANY: company_id wajib diisi', NEW.module_key
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.company_id IS NOT NULL AND v_scope IN ('PLATFORM','TENANT') THEN
    RAISE EXCEPTION 'module % berscope %: company_id harus NULL', NEW.module_key, v_scope
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS module_settings_scope_guard ON "module_settings";
CREATE TRIGGER module_settings_scope_guard
  BEFORE INSERT OR UPDATE ON "module_settings"
  FOR EACH ROW EXECUTE FUNCTION module_settings_scope_guard();

-- ============================================================================
-- 3. `module_definitions_scope_guard` — sisi module_definitions (celah DEF-04)
-- ============================================================================
-- Tanpa trigger ini, aturan ADR-0042 bisa dilanggar dari arah sebaliknya:
-- mengubah scope definisi membuat baris module_settings yang sudah ada menjadi
-- tidak sah, dan tidak ada yang memeriksanya ulang. Trigger menolak perubahan
-- scope yang menghasilkan keadaan terlarang, bukan memberi peringatan.
--
-- Yang diperiksa hanya saat `scope` benar-benar berubah (IS DISTINCT FROM),
-- sehingga UPDATE pada kolom lain tidak menambah biaya.
CREATE OR REPLACE FUNCTION module_definitions_scope_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_orphan_null   bigint;
  v_orphan_filled bigint;
BEGIN
  IF NEW.scope IS NOT DISTINCT FROM OLD.scope THEN
    RETURN NEW;
  END IF;

  IF NEW.scope = 'COMPANY' THEN
    -- Setelah perubahan, baris company_id NULL menjadi tidak sah.
    SELECT count(*) INTO v_orphan_null
      FROM module_settings ms
     WHERE ms.module_key = NEW.module_key
       AND ms.company_id IS NULL;
    IF v_orphan_null > 0 THEN
      RAISE EXCEPTION
        'module % tidak bisa diubah ke scope COMPANY: % baris module_settings ber-company_id NULL akan menjadi tidak sah (ADR-0042)',
        NEW.module_key, v_orphan_null
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    -- Setelah perubahan ke PLATFORM/TENANT, baris company_id terisi menjadi tidak sah.
    SELECT count(*) INTO v_orphan_filled
      FROM module_settings ms
     WHERE ms.module_key = NEW.module_key
       AND ms.company_id IS NOT NULL;
    IF v_orphan_filled > 0 THEN
      RAISE EXCEPTION
        'module % tidak bisa diubah ke scope %: % baris module_settings ber-company_id terisi akan menjadi tidak sah (ADR-0042)',
        NEW.module_key, NEW.scope, v_orphan_filled
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS module_definitions_scope_guard ON "module_definitions";
CREATE TRIGGER module_definitions_scope_guard
  BEFORE UPDATE OF scope ON "module_definitions"
  FOR EACH ROW EXECUTE FUNCTION module_definitions_scope_guard();

-- ============================================================================
-- 4. Verifikasi bentuk akhir (gagal-tertutup bila trigger tidak terpasang)
-- ============================================================================
DO $$
DECLARE
  n_settings   int;
  n_definitions int;
BEGIN
  SELECT count(*) INTO n_settings
    FROM pg_trigger tg
    JOIN pg_class c ON c.oid = tg.tgrelid
    JOIN pg_namespace ns ON ns.oid = c.relnamespace
   WHERE NOT tg.tgisinternal
     AND ns.nspname = 'public'
     AND c.relname = 'module_settings'
     AND tg.tgname = 'module_settings_scope_guard';

  SELECT count(*) INTO n_definitions
    FROM pg_trigger tg
    JOIN pg_class c ON c.oid = tg.tgrelid
    JOIN pg_namespace ns ON ns.oid = c.relnamespace
   WHERE NOT tg.tgisinternal
     AND ns.nspname = 'public'
     AND c.relname = 'module_definitions'
     AND tg.tgname = 'module_definitions_scope_guard';

  IF n_settings <> 1 OR n_definitions <> 1 THEN
    RAISE EXCEPTION
      'DEF-04 tidak terpasang: module_settings_scope_guard=% module_definitions_scope_guard=% (masing-masing harus 1)',
      n_settings, n_definitions;
  END IF;
END;
$$;
