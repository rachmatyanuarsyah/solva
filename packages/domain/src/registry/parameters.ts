/**
 * Registry parameter — R0-13 (FR-007), ADR-0031.
 *
 * Kontrak yang mengikat:
 *  - `config_parameters.parameter_key` harus ada di
 *    `config_parameter_definitions` → FK di DB; key tak terdaftar →
 *    `VALIDATION_FAILED`.
 *  - Nilai harus lolos `config_parameter_definitions.validation`; gagal →
 *    `VALIDATION_FAILED` dengan `fieldErrors`.
 *  - HANYA parameter di `docs/requirements/parameters.md` yang boleh
 *    dikonfigurasi. Menambah parameter = PR ke file itu, bukan ke kode ini.
 *  - ADR-0031: definisi terpisah dari nilai, scope eksplisit.
 */
import type { PoolClient } from 'pg';
import { validationFailed } from '@solva/shared';

/**
 * L-10 (A-1): `created_by` wajib NOT NULL. Pemanggil `config.setParameter`
 * boleh mengirim `updatedBy: null` (tidak ada aktor manusia), tetapi baris
 * tetap butuh pembuat. Nilai ini hanya dipakai saat `updatedBy` null.
 */
const SYSTEM_ACTOR_ID = '00000000-0000-7000-8000-000000000000';

export type ParameterScope = 'PLATFORM' | 'TENANT' | 'COMPANY' | 'STOREFRONT';
export type ParameterValueType = 'BOOLEAN' | 'INTEGER' | 'DECIMAL' | 'STRING' | 'ENUM' | 'JSON';

export interface ParameterValidation {
  readonly min?: number;
  readonly max?: number;
  readonly enum?: readonly string[];
  readonly pattern?: string;
  readonly required?: boolean;
}

export interface ParameterDefinition {
  readonly parameterKey: string;
  readonly scope: ParameterScope;
  readonly valueType: ParameterValueType;
  readonly defaultValue: unknown;
  readonly validation: ParameterValidation;
  readonly availableFrom: string;
}

/** Kontrak R1a `15` §4: `M H * * *`; jam boleh daftar atau langkah. */
const DEFAULT_RECONCILIATION_SCHEDULE = '0 1 * * *';
const HOUR = '(?:[01]?\\d|2[0-3])';
const RECONCILIATION_SCHEDULE_PATTERN = `^[0-5]?\\d (?:\\*/(?:[1-9]|1\\d|2[0-3])|${HOUR}(?:,${HOUR})*) \\* \\* \\*$`;

/**
 * Registry parameter — disalin dari `docs/requirements/parameters.md` (3.3).
 *
 * Setiap baris di sini punya padanan persis di tabel dokumen itu. Bila ada
 * parameter yang tidak ada di dokumen, ia TIDAK boleh ada di sini.
 */
