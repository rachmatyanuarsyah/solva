/**
 * Seed registry — modul & parameter.
 *
 * Sumber data: `MODULE_DEFINITIONS` (3.1.1.7) dan `PARAMETER_DEFINITIONS`
 * (3.3 / `docs/requirements/parameters.md`). Seed ini idempotent: menjalankannya
 * berulang tidak menggandakan baris dan tidak menimpa `is_disableable` yang
 * sudah ada kecuali memang berbeda dari dokumen.
 *
 * Ini BUKAN migration: tidak ada perubahan skema. Ia mengisi tabel registry
 * yang sudah ada di migration 0001.
 */
import type { PoolClient } from 'pg';
import { MODULE_DEFINITIONS } from '../registry/modules.js';
import { PARAMETER_DEFINITIONS } from '../registry/parameters.js';

export async function seedRegistry(client: PoolClient): Promise<{
  modules: number;
  parameters: number;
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

  return { modules: MODULE_DEFINITIONS.length, parameters: PARAMETER_DEFINITIONS.length };
}
