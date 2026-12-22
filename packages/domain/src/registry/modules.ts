/**
 * Registry modul — R0-13 (FR-006).
 *
 * Kontrak yang mengikat (`03-kontrak-trpc.md` §5.2, DoR M5):
 *  - `module_settings.module_key` harus ada di `module_definitions` → FK di DB.
 *    Modul tak terdaftar → `VALIDATION_FAILED` (kesalahan input, bukan resource
 *    hilang).
 *  - Modul `is_disableable = false` tidak bisa dinonaktifkan → `FORBIDDEN`.
 *  - `company_id IS NULL` hanya sah untuk modul ber-scope PLATFORM/TENANT
 *    (trigger `module_settings_scope_guard` sudah ada di migration 0001).
 *
 * DEF-04 — DIPUTUSKAN (ADR-0042 §2, 2026-12-15). `module_definitions.scope`
 * ada di migration 0001 dan trigger `module_settings_scope_guard` menegakkan:
 * `company_id IS NULL` hanya sah untuk modul ber-scope PLATFORM/TENANT.
 * Migration 0003 menambah `module_definitions_scope_guard` untuk menutup arah
 * sebaliknya (mengubah scope definisi saat baris module_settings sudah ada).
 * Daftar 3.1.1.7 (`docs/requirements/01-platform-tenancy.md`) seluruhnya
 * company-scoped untuk R0–R6; modul tenant-level kelak cukup ditandai
 * `scope = 'TENANT'` pada definisinya, tanpa migrasi ulang.
 */
import type { Pool, PoolClient } from 'pg';
import { AppError, validationFailed } from '@solva/shared';

/**
 * L-10 (A-1): `created_by` wajib NOT NULL. Pemanggil `modules.setState` boleh
 * mengirim `updatedBy: null` (tidak ada aktor manusia), tetapi baris tetap
 * butuh pembuat. Nilai ini hanya dipakai saat `updatedBy` null.
 */
const SYSTEM_ACTOR_ID = '00000000-0000-7000-8000-000000000000';

export type ModuleScope = 'PLATFORM' | 'TENANT' | 'COMPANY';
export type ModuleState = 'ACTIVE' | 'DISABLED';

export interface ModuleDefinition {
  readonly moduleKey: string;
  readonly scope: ModuleScope;
  readonly defaultState: ModuleState;
  readonly availableFrom: string;
  readonly isDisableable: boolean;
}

export interface ModuleSettingView {
  readonly key: string;
  readonly state: ModuleState;
  readonly scope: ModuleScope;
  readonly isDisableable: boolean;
  readonly availableFrom: string;
}

/**
 * Daftar modul 3.1.1.7 — sumber: `docs/requirements/01-platform-tenancy.md`.
 * Disalin sebagai data seed, bukan sebagai aturan baru: setiap baris di sini
 * punya padanan di dokumen itu (key, scope, rilis, default, aturan).
 */