export const PARAMETER_DEFINITIONS: readonly ParameterDefinition[] = [
  {
    parameterKey: 'tenant.offboarding_export_days',
    scope: 'TENANT',
    valueType: 'INTEGER',
    defaultValue: 30,
    validation: { min: 7, max: 180 },
    availableFrom: 'R1b',
  },
  {
    parameterKey: 'platform.worker_concurrency_per_tenant',
    scope: 'PLATFORM',
    valueType: 'INTEGER',
    defaultValue: 5,
    validation: { min: 1, max: 50 },
    availableFrom: 'R1b',
  },
  {
    parameterKey: 'checkout.guest.enabled',
    scope: 'STOREFRONT',
    valueType: 'BOOLEAN',
    defaultValue: true,
    validation: {},
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'checkout.guest.max_unpaid_orders',
    scope: 'STOREFRONT',
    valueType: 'INTEGER',
    defaultValue: 2,
    validation: { min: 1, max: 10 },
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'checkout.guest.max_unpaid_orders_per_ip',
    scope: 'STOREFRONT',
    valueType: 'INTEGER',
    defaultValue: 5,
    validation: { min: 0, max: 50 },
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'checkout.guest.payment_deadline_hours',
    scope: 'STOREFRONT',
    valueType: 'INTEGER',
    defaultValue: 6,
    validation: { min: 1, max: 24 },
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'checkout.guest.max_qty_per_sku',
    scope: 'STOREFRONT',
    valueType: 'INTEGER',
    defaultValue: 10,
    validation: { min: 0, max: 999 },
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'checkout.guest.captcha',
    scope: 'STOREFRONT',
    valueType: 'ENUM',
    defaultValue: 'ADAPTIVE',
    validation: { enum: ['OFF', 'ADAPTIVE', 'ALWAYS'] },
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'checkout.customer.max_unpaid_orders',
    scope: 'STOREFRONT',
    valueType: 'INTEGER',
    defaultValue: 3,
    validation: { min: 1, max: 20 },
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'fulfillment.warehouse_priority',
    scope: 'STOREFRONT',
    // Array UUID gudang berurutan; [] = gudang default company (kontrak R1a `11` §2.7).
    valueType: 'JSON',
    defaultValue: [],
    validation: {},
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'payments.manual_transfer.deadline_hours',
    scope: 'COMPANY',
    valueType: 'INTEGER',
    defaultValue: 24,
    validation: { min: 1, max: 168 },
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'payments.manual_transfer.review_sla_hours',
    scope: 'COMPANY',
    valueType: 'INTEGER',
    defaultValue: 12,
    validation: { min: 1, max: 72 },
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'payments.manual_transfer.late_payment_window_days',
    scope: 'COMPANY',
    valueType: 'INTEGER',
    defaultValue: 7,
    validation: { min: 0, max: 30 },
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'payments.manual_transfer.unique_code_mode',
    scope: 'COMPANY',
    valueType: 'ENUM',
    defaultValue: 'NONE',
    validation: { enum: ['NONE', 'ADD_1_999'] },
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'payments.manual_transfer.underpayment_tolerance',
    scope: 'COMPANY',
    valueType: 'DECIMAL',
    defaultValue: 0,
    validation: { min: 0, max: 10000 },
    availableFrom: 'R1b',
  },
  {
    parameterKey: 'order.completion_days_after_delivery',
    scope: 'COMPANY',
    valueType: 'INTEGER',
    defaultValue: 7,
    validation: { min: 0, max: 60 },
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'shipping.auto_deliver_days_after_booked',
    scope: 'COMPANY',
    valueType: 'INTEGER',
    defaultValue: 7,
    validation: { min: 2, max: 30 },
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'returns.window_days',
    scope: 'COMPANY',
    valueType: 'INTEGER',
    defaultValue: 7,
    validation: { min: 0, max: 90 },
    availableFrom: 'R1b',
  },
  {
    parameterKey: 'returns.refund_shipping',
    scope: 'COMPANY',
    valueType: 'BOOLEAN',
    defaultValue: false,
    validation: {},
    availableFrom: 'R1b',
  },
  {
    parameterKey: 'notifications.payment_reminder_hours_before',
    scope: 'COMPANY',
    valueType: 'INTEGER',
    defaultValue: 3,
    validation: { min: 0, max: 24 },
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'tax.vat_rate',
    scope: 'COMPANY',
    valueType: 'DECIMAL',
    defaultValue: null,
    validation: { min: 0 },
    availableFrom: 'R1b',
  },
  {
    parameterKey: 'tax.vat_base_ratio',
    scope: 'COMPANY',
    valueType: 'DECIMAL',
    defaultValue: null,
    validation: { min: 0, max: 1 },
    availableFrom: 'R1b',
  },
  {
    parameterKey: 'tax.prices_include_tax',
    scope: 'COMPANY',
    valueType: 'BOOLEAN',
    defaultValue: true,
    validation: {},
    availableFrom: 'R1b',
  },
  {
    parameterKey: 'promotion.floor_policy',
    scope: 'COMPANY',
    valueType: 'ENUM',
    defaultValue: 'CAP',
    validation: { enum: ['CAP', 'ALLOW_FLAGGED'] },
    availableFrom: 'R1b',
  },
  {
    parameterKey: 'inventory.adjustment_requires_approval',
    scope: 'COMPANY',
    valueType: 'BOOLEAN',
    defaultValue: true,
    validation: {},
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'inventory.reconciliation.schedule',
    scope: 'COMPANY',
    valueType: 'STRING',
    defaultValue: DEFAULT_RECONCILIATION_SCHEDULE,
    // Menit dan jam saja, sehingga jarak antar-run ≤ 24 jam (`15` §4).
    validation: { pattern: RECONCILIATION_SCHEDULE_PATTERN },
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'transfer.allow_partial_receipt',
    scope: 'COMPANY',
    valueType: 'BOOLEAN',
    defaultValue: true,
    validation: {},
    availableFrom: 'R1b',
  },
  {
    parameterKey: 'transfer.discrepancy_requires_approval',
    scope: 'COMPANY',
    valueType: 'BOOLEAN',
    defaultValue: true,
    validation: {},
    availableFrom: 'R1b',
  },
  {
    parameterKey: 'transfer.in_transit_aging_alert_days',
    scope: 'COMPANY',
    valueType: 'INTEGER',
    defaultValue: 14,
    validation: { min: 1, max: 365 },
    availableFrom: 'R1b',
  },
  {
    parameterKey: 'purchasing.over_receipt_tolerance_pct',
    scope: 'COMPANY',
    valueType: 'DECIMAL',
    defaultValue: 0,
    validation: { min: 0, max: 20 },
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'accounting.manual_journal_requires_approval',
    scope: 'COMPANY',
    valueType: 'BOOLEAN',
    defaultValue: true,
    validation: {},
    availableFrom: 'R1a',
  },
  {
    parameterKey: 'landed_cost.allocation_basis',
    scope: 'COMPANY',
    valueType: 'ENUM',
    defaultValue: 'VALUE',
    validation: { enum: ['VALUE', 'QUANTITY', 'WEIGHT'] },
    availableFrom: 'R2',
  },
  {
    parameterKey: 'landed_cost.allocation_basis_by_cost_type',
    scope: 'COMPANY',
    valueType: 'JSON',
    defaultValue: {},
    validation: {},
    availableFrom: 'R2',
  },
  {
    parameterKey: 'landed_cost.capitalizable_cost_types',
    scope: 'COMPANY',
    valueType: 'JSON',
    defaultValue: [],
    validation: {},
    availableFrom: 'R2',
  },
];

