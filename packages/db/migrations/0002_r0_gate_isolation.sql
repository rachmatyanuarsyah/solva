-- 0002_r0_gate_isolation.sql — R0-06/R0-07/R0-08 gate isolasi
--
-- Kenapa file baru, bukan mengubah 0001:
--   0001 sudah diterapkan (exit 0, 30 tabel) dan menjadi bukti yang dirujuk
--   08-verifikasi.md. Migration bersifat forward-only (agents/backend.md,
--   data-model.md §9.8): memperbaiki 0001 di tempat berarti database yang sudah
--   menjalankannya tidak pernah menerima perbaikan. Karena itu semua perubahan
--   di sini bersifat ADDITIVE (expand), tidak ada DROP TABLE / DROP COLUMN.
--
-- Yang ditutup (temuan N15 API Tester + N17 Code Reviewer, main ce233ca5):
--   L-4  — 7 tabel company_id-nullable tanpa FK terpisah tenant_id → tenants(id).
--          Tanpa FK ini, MATCH SIMPLE membuat baris dengan tenant_id palsu dan
--          company_id NULL lolos tanpa validasi apa pun (INV-15).
--   L-7  — 11 dari 14 tabel company-scoped tanpa UNIQUE (tenant_id, company_id, id).
--          Tanpa unique ini FK komposit ke tabel tersebut tidak mungkin dibentuk.
--   E-07 — outbox_events tanpa CHECK recorded_at >= occurred_at.
--   08-verifikasi.md §3 — nama constraint config_parameters dipotong PostgreSQL
--          menjadi 63 karakter; diganti nama eksplisit.
--
-- Idempotent: setiap pernyataan dijaga IF NOT EXISTS / pemeriksaan katalog,
-- sehingga aman dijalankan ulang pada database bersih maupun yang sudah 0001.
--
-- Apply: psql -v ON_ERROR_STOP=1 -f 0002_r0_gate_isolation.sql

\set ON_ERROR_STOP on

-- ============================================================================
-- 1. L-4 — FK terpisah tenant_id → tenants(id) pada tabel company_id-nullable
-- ============================================================================
-- Alasan: FK komposit (tenant_id, company_id) memakai semantik MATCH SIMPLE.
-- Bila company_id IS NULL, PostgreSQL TIDAK memeriksa FK sama sekali — termasuk
-- tidak memeriksa tenant_id. Baris dengan tenant_id yang tidak ada di `tenants`
-- karenanya diterima (INV-15). FK satu kolom tenant_id → tenants(id) menutupnya:
-- tenant_id selalu NOT NULL di ketujuh tabel ini, jadi FK selalu diperiksa.
DO $$
DECLARE
  t text;
  -- Tujuh tabel dengan company_id nullable yang belum punya FK tenant_id.
  targets text[] := ARRAY[
    'audit_logs',
    'config_parameters',
    'idempotency_records',
    'module_settings',
    'outbox_events',
    'role_assignments',
    'sessions'
  ];
  cname text;
BEGIN
  FOREACH t IN ARRAY targets LOOP
    cname := t || '_tenant_id_tenants_id_fk';
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE con.contype = 'f'
         AND n.nspname = 'public'
         AND c.relname = t
         AND con.conname = cname
    ) THEN
      EXECUTE format(
        'ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE restrict ON UPDATE no action',
        t, cname
      );
    END IF;
  END LOOP;
END;
$$;

-- ============================================================================
-- 2. L-7 — UNIQUE (tenant_id, company_id, id) pada setiap tabel company-scoped
-- ============================================================================
-- ERD §2.7: unique ini yang membuat FK komposit mungkin. Tanpa ia, tabel anak
-- tidak bisa membentuk FK (tenant_id, company_id, id) ke tabel ini, sehingga
-- isolasi company turun menjadi janji di kode.
--
-- Catatan: `id` sudah PK, jadi unique ini tidak menambah batasan baris baru —
-- nilainya adalah menyediakan target FK komposit yang sah.
DO $$
DECLARE
  t text;
  targets text[] := ARRAY[
    'audit_logs',
    'company_memberships',
    'config_parameters',
    'document_sequences',
    'idempotency_records',
    'job_runs',
    'module_settings',
    'outbox_events',
    'role_assignments',
    'sessions',
    'storefront_domains'
  ];
  cname text;