export const MODULE_DEFINITIONS: readonly ModuleDefinition[] = [
  {
    moduleKey: 'accounting.basic',
    scope: 'COMPANY',
    defaultState: 'ACTIVE',
    availableFrom: 'R1a',
    isDisableable: false,
  },
  {
    moduleKey: 'payments.manual_transfer',
    scope: 'COMPANY',
    defaultState: 'ACTIVE',
    availableFrom: 'R1a',
    isDisableable: true,
  },
  {
    moduleKey: 'shipping.manual',
    scope: 'COMPANY',
    defaultState: 'ACTIVE',
    availableFrom: 'R1a',
    isDisableable: true,
  },
  {
    moduleKey: 'cms',
    scope: 'COMPANY',
    defaultState: 'ACTIVE',
    availableFrom: 'R1a',
    isDisableable: true,
  },
  {
    moduleKey: 'analytics.server_side',
    scope: 'COMPANY',
    defaultState: 'DISABLED',
    availableFrom: 'R1a',
    isDisableable: true,
  },
  {
    moduleKey: 'notifications.email',
    scope: 'COMPANY',
    defaultState: 'ACTIVE',
    availableFrom: 'R1a',
    isDisableable: true,
  },
  {
    moduleKey: 'promotions',
    scope: 'COMPANY',
    defaultState: 'ACTIVE',
    availableFrom: 'R1b',
    isDisableable: true,
  },
  {
    moduleKey: 'tax.vat',
    scope: 'COMPANY',
    defaultState: 'DISABLED',
    availableFrom: 'R1b',
    isDisableable: true,
  },
  {
    moduleKey: 'payments.gateway',
    scope: 'COMPANY',
    defaultState: 'DISABLED',
    availableFrom: 'R3',
    isDisableable: true,
  },
  {
    moduleKey: 'shipping.rajaongkir',
    scope: 'COMPANY',
    defaultState: 'DISABLED',
    availableFrom: 'R3',
    isDisableable: true,
  },
  {
    moduleKey: 'accounting.accurate',
    scope: 'COMPANY',
    defaultState: 'DISABLED',
    availableFrom: 'R3',
    isDisableable: true,
  },
  {
    moduleKey: 'accounting.mekari',
    scope: 'COMPANY',
    defaultState: 'DISABLED',
    availableFrom: 'R3',
    isDisableable: true,
  },
  {
    moduleKey: 'notifications.whatsapp',
    scope: 'COMPANY',
    defaultState: 'DISABLED',
    availableFrom: 'R3',
    isDisableable: true,
  },
  {
    moduleKey: 'customer_care.ai',
    scope: 'COMPANY',
    defaultState: 'DISABLED',
    availableFrom: 'R4',
    isDisableable: true,
  },
  {
    moduleKey: 'manufacturing',
    scope: 'COMPANY',
    defaultState: 'DISABLED',
    availableFrom: 'R5',
    isDisableable: true,
  },
  {
    moduleKey: 'tax.vat.efaktur',
    scope: 'COMPANY',
    defaultState: 'DISABLED',
    availableFrom: 'R6',
    isDisableable: true,
  },
  {
    moduleKey: 'tax.withholding',
    scope: 'COMPANY',
    defaultState: 'DISABLED',
    availableFrom: 'R6',
    isDisableable: true,
  },
];

/**
 * `modules.list` — modul yang terdaftar + state efektif untuk company ini.
 * Modul tanpa baris `module_settings` memakai `default_state` definisinya.
 */
export async function listModules(
  client: PoolClient,
  input: { tenantId: string; companyId: string },
): Promise<ModuleSettingView[]> {
  const { rows } = await client.query<{
    module_key: string;
    scope: ModuleScope;
    default_state: ModuleState;
    available_from: string;
    is_disableable: boolean;
    state: ModuleState | null;
  }>(
    `SELECT d.module_key, d.scope, d.default_state, d.available_from, d.is_disableable,
            s.state
       FROM module_definitions d
       LEFT JOIN module_settings s
         ON s.module_key = d.module_key
        AND s.tenant_id = $1
        AND s.company_id = $2
      ORDER BY d.module_key`,
    [input.tenantId, input.companyId],
  );

  return rows.map((row) => ({
    key: row.module_key,
    state: row.state ?? row.default_state,
    scope: row.scope,
    isDisableable: row.is_disableable,
    availableFrom: row.available_from,
  }));
}

/**
 * `modules.setState`.
 *
 * Urutan pemeriksaan menentukan kode error yang benar:
 *  1. key tidak terdaftar → `VALIDATION_FAILED` (bukan NOT_FOUND)
 *  2. modul tidak dapat dinonaktifkan → `FORBIDDEN`
 *  3. baru tulis.
 */