/**
 * Validasi nilai terhadap definisi. Mengembalikan daftar pesan (kosong = sah).
 *
 * Tipe diperiksa lebih dulu, lalu batas/enum/pattern. `null` hanya sah bila
 * definisi memang tidak punya default (mis. `tax.vat_rate` sebelum aktivasi).
 */
export function validateParameterValue(definition: ParameterDefinition, value: unknown): string[] {
  const errors: string[] = [];

  if (value === null || value === undefined) {
    if (definition.validation.required === true) {
      errors.push('Nilai wajib diisi');
    }
    return errors;
  }

  switch (definition.valueType) {
    case 'BOOLEAN':
      if (typeof value !== 'boolean') errors.push('Harus boolean');
      break;
    case 'INTEGER':
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        errors.push('Harus bilangan bulat');
      }
      break;
    case 'DECIMAL':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push('Harus angka desimal');
      }
      break;
    case 'STRING':
      if (typeof value !== 'string') errors.push('Harus teks');
      break;
    case 'ENUM':
      if (typeof value !== 'string' || !(definition.validation.enum ?? []).includes(value)) {
        errors.push(`Harus salah satu dari: ${(definition.validation.enum ?? []).join(', ')}`);
      }
      break;
    case 'JSON':
      if (typeof value !== 'object') errors.push('Harus objek/array JSON');
      break;
  }

  if (typeof value === 'number') {
    if (definition.validation.min !== undefined && value < definition.validation.min) {
      errors.push(`Minimal ${definition.validation.min}`);
    }
    if (definition.validation.max !== undefined && value > definition.validation.max) {
      errors.push(`Maksimal ${definition.validation.max}`);
    }
  }

  if (typeof value === 'string' && definition.validation.pattern !== undefined) {
    if (!new RegExp(definition.validation.pattern).test(value)) {
      errors.push('Format tidak sesuai');
    }
  }

  return errors;
}

/** `config.list` — nilai efektif + default + sumber. */
export async function listParameters(
  client: PoolClient,
  input: { tenantId: string; companyId: string | null; scope?: ParameterScope },
): Promise<
  {
    key: string;
    value: unknown;
    defaultValue: unknown;
    source: 'DEFAULT' | 'OVERRIDE';
    updatedAt: Date | null;
  }[]
