-- 0011_inventory_warehouse_manage.sql — R1a S3a, DEC-R1A-04 (2026-12-19)
--
-- Permission baru `inventory.warehouse.manage` (matriks R0 `05` §2.6 dan §3):
-- Owner `TENANT`, Inventory Manager `COMPANY`. Provisioning hanya menambah grant
-- template untuk tenant BARU; tenant yang sudah ada mendapatkannya lewat backfill ini.
--
-- 1. `permissions`: baris katalog (seed registry juga meng-upsert-nya; ON CONFLICT
--    menjaga keduanya sejalan).
-- 2. `role_permissions`: grant pada role template `OWNER` (TENANT) dan
--    `INVENTORY_MANAGER` (COMPANY) yang sudah ada, `is_template = true`.
--    Role kustom tidak disentuh. created_by = aktor sistem (sama dengan 0009).
--
-- Menambah hak sesuai keputusan pemilik; tidak menyentuh RLS, grant DB, atau role
-- PostgreSQL. Forward-only, idempotent.

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '0011: migrator % wajib superuser atau BYPASSRLS (backfill role_permissions di bawah FORCE RLS)',
      current_user;
  END IF;
END;
$$;

INSERT INTO permissions (id, key, category, description, available_from, is_platform_only)
VALUES (gen_random_uuid(), 'inventory.warehouse.manage', 'Inventory & costing',
        'inventory.warehouse.manage', 'R1a', false)
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
SELECT gen_random_uuid(), r.tenant_id, r.id, 'inventory.warehouse.manage', g.scope,
       '00000000-0000-7000-8000-000000000000'::uuid
  FROM roles r
  JOIN (VALUES ('OWNER', 'TENANT'), ('INVENTORY_MANAGER', 'COMPANY')) AS g(role_key, scope)
    ON g.role_key = r.key
 WHERE r.is_template
ON CONFLICT (role_id, permission_key, scope) DO NOTHING;

COMMIT;