export async function setModuleState(
  client: PoolClient,
  input: {
    tenantId: string;
    companyId: string;
    moduleKey: string;
    state: ModuleState;
    updatedBy: string | null;
    correlationId: string;
  },
): Promise<{ moduleKey: string; state: ModuleState; changedAt: Date }> {
  const { rows: defs } = await client.query<{
    module_key: string;
    scope: ModuleScope;
    is_disableable: boolean;
  }>(`SELECT module_key, scope, is_disableable FROM module_definitions WHERE module_key = $1`, [
    input.moduleKey,
  ]);
  const definition = defs[0];

  if (definition === undefined) {
    throw validationFailed(input.correlationId, {
      moduleKey: [`Modul tidak terdaftar: ${input.moduleKey}`],
    });
  }

  if (input.state === 'DISABLED' && !definition.is_disableable) {
    throw new AppError(
      'FORBIDDEN',
      `Modul ${input.moduleKey} tidak dapat dinonaktifkan (is_disableable = false)`,
      input.correlationId,
    );
  }

  // DEF-04: semua modul 3.1.1.7 company-scoped, jadi company_id wajib terisi.
  // Trigger `module_settings_scope_guard` tetap penentu akhir di database.
  const { rows } = await client.query<{ state: ModuleState; updated_at: Date }>(
    `INSERT INTO module_settings (id, tenant_id, company_id, module_key, state, updated_by, created_by)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, company_id, module_key)
     DO UPDATE SET state = EXCLUDED.state, updated_by = EXCLUDED.updated_by, updated_at = now()
     RETURNING state, updated_at`,
    [
      input.tenantId,
      input.companyId,
      input.moduleKey,
      input.state,
      input.updatedBy,
      input.updatedBy ?? SYSTEM_ACTOR_ID,
    ],
  );

  const row = rows[0];
  if (row === undefined) {
    throw new AppError('INTERNAL_ERROR', 'Terjadi kesalahan', input.correlationId);
  }
  return { moduleKey: input.moduleKey, state: row.state, changedAt: row.updated_at };
}

/**
 * Modul pajak yang `ACTIVE` untuk company — dipakai `TaxModuleResolver`.
 *
 * R0 tidak mengaktifkan `tax.vat` (default DISABLED, rilis R1b), jadi hasilnya
 * kosong dan `TaxCalculator` memakai jalur pajak nol yang sah.
 */
export async function resolveActiveTaxModules(
  pool: Pool,
  input: { companyId: string; taxPointDate: string },
): Promise<readonly { moduleKey: string; vatRate: string; baseRatio: string }[]> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{
      module_key: string;
      vat_rate: string | null;
      vat_base_ratio: string | null;
    }>(
      `SELECT s.module_key,
              (SELECT p.value #>> '{}' FROM config_parameters p
                WHERE p.company_id = s.company_id AND p.parameter_key = 'tax.vat_rate'
                ORDER BY p.version DESC LIMIT 1) AS vat_rate,
              (SELECT p.value #>> '{}' FROM config_parameters p
                WHERE p.company_id = s.company_id AND p.parameter_key = 'tax.vat_base_ratio'
                ORDER BY p.version DESC LIMIT 1) AS vat_base_ratio
         FROM module_settings s
        WHERE s.company_id = $1
          AND s.module_key IN ('tax.vat', 'tax.vat.efaktur')
          AND s.state = 'ACTIVE'`,
      [input.companyId],
    );

    return rows.map((row) => ({
      moduleKey: row.module_key,
      vatRate: row.vat_rate ?? '0.00000000',
      baseRatio: row.vat_base_ratio ?? '1.00000000',
    }));
  } finally {
    client.release();
  }
}

/**
 * Sama dengan `resolveActiveTaxModules`, tetapi di transaksi pemanggil (konteks tenant/company
 * terpasang, RLS). Dipakai checkout storefront (kontrak R1a `09` §4.2 butir 8): koneksi pool
 * terpisah tanpa konteks akan membaca nol modul dan diam-diam menghasilkan pajak nol.
 */
export async function resolveActiveTaxModulesInTx(
  tx: PoolClient,
  input: { companyId: string; taxPointDate: string },
): Promise<readonly { moduleKey: string; vatRate: string; baseRatio: string }[]> {
  const { rows } = await tx.query<{
    module_key: string;
    vat_rate: string | null;
    vat_base_ratio: string | null;
  }>(
    `SELECT s.module_key,
            (SELECT p.value #>> '{}' FROM config_parameters p
              WHERE p.company_id = s.company_id AND p.parameter_key = 'tax.vat_rate'
              ORDER BY p.version DESC LIMIT 1) AS vat_rate,
            (SELECT p.value #>> '{}' FROM config_parameters p
              WHERE p.company_id = s.company_id AND p.parameter_key = 'tax.vat_base_ratio'
              ORDER BY p.version DESC LIMIT 1) AS vat_base_ratio
       FROM module_settings s
      WHERE s.company_id = $1
        AND s.module_key IN ('tax.vat', 'tax.vat.efaktur')
        AND s.state = 'ACTIVE'`,
    [input.companyId],
  );
  return rows.map((row) => ({
    moduleKey: row.module_key,
    vatRate: row.vat_rate ?? '0.00000000',
    baseRatio: row.vat_base_ratio ?? '1.00000000',
  }));
}