BEGIN
  FOREACH t IN ARRAY targets LOOP
    cname := t || '_tenant_company_id_uq';
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE con.contype = 'u'
         AND n.nspname = 'public'
         AND c.relname = t
         AND con.conname = cname
    ) THEN
      EXECUTE format(
        'ALTER TABLE public.%I ADD CONSTRAINT %I UNIQUE (tenant_id, company_id, id)',
        t, cname
      );
    END IF;
  END LOOP;
END;
$$;

-- ============================================================================
-- 3. E-07 — outbox_events: recorded_at tidak boleh mendahului occurred_at
-- ============================================================================
-- Tanpa CHECK ini, event bisa tercatat "sebelum" kejadiannya. Relay memakai
-- recorded_at untuk urutan pengiriman; nilai yang lebih awal dari occurred_at
-- membuat urutan event tidak bisa dipercaya.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE con.contype = 'c'
       AND n.nspname = 'public'
       AND c.relname = 'outbox_events'
       AND con.conname = 'outbox_events_recorded_after_occurred_ck'
  ) THEN
    ALTER TABLE public.outbox_events
      ADD CONSTRAINT outbox_events_recorded_after_occurred_ck
      CHECK (recorded_at >= occurred_at);
  END IF;
END;
$$;

-- ============================================================================
-- 4. Nama constraint eksplisit — config_parameters → config_parameter_definitions
-- ============================================================================
-- 08-verifikasi.md §3: nama otomatis
--   config_parameters_parameter_key_config_parameter_definitions_parameter_key_fk
-- dipotong PostgreSQL menjadi 63 karakter. Nama yang dipotong membuat pesan
-- error dan pencarian katalog bergantung pada pemotongan implisit. Diganti nama
-- eksplisit yang pendek dan stabil.
-- Nama asli di katalog SUDAH terpotong 63 karakter, jadi mencocokkan nama
-- panjang penuh akan gagal. Yang dicocokkan adalah prefiksnya, dan RENAME
-- memakai nama aktual dari katalog (bukan literal panjang) supaya tidak
-- memicu NOTICE pemotongan.
DO $$
DECLARE
  old_name text;
BEGIN
  SELECT con.conname INTO old_name
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE con.contype = 'f'
     AND n.nspname = 'public'
     AND c.relname = 'config_parameters'
     AND con.conname LIKE 'config_parameters_parameter_key%'
     AND con.conname <> 'config_parameters_parameter_key_fk'
   LIMIT 1;

  IF old_name IS NOT NULL THEN
    EXECUTE format(
      'ALTER TABLE public.config_parameters RENAME CONSTRAINT %I TO %I',
      old_name, 'config_parameters_parameter_key_fk'
    );
  END IF;
END;
$$;

-- ============================================================================
-- 5. Verifikasi pasca-migrasi (gagal-tertutup)
-- ============================================================================
-- Bila salah satu blok di atas tidak menghasilkan objek yang dijanjikan,
-- migration ini harus GAGAL, bukan diam-diam lolos.
DO $$
DECLARE
  missing text[] := ARRAY[]::text[];
  t text;
  n int;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'audit_logs','config_parameters','idempotency_records','module_settings',
    'outbox_events','role_assignments','sessions'
  ] LOOP
    SELECT count(*) INTO n FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace ns ON ns.oid = c.relnamespace
     WHERE con.contype = 'f' AND ns.nspname = 'public' AND c.relname = t
       AND con.conname = t || '_tenant_id_tenants_id_fk';
    IF n = 0 THEN missing := missing || (t || ':fk_tenant'); END IF;
  END LOOP;

  FOREACH t IN ARRAY ARRAY[
    'audit_logs','company_memberships','config_parameters','document_sequences',
    'idempotency_records','job_runs','module_settings','outbox_events',
    'role_assignments','sessions','storefront_domains'
  ] LOOP
    SELECT count(*) INTO n FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace ns ON ns.oid = c.relnamespace
     WHERE con.contype = 'u' AND ns.nspname = 'public' AND c.relname = t
       AND con.conname = t || '_tenant_company_id_uq';
    IF n = 0 THEN missing := missing || (t || ':uq_tci'); END IF;
  END LOOP;

  IF array_length(missing, 1) IS NOT NULL THEN
    RAISE EXCEPTION '0002 gagal: objek wajib tidak terbentuk: %', array_to_string(missing, ', ');
  END IF;
END;
$$;