> {
  const { rows } = await client.query<{
    parameter_key: string;
    scope: ParameterScope;
    default_value: unknown;
    value: unknown | null;
    updated_at: Date | null;
  }>(
    `SELECT d.parameter_key, d.scope, d.default_value, p.value, p.updated_at
       FROM config_parameter_definitions d
       LEFT JOIN config_parameters p
         ON p.parameter_key = d.parameter_key
        AND p.tenant_id = $1
        AND p.company_id IS NOT DISTINCT FROM $2
      WHERE ($3::text IS NULL OR d.scope = $3)
      ORDER BY d.parameter_key`,
    [input.tenantId, input.companyId, input.scope ?? null],
  );

  return rows.map((row) => ({
    key: row.parameter_key,
    value: row.value ?? row.default_value,
    defaultValue: row.default_value,
    source: row.value === null ? 'DEFAULT' : 'OVERRIDE',
    updatedAt: row.updated_at,
  }));
}

/**
 * `config.setParameter`.
 *
 * Key tak terdaftar → `VALIDATION_FAILED`; nilai tidak lolos → `VALIDATION_FAILED`
 * dengan `fieldErrors`. Tidak ada jalur yang menulis key di luar registry.
 *
 * RLS (DEF-R1A-08, migration 0008): bila `app.company_id` di-set, `companyId`
 * WAJIB sama dengan company konteks. Parameter scope TENANT/PLATFORM
 * (`companyId: null`) hanya dapat ditulis dari konteks tenant (company kosong);
 * dari `companyProcedure` penulisannya ditolak 42501.
 */
export async function setParameter(
  client: PoolClient,
  input: {
    tenantId: string;
    companyId: string | null;
    storefrontId: string | null;
    parameterKey: string;
    value: unknown;
    updatedBy: string | null;
    correlationId: string;
  },
): Promise<{ parameterKey: string; value: unknown; version: number }> {
  const { rows: defs } = await client.query<{
    parameter_key: string;
    scope: ParameterScope;
    value_type: ParameterValueType;
    default_value: unknown;
    validation: ParameterValidation;
    available_from: string;
  }>(
    `SELECT parameter_key, scope, value_type, default_value, validation, available_from
       FROM config_parameter_definitions WHERE parameter_key = $1`,
    [input.parameterKey],
  );
  const row = defs[0];

  if (row === undefined) {
    throw validationFailed(input.correlationId, {
      parameterKey: [`Parameter tidak terdaftar: ${input.parameterKey}`],
    });
  }

  const definition: ParameterDefinition = {
    parameterKey: row.parameter_key,
    scope: row.scope,
    valueType: row.value_type,
    defaultValue: row.default_value,
    validation: row.validation ?? {},
    availableFrom: row.available_from,
  };

  const errors = validateParameterValue(definition, input.value);
  if (errors.length > 0) {
    throw validationFailed(input.correlationId, { value: errors });
  }

  const { rows } = await client.query<{ value: unknown; version: string }>(
    `INSERT INTO config_parameters
       (id, tenant_id, company_id, storefront_id, parameter_key, value, updated_by, version, created_by)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5::jsonb, $6, 1, $7)
     ON CONFLICT (tenant_id, company_id, storefront_id, parameter_key)
     DO UPDATE SET value = EXCLUDED.value,
                   updated_by = EXCLUDED.updated_by,
                   version = config_parameters.version + 1,
                   updated_at = now()
     RETURNING value, version`,
    [
      input.tenantId,
      input.companyId,
      input.storefrontId,
      input.parameterKey,
      JSON.stringify(input.value),
      input.updatedBy,
      input.updatedBy ?? SYSTEM_ACTOR_ID,
    ],
  );

  const saved = rows[0];
  return {
    parameterKey: input.parameterKey,
    value: saved?.value ?? input.value,
    version: Number(saved?.version ?? '1'),
  };
}

// ---------------------------------------------------------------------------
// Pembaca parameter checkout (kontrak R1a `09` §4.4)
// ---------------------------------------------------------------------------

export type CaptchaMode = 'OFF' | 'ADAPTIVE' | 'ALWAYS';

export interface CheckoutParameters {
  readonly guestEnabled: boolean;
  readonly maxUnpaidOrders: number;
  /** 0 = tanpa batas. */
  readonly maxUnpaidOrdersPerIp: number;
  /** Nilai efektif: min(storefront, `payments.manual_transfer.deadline_hours`). */
  readonly paymentDeadlineHours: number;
  /** 0 = tanpa batas. */
  readonly maxQtyPerSku: number;
  readonly captcha: CaptchaMode;
  /** `tax.prices_include_tax` (company): harga list sudah termasuk pajak. */
  readonly pricesIncludeTax: boolean;
}

