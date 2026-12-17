/**
 * Seed registry — modul, parameter, dan katalog permission.
 *
 * Sumber data: `MODULE_DEFINITIONS` (3.1.1.7) dan `PARAMETER_DEFINITIONS`
 * (3.3 / `docs/requirements/parameters.md`). Seed ini idempotent: menjalankannya
 * berulang tidak menggandakan baris dan tidak menimpa `is_disableable` yang
 * sudah ada kecuali memang berbeda dari dokumen.
 *
 * Katalog permission (`PERMISSION_CATALOG`, dihasilkan dari
 * `05-matriks-permission.md`) wajib ada sebelum provisioning: `role_permissions`
 * ber-FK ke `permissions(key)`. Seed ini dijalankan role admin/migrasi:
 * `app_rw` hanya punya SELECT pada `permissions`.
 *
 * Catatan: mengubah `is_platform_only` menjadi true lewat upsert ini tidak
 * mencabut grant tenant yang sudah ada — trigger `role_permissions_platform_guard`
 * hanya memeriksa INSERT/UPDATE `role_permissions`. Perubahan seperti itu
 * wajib membawa migrasi data sendiri.
 *
 * Ini BUKAN migration: tidak ada perubahan skema. Ia mengisi tabel registry
 * yang sudah ada di migration 0001.
 */
import type { PoolClient } from 'pg';
import { MODULE_DEFINITIONS } from '../registry/modules.js';
import { PARAMETER_DEFINITIONS } from '../registry/parameters.js';
import { PERMISSION_CATALOG } from '../rbac/catalog.generated.js';

export async function seedRegistry(client: PoolClient): Promise<{
  modules: number;
  parameters: number;
  permissions: number;
}> {
  for (const definition of MODULE_DEFINITIONS) {
    await client.query(
      `INSERT INTO module_definitions
         (id, module_key, scope, default_state, available_from, is_disableable)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)
       ON CONFLICT (module_key) DO UPDATE
         SET scope = EXCLUDED.scope,
             default_state = EXCLUDED.default_state,
             available_from = EXCLUDED.available_from,
             is_disableable = EXCLUDED.is_disableable,
             updated_at = now()`,
      [
        definition.moduleKey,
        definition.scope,
        definition.defaultState,
        definition.availableFrom,
        definition.isDisableable,
      ],
    );
  }

  for (const definition of PARAMETER_DEFINITIONS) {
    await client.query(
      `INSERT INTO config_parameter_definitions
         (id, parameter_key, scope, value_type, default_value, validation, available_from)
       VALUES (gen_random_uuid(), $1, $2, $3, $4::jsonb, $5::jsonb, $6)
       ON CONFLICT (parameter_key) DO UPDATE
         SET scope = EXCLUDED.scope,
             value_type = EXCLUDED.value_type,
             default_value = EXCLUDED.default_value,
             validation = EXCLUDED.validation,
             available_from = EXCLUDED.available_from,
             updated_at = now()`,
      [
        definition.parameterKey,
        definition.scope,
        definition.valueType,
        JSON.stringify(definition.defaultValue),
        JSON.stringify(definition.validation),
        definition.availableFrom,
      ],
    );
  }

  await client.query(
    `INSERT INTO permissions (id, key, category, description, available_from, is_platform_only)
     SELECT gen_random_uuid(), p.key, p.category, p.description, p.available_from, p.is_platform_only
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::boolean[])
            AS p(key, category, description, available_from, is_platform_only)
     ON CONFLICT (key) DO UPDATE
       SET category = EXCLUDED.category,
           description = EXCLUDED.description,
           available_from = EXCLUDED.available_from,
           is_platform_only = EXCLUDED.is_platform_only,
           updated_at = now()`,
    [
      PERMISSION_CATALOG.map((p) => p.key),
      PERMISSION_CATALOG.map((p) => p.category),
      PERMISSION_CATALOG.map((p) => p.description),
      PERMISSION_CATALOG.map((p) => p.availableFrom),
      PERMISSION_CATALOG.map((p) => p.isPlatformOnly),
    ],
  );

  return {
    modules: MODULE_DEFINITIONS.length,
    parameters: PARAMETER_DEFINITIONS.length,
    permissions: PERMISSION_CATALOG.length,
  };
}
