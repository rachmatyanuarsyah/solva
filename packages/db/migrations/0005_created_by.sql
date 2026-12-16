-- 0005_created_by.sql — L-10 `created_by` (12-amandemen-pasca-n15.md A-1)
--
-- Kontrak A-1 menetapkan daftar TERTUTUP 13 tabel yang wajib
-- `created_by uuid NOT NULL`:
--   document_sequences, module_settings, config_parameters, storefronts,
--   storefront_domains, branches, channels, companies, tenant_memberships,
--   company_memberships, roles, role_permissions, role_assignments.
--
-- Urutan yang benar (A-1):
--   (a) ADD COLUMN ... NULL  — aman pada tabel berisi data
--   (b) backfill dari audit_logs.actor_id bila ada
--   (c) SET NOT NULL hanya setelah backfill terbukti lengkap
--
-- Bila backfill tidak lengkap, migrasi ini GAGAL (RAISE EXCEPTION) dan kolom
-- tetap NULL-able — tidak ada default palsu yang menutupi kekurangan itu.
-- Pada database R0 yang bersih (CI, database baru) tabel kosong sehingga
-- langkah (c) langsung berhasil.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS + SET NOT NULL aman dijalankan ulang.
-- Forward-only: 0001 tidak diubah.

\set ON_ERROR_STOP on

-- ---------------------------------------------------------------------------
-- (a) Tambah kolom nullable pada 13 tabel daftar tertutup
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  targets text[] := ARRAY[
    'document_sequences',
    'module_settings',
    'config_parameters',
    'storefronts',
    'storefront_domains',
    'branches',
    'channels',
    'companies',
    'tenant_memberships',
    'company_memberships',
    'roles',
    'role_permissions',
    'role_assignments'
  ];
BEGIN
  FOREACH t IN ARRAY targets LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS created_by uuid', t);
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- (b) Backfill best-effort dari audit_logs.actor_id
-- ---------------------------------------------------------------------------
-- audit_logs menyimpan resource_type + resource_id + actor_id. Bila ada baris
-- audit untuk resource tersebut dengan actor_id terisi, itulah pembuatnya.
-- Tidak ada tebakan: baris tanpa jejak audit dibiarkan NULL dan akan
-- menggagalkan langkah (c) — dilaporkan, bukan ditutupi.
DO $$
DECLARE
  t text;
  targets text[] := ARRAY[
    'document_sequences',
    'module_settings',
    'config_parameters',
    'storefronts',
    'storefront_domains',
    'branches',
    'channels',
    'companies',
    'tenant_memberships',
    'company_memberships',
    'roles',
    'role_permissions',
    'role_assignments'
  ];
BEGIN
  FOREACH t IN ARRAY targets LOOP
    EXECUTE format(
      'UPDATE %I AS target
          SET created_by = src.actor_id
         FROM (
           SELECT DISTINCT ON (resource_id) resource_id, actor_id
             FROM audit_logs
            WHERE resource_type = %L
              AND actor_id IS NOT NULL
            ORDER BY resource_id, created_at
         ) AS src
        WHERE src.resource_id = target.id
          AND target.created_by IS NULL',
      t,
      t
    );
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- (c) SET NOT NULL — hanya bila tidak ada baris yang masih NULL
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
  missing bigint;
  targets text[] := ARRAY[
    'document_sequences',
    'module_settings',
    'config_parameters',
    'storefronts',
    'storefront_domains',
    'branches',
    'channels',
    'companies',
    'tenant_memberships',
    'company_memberships',
    'roles',
    'role_permissions',
    'role_assignments'
  ];
BEGIN
  FOREACH t IN ARRAY targets LOOP
    EXECUTE format('SELECT count(*) FROM %I WHERE created_by IS NULL', t) INTO missing;
    IF missing > 0 THEN
      RAISE EXCEPTION
        'L-10: tabel % masih punya % baris tanpa created_by — backfill belum lengkap; kolom TIDAK di-SET NOT NULL (A-1)',
        t, missing;
    END IF;
    EXECUTE format('ALTER TABLE %I ALTER COLUMN created_by SET NOT NULL', t);
  END LOOP;
END
$$;