const CHECKOUT_KEYS = [
  'checkout.guest.enabled',
  'checkout.guest.max_unpaid_orders',
  'checkout.guest.max_unpaid_orders_per_ip',
  'checkout.guest.payment_deadline_hours',
  'checkout.guest.max_qty_per_sku',
  'checkout.guest.captcha',
  'payments.manual_transfer.deadline_hours',
  'tax.prices_include_tax',
] as const;

/**
 * Parameter checkout customer yang masuk (kontrak R1a `18` §6.1): batas order belum lunas per
 * akun dan batas waktu bayar transfer manual (tanpa batas waktu tamu).
 */
export async function readCustomerCheckoutParameters(
  tx: PoolClient,
  storefrontId: string,
): Promise<{ maxUnpaidOrders: number; paymentDeadlineHours: number }> {
  const keys = [
    'checkout.customer.max_unpaid_orders',
    'payments.manual_transfer.deadline_hours',
  ] as const;
  const { rows } = await tx.query<{
    parameter_key: string;
    storefront_id: string | null;
    value: unknown;
  }>(
    `SELECT parameter_key, storefront_id, value FROM config_parameters
      WHERE parameter_key = ANY($1::text[])
        AND company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND (storefront_id = $2 OR storefront_id IS NULL)`,
    [keys, storefrontId],
  );
  const value = (key: (typeof keys)[number]): number => {
    const def = PARAMETER_DEFINITIONS.find((d) => d.parameterKey === key);
    if (def === undefined) throw new Error(`Parameter ${key} tidak terdaftar`);
    const pick =
      rows.find((r) => r.parameter_key === key && r.storefront_id === storefrontId) ??
      rows.find((r) => r.parameter_key === key && r.storefront_id === null);
    const ok = pick !== undefined && validateParameterValue(def, pick.value).length === 0;
    return (ok ? pick.value : def.defaultValue) as number;
  };
  return {
    maxUnpaidOrders: value('checkout.customer.max_unpaid_orders'),
    paymentDeadlineHours: value('payments.manual_transfer.deadline_hours'),
  };
}

/**
 * Nilai efektif parameter checkout untuk satu storefront: baris tersimpan (scope STOREFRONT
 * memakai baris storefront ini, scope COMPANY memakai baris company) > default registry. Dijalankan di transaksi berkonteks company (RLS). Nilai tersimpan yang
 * tidak lolos validasi registry diabaikan (default dipakai), tidak pernah dipercaya mentah.
 */
export async function readCheckoutParameters(
  tx: PoolClient,
  storefrontId: string,
): Promise<CheckoutParameters> {
  const { rows } = await tx.query<{
    parameter_key: string;
    storefront_id: string | null;
    value: unknown;
  }>(
    `SELECT parameter_key, storefront_id, value FROM config_parameters
      WHERE parameter_key = ANY($1::text[])
        AND company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND (storefront_id = $2 OR storefront_id IS NULL)`,
    [CHECKOUT_KEYS, storefrontId],
  );
  const value = (key: (typeof CHECKOUT_KEYS)[number]): unknown => {
    const def = PARAMETER_DEFINITIONS.find((d) => d.parameterKey === key);
    if (def === undefined) throw new Error(`Parameter ${key} tidak terdaftar`);
    const pick =
      rows.find((r) => r.parameter_key === key && r.storefront_id === storefrontId) ??
      rows.find((r) => r.parameter_key === key && r.storefront_id === null);
    if (pick === undefined) return def.defaultValue;
    return validateParameterValue(def, pick.value).length === 0 ? pick.value : def.defaultValue;
  };
  const deadline = Math.min(
    value('checkout.guest.payment_deadline_hours') as number,
    value('payments.manual_transfer.deadline_hours') as number,
  );
  return {
    guestEnabled: value('checkout.guest.enabled') as boolean,
    maxUnpaidOrders: value('checkout.guest.max_unpaid_orders') as number,
    maxUnpaidOrdersPerIp: value('checkout.guest.max_unpaid_orders_per_ip') as number,
    paymentDeadlineHours: deadline,
    maxQtyPerSku: value('checkout.guest.max_qty_per_sku') as number,
    captcha: value('checkout.guest.captcha') as CaptchaMode,
    pricesIncludeTax: value('tax.prices_include_tax') as boolean,
  };
}

// ---------------------------------------------------------------------------
// Pembaca parameter pembayaran (kontrak R1a `10` §5, §6, §9)
// ---------------------------------------------------------------------------

export interface PaymentParameters {
  readonly reviewSlaHours: number;
  readonly latePaymentWindowDays: number;
  /** Jam sebelum batas waktu untuk pengingat bayar; 0 = mati (3.1.17, `10` §7.1). */
  readonly paymentReminderHoursBefore: number;
  /** Batas waktu bayar order staf (order manual, `10` §7.3; DEF-R1A-83). */
  readonly manualTransferDeadlineHours: number;
}

const PAYMENT_KEYS = [
  'payments.manual_transfer.review_sla_hours',
  'payments.manual_transfer.late_payment_window_days',
  'notifications.payment_reminder_hours_before',
  'payments.manual_transfer.deadline_hours',
] as const;

/** Pembaca nilai level company untuk `keys`; tidak tersimpan atau tidak sah → default. */
async function companyValues<K extends string>(
  tx: PoolClient,
  keys: readonly K[],
): Promise<(key: K) => unknown> {
  const { rows } = await tx.query<{ parameter_key: string; value: unknown }>(
    `SELECT parameter_key, value FROM config_parameters
      WHERE parameter_key = ANY($1::text[])
        AND company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND storefront_id IS NULL`,
    [keys],
  );
  return (key: K): unknown => {
    const def = PARAMETER_DEFINITIONS.find((d) => d.parameterKey === key);
    if (def === undefined) throw new Error(`Parameter ${key} tidak terdaftar`);
    const pick = rows.find((r) => r.parameter_key === key);
    if (pick === undefined) return def.defaultValue;
    return validateParameterValue(def, pick.value).length === 0 ? pick.value : def.defaultValue;
  };
}

/** Nilai efektif parameter pembayaran company konteks (RLS); nilai tidak sah → default. */
export async function readPaymentParameters(tx: PoolClient): Promise<PaymentParameters> {
  const value = await companyValues(tx, PAYMENT_KEYS);
  return {
    reviewSlaHours: value('payments.manual_transfer.review_sla_hours') as number,
    latePaymentWindowDays: value('payments.manual_transfer.late_payment_window_days') as number,
    paymentReminderHoursBefore: value('notifications.payment_reminder_hours_before') as number,
    manualTransferDeadlineHours: value('payments.manual_transfer.deadline_hours') as number,
  };
}

export interface ReconciliationSchedule {
  readonly minute: number;
  readonly hours: readonly number[];
  /** Nilai tersimpan tidak sah; jadwal ini default. */
  readonly invalid: boolean;
}

/** `M H * * *` → menit dan jam; `null` bila formatnya tidak didukung (`15` §4). */
export function parseReconciliationSchedule(
  value: unknown,
): { readonly minute: number; readonly hours: readonly number[] } | null {
  if (typeof value !== 'string' || !new RegExp(RECONCILIATION_SCHEDULE_PATTERN).test(value))
    return null;
  const [minute = '', hour = ''] = value.split(' ');
  const step = hour.startsWith('*/') ? Number(hour.slice(2)) : null;
  const hours =
    step === null
      ? [...new Set(hour.split(',').map(Number))].sort((a, b) => a - b)
      : Array.from({ length: Math.ceil(24 / step) }, (_, i) => i * step);
  return { minute: Number(minute), hours };
}

/** `inventory.reconciliation.schedule` company konteks (RLS). */
export async function readReconciliationSchedule(tx: PoolClient): Promise<ReconciliationSchedule> {
  const { rows } = await tx.query<{ value: unknown }>(
    `SELECT value FROM config_parameters
      WHERE parameter_key = 'inventory.reconciliation.schedule' AND storefront_id IS NULL
        AND company_id = nullif(current_setting('app.company_id', true), '')::uuid`,
  );
  const stored = rows[0] === undefined ? null : parseReconciliationSchedule(rows[0].value);
  const used = stored ?? parseReconciliationSchedule(DEFAULT_RECONCILIATION_SCHEDULE);
  if (used === null) throw new Error('Jadwal rekonsiliasi default tidak sah');
  return { ...used, invalid: rows[0] !== undefined && stored === null };
}

/** `purchasing.over_receipt_tolerance_pct` company konteks sebagai desimal (`13` §5.1). */
export async function readOverReceiptTolerance(tx: PoolClient): Promise<string> {
  const value = await companyValues(tx, ['purchasing.over_receipt_tolerance_pct'] as const);
  return String(value('purchasing.over_receipt_tolerance_pct'));
}

export interface ShippingParameters {
  /** Hari sejak resi dicatat sampai dianggap terkirim (3.1.10.3). */
  readonly autoDeliverDays: number;
  /** Hari setelah semua terkirim/diserahkan sampai order selesai (3.1.8.1). */
  readonly completionDays: number;
}

const SHIPPING_KEYS = [
  'shipping.auto_deliver_days_after_booked',
  'order.completion_days_after_delivery',
] as const;

/** Nilai efektif parameter pengiriman company konteks (RLS); nilai tidak sah → default. */
export async function readShippingParameters(tx: PoolClient): Promise<ShippingParameters> {
  const value = await companyValues(tx, SHIPPING_KEYS);
  return {
    autoDeliverDays: value('shipping.auto_deliver_days_after_booked') as number,
    completionDays: value('order.completion_days_after_delivery') as number,
  };
}

// ---------------------------------------------------------------------------
// Prioritas gudang storefront (kontrak R1a `11` §2.7)
// ---------------------------------------------------------------------------

const UUID_LIST_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WarehousePriority {
  /** Daftar tersimpan (belum difilter syarat gudang); [] = default. */
  readonly warehouseIds: readonly string[];
  /** Versi baris tersimpan; 0 bila belum pernah disimpan. */
  readonly version: number;
}

/**
 * Nilai tersimpan `fulfillment.warehouse_priority` untuk satu storefront (RLS company). Nilai
 * yang bukan array UUID diabaikan (default), tidak pernah dipercaya mentah.
 */
export async function readWarehousePriority(
  tx: PoolClient,
  storefrontId: string,
): Promise<WarehousePriority> {
  const { rows } = await tx.query<{ value: unknown; version: string }>(
    `SELECT value, version::text FROM config_parameters
      WHERE parameter_key = 'fulfillment.warehouse_priority' AND storefront_id = $1
        AND company_id = nullif(current_setting('app.company_id', true), '')::uuid`,
    [storefrontId],
  );
  const row = rows[0];
  if (row === undefined) return { warehouseIds: [], version: 0 };
  const v = row.value;
  const ok =
    Array.isArray(v) &&
    v.length <= 20 &&
    v.every((x) => typeof x === 'string' && UUID_LIST_RE.test(x));
  return {
    warehouseIds: ok ? (v as string[]).map((x) => x.toLowerCase()) : [],
    version: Number(row.version),
  };
}

/**
 * Simpan prioritas gudang storefront dengan compare-and-set versi (kontrak R1a `11` §2.7):
 * `expectedVersion = 0` → baris baru (sudah ada → `false`); selain itu UPDATE hanya bila
 * versi sama. Daftar kosong disimpan sebagai `[]` (versi tetap naik, tidak pernah dihapus),
 * sehingga versi yang dibaca pengguna lain tidak pernah dipakai ulang. Validasi isi oleh
 * pemanggil.
 */
export async function compareAndSetWarehousePriority(
  tx: PoolClient,
  input: {
    readonly tenantId: string;
    readonly companyId: string;
    readonly storefrontId: string;
    readonly warehouseIds: readonly string[];
    readonly expectedVersion: number;
    readonly updatedBy: string;
  },
): Promise<number | null> {
  const value = JSON.stringify(input.warehouseIds);
  if (input.expectedVersion === 0) {
    const { rows } = await tx.query<{ version: string }>(
      `INSERT INTO config_parameters
         (id, tenant_id, company_id, storefront_id, parameter_key, value, updated_by, version,
          created_by)
       VALUES (gen_random_uuid(), $1, $2, $3, 'fulfillment.warehouse_priority', $4::jsonb, $5, 1, $5)
       ON CONFLICT (tenant_id, company_id, storefront_id, parameter_key) DO NOTHING
       RETURNING version::text`,
      [input.tenantId, input.companyId, input.storefrontId, value, input.updatedBy],
    );
    return rows[0] === undefined ? null : Number(rows[0].version);
  }
  const { rows } = await tx.query<{ version: string }>(
    `UPDATE config_parameters
        SET value = $3::jsonb, updated_by = $4, version = version + 1, updated_at = now()
      WHERE parameter_key = 'fulfillment.warehouse_priority' AND storefront_id = $1
        AND company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND version = $2
      RETURNING version::text`,
    [input.storefrontId, input.expectedVersion, value, input.updatedBy],
  );
  return rows[0] === undefined ? null : Number(rows[0].version);
}
