/**
 * Bagian bersama dokumen adjustment dan stock opname — R1a S3b
 * (kontrak R1a `04` §4.5–§4.6, §5.7; `05` §2.3, §4).
 */
import type { PoolClient } from 'pg';
import { AppError, forbidden, isUuid } from '@solva/shared';
import {
  FieldErrors,
  iso,
  mapDatabaseError,
  requireCompanyScope,
  type CompanyScope,
  type DomainCall,
} from '../catalog/mutation.js';
import { withResolvedContext } from '../context/resolve.js';
import { lockSkusForInventory, skuLabelsForInventory } from '../catalog/inventory-lock.js';
import { journalNumbersOf } from '../accounting/journal.js';
import { normalizeDecimal, parseScaled } from './decimal.js';
import { warehouseSet } from './read.js';
import { mapInventoryError } from './unit.js';
import { allocateDocumentNumbers, ensureDocumentSequence } from '../provisioning/sequence.js';

export const READ = 'inventory.read';
export const COST_READ = 'inventory.cost.read';
export const COST_SET = 'inventory.cost.set';
export const QTY_SCALE = 6;
export const COST_SCALE = 8;
export const NOTE_MAX = 500;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type WarehouseSet = ReadonlySet<string> | null;

/** Pemetaan error dokumen S3b (kontrak 05 §4) di atas pemetaan mesin posting. */
const DOC_CONSTRAINTS: Readonly<
  Record<string, 'VALIDATION_FAILED' | 'INVALID_STATE_TRANSITION' | 'INTERNAL_ERROR'>
> = {
  inventory_adjustment_warehouse: 'VALIDATION_FAILED',
  inventory_document_location_warehouse: 'VALIDATION_FAILED',
  inventory_adjustment_lines_uq: 'VALIDATION_FAILED',
  stock_count_lines_uq: 'VALIDATION_FAILED',
  inventory_adjustment_lines_draft_only: 'INVALID_STATE_TRANSITION',
  stock_count_lines_counting_only: 'INVALID_STATE_TRANSITION',
  inventory_adjustments_status_ck: 'INVALID_STATE_TRANSITION',
  stock_counts_status_ck: 'INVALID_STATE_TRANSITION',
  inventory_adjustments_posting_ck: 'INTERNAL_ERROR',
  stock_counts_posting_ck: 'INTERNAL_ERROR',
  inventory_adjustments_posting_uq: 'INTERNAL_ERROR',
  stock_counts_posting_uq: 'INTERNAL_ERROR',
};

export function mapDocumentError(error: unknown, correlationId: string): never {
  if (error instanceof AppError) throw error;
  const pg = error as { code?: string; constraint?: string };
  const code = pg.constraint === undefined ? undefined : DOC_CONSTRAINTS[pg.constraint];
  if (code !== undefined) {
    throw new AppError(
      code,
      code === 'INVALID_STATE_TRANSITION'
        ? 'Perubahan tidak diizinkan pada status dokumen saat ini'
        : code === 'VALIDATION_FAILED'
          ? 'Data dokumen tidak memenuhi aturan'
          : 'Terjadi kesalahan internal',
      correlationId,
    );
  }
  // statement_timeout (kontrak 04 §5.5): beban/antrian lock, bukan input — klien boleh mencoba lagi.
  if (pg.code === '57014') {
    throw new AppError(
      'CONCURRENCY_RETRY_EXHAUSTED',
      'Bentrok dengan transaksi lain; coba lagi',
      correlationId,
    );
  }
  if (pg.code === '22021' || pg.code === '22P05') {
    throw new AppError('VALIDATION_FAILED', 'Data mengandung karakter tidak sah', correlationId);
  }
  return mapInventoryError(error, correlationId);
}

export const notFound = (cid: string, what: string): AppError =>
  new AppError('NOT_FOUND', `${what} tidak ditemukan`, cid);
export const invalidState = (cid: string, message: string): AppError =>
  new AppError('INVALID_STATE_TRANSITION', message, cid);

export function checkVersion(cid: string, updatedAt: Date, expected: string): void {
  if (Number.isNaN(Date.parse(expected)) || iso(updatedAt) !== new Date(expected).toISOString()) {
    throw new AppError('CONFLICT', 'Dokumen sudah diubah pengguna lain; muat ulang', cid);
  }
}

export const covers = (set: WarehouseSet | undefined, warehouseId: string): boolean =>
  set !== undefined && (set === null || set.has(warehouseId));

/** Pemegang permission untuk gudang ini (kontrak 04 §6): tanpa → FORBIDDEN. */
export async function requireWarehouseGrant(
  tx: PoolClient,
  call: DomainCall,
  scope: CompanyScope,
  permission: string,
  warehouseId: string,
): Promise<void> {
  const set = await warehouseSet(tx, call.ctx, scope, permission);
  if (!covers(set, warehouseId)) {
    throw forbidden(scope.correlationId, 'Tidak berhak atas gudang ini');
  }
}

/**
 * Gudang dokumen (kontrak 04 §6.2): ada (NOT_FOUND) → hak gudang (`grant`, FORBIDDEN) →
 * fisik + aktif (VALIDATION_FAILED). Status gudang tidak terungkap ke yang tak berhak.
 */
export async function requireDocumentWarehouse(
  tx: PoolClient,
  scope: CompanyScope,
  raw: unknown,
  grant: (warehouseId: string) => Promise<void>,
): Promise<string> {
  if (typeof raw !== 'string' || !isUuid(raw)) throw notFound(scope.correlationId, 'Gudang');
  const id = raw.toLowerCase();
  const { rows } = await tx.query<{ warehouse_type: string; status: string }>(
    `SELECT warehouse_type, status FROM warehouses WHERE id = $1 AND company_id = $2`,
    [id, scope.companyId],
  );
  const w = rows[0];
  if (w === undefined) throw notFound(scope.correlationId, 'Gudang');
  await grant(id);
  if (w.warehouse_type !== 'PHYSICAL' || w.status !== 'ACTIVE') {
    const errors = new FieldErrors();
    errors.add('warehouseId', 'Gudang wajib fisik dan aktif');
    errors.throwIfAny(scope.correlationId);
  }
  return id;
}

/** Hari ini menurut zona waktu company (kontrak 04 §4.5). */
export async function companyToday(tx: PoolClient, scope: CompanyScope): Promise<string> {
  const { rows } = await tx.query<{ d: string }>(
    `SELECT to_char((now() AT TIME ZONE timezone)::date, 'YYYY-MM-DD') AS d
       FROM companies WHERE id = $1`,
    [scope.companyId],
  );
  return (rows[0] as { d: string }).d;
}

export function checkDocumentDate(
  errors: FieldErrors,
  value: unknown,
  today: string,
): string | null {
  if (value === undefined || value === null) return today;
  if (typeof value !== 'string' || !DATE_RE.test(value) || Number.isNaN(Date.parse(value))) {
    errors.add('documentDate', 'Tanggal YYYY-MM-DD');
    return null;
  }
  if (value > today) {
    errors.add('documentDate', 'Tidak boleh di masa depan');
    return null;
  }
  return value;
}

export function checkNote(
  errors: FieldErrors,
  field: string,
  value: unknown,
  required: boolean,
): string | null {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    if (required) errors.add(field, 'Wajib diisi');
    return null;
  }
  if (typeof value !== 'string' || value.trim().length > NOTE_MAX || value.includes('\u0000')) {
    errors.add(field, `Maksimal ${String(NOTE_MAX)} karakter`);
    return null;
  }
  return value.trim();
}

export function checkUuidField(errors: FieldErrors, field: string, value: unknown): string | null {
  if (typeof value !== 'string' || !isUuid(value)) {
    errors.add(field, 'Wajib UUID');
    return null;
  }
  return value.toLowerCase();
}

/** Desimal (string), skala maksimum, tanda yang diizinkan. */
export function checkDecimal(
  errors: FieldErrors,
  field: string,
  value: unknown,
  scale: number,
  sign: 'nonzero' | 'nonnegative',
): string | null {
  const n = typeof value === 'string' ? parseScaled(value, scale) : null;
  if (n === null || (sign === 'nonzero' ? n === 0n : n < 0n)) {
    errors.add(
      field,
      `Desimal ${sign === 'nonzero' ? '≠ 0' : '≥ 0'}, maksimal ${String(scale)} angka di belakang koma`,
    );
    return null;
  }
  return normalizeDecimal(value as string, scale);
}

/** SKU dokumen: ada di company konteks, dilacak stoknya, aktif (lewat layanan katalog). */
export async function requireTrackedSkus(
  tx: PoolClient,
  scope: CompanyScope,
  skuIds: readonly string[],
  field: (skuId: string) => string,
): Promise<void> {
  const facts = await lockSkusForInventory(tx, skuIds);
  const errors = new FieldErrors();
  for (const id of new Set(skuIds)) {
    const f = facts.get(id);
    if (f === undefined || f.deleted) errors.add(field(id), 'SKU tidak ditemukan');
    else if (!f.trackInventory) errors.add(field(id), 'SKU tidak dilacak stoknya');
    else if (f.status !== 'ACTIVE') errors.add(field(id), 'SKU tidak aktif');
  }
  errors.throwIfAny(scope.correlationId);
}

/** Lokasi gudang dokumen: id → kode. Lokasi kosong = default gudang. */
export async function warehouseLocations(
  tx: PoolClient,
  scope: CompanyScope,
  warehouseId: string,
): Promise<{
  defaultId: string;
  byId: Map<string, { code: string; active: boolean }>;
}> {
  const { rows } = await tx.query<{
    id: string;
    code: string;
    status: string;
    is_default: boolean;
  }>(
    `SELECT id, code, status, is_default FROM warehouse_locations
      WHERE warehouse_id = $1 AND company_id = $2`,
    [warehouseId, scope.companyId],
  );
  const byId = new Map(rows.map((r) => [r.id, { code: r.code, active: r.status === 'ACTIVE' }]));
  const def = rows.find((r) => r.is_default);
  return { defaultId: (def ?? rows[0])?.id ?? '', byId };
}

const NUMBER_PREFIX = {
  INV_ADJ: 'ADJ',
  INV_CNT: 'CNT',
  PURCHASE_ORDER: 'PO',
  GOODS_RECEIPT: 'GR',
} as const;

/** Nomor dokumen `{PREFIX}-{YYYY}-{6 digit}` dari `document_sequences` (kontrak 04 §4.5). */
export async function allocateNumber(
  tx: PoolClient,
  scope: CompanyScope,
  docType: keyof typeof NUMBER_PREFIX,
  documentDate: string,
): Promise<string> {
  const year = documentDate.slice(0, 4);
  const prefix = `${NUMBER_PREFIX[docType]}-${year}-`;
  await ensureDocumentSequence(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    docType,
    periodKey: year,
    prefix,
    createdBy: scope.userId,
  });
  const [n] = await allocateDocumentNumbers(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    docType,
    periodKey: year,
    prefix,
  });
  return (n as { formatted: string }).formatted;
}

/** Pool tanpa riwayat biaya (`last_cost_ledger_id IS NULL` atau belum ada baris). */
export async function poolsWithoutCostHistory(
  tx: PoolClient,
  scope: CompanyScope,
  warehouseId: string,
  skuIds: readonly string[],
): Promise<Set<string>> {
  const ids = [...new Set(skuIds)];
  if (ids.length === 0) return new Set();
  const { rows } = await tx.query<{ sku_id: string }>(
    `SELECT s.id AS sku_id
       FROM unnest($3::uuid[]) AS s(id)
       LEFT JOIN inventory_cost_balances c
         ON c.company_id = $1 AND c.warehouse_id = $2 AND c.sku_id = s.id
      WHERE c.last_cost_ledger_id IS NULL`,
    [scope.companyId, warehouseId, ids],
  );
  return new Set(rows.map((r) => r.sku_id));
}

export async function skuLabels(tx: PoolClient, skuIds: readonly string[]) {
  return skuLabelsForInventory(tx, skuIds);
}

export interface WarehouseLabel {
  readonly code: string;
  readonly name: string;
  /** Fisik dan aktif: boleh menjadi tujuan penerimaan. */
  readonly receivable: boolean;
}

/** Gudang company konteks untuk modul lain (architecture 7.4); id tidak dikenal tidak ada. */
export async function describeWarehouses(
  tx: PoolClient,
  scope: CompanyScope,
  ids: readonly string[],
): Promise<Map<string, WarehouseLabel>> {
  const { rows } = await tx.query<{ id: string; code: string; name: string; ok: boolean }>(
    `SELECT id, code, name, warehouse_type = 'PHYSICAL' AND status = 'ACTIVE' AS ok
       FROM warehouses WHERE company_id = $1 AND id = ANY($2::uuid[])`,
    [scope.companyId, [...new Set(ids)]],
  );
  return new Map(rows.map((r) => [r.id, { code: r.code, name: r.name, receivable: r.ok }]));
}

/** Ada adjustment masuk di pool yang sama setelah posting ini (peringatan pembalikan, `13` §5.3). */
export async function hasInboundAdjustmentSince(
  tx: PoolClient,
  scope: CompanyScope,
  postingId: string,
): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT 1 FROM inventory_cost_ledger o
       JOIN inventory_cost_ledger c
         ON c.company_id = o.company_id AND c.warehouse_id = o.warehouse_id
        AND c.sku_id = o.sku_id AND c.id > o.id AND c.quantity_delta > 0
        AND c.transaction_type IN ('ADJUSTMENT', 'STOCK_COUNT')
      WHERE o.company_id = $1 AND o.inventory_posting_id = $2 LIMIT 1`,
    [scope.companyId, postingId],
  );
  return rows.length > 0;
}

/** Nomor jurnal per purpose posting (link GL milik inventory; nomor dari Accounting). */
export async function postingJournals(
  tx: PoolClient,
  scope: CompanyScope,
  postingId: string | null,
): Promise<
  { postingPurpose: string; journalEntryId: string | null; journalNumber: string | null }[]
> {
  if (postingId === null) return [];
  const { rows } = await tx.query<{ posting_purpose: string; journal_entry_id: string | null }>(
    `SELECT posting_purpose, journal_entry_id FROM inventory_posting_gl_links
      WHERE inventory_posting_id = $1 AND company_id = $2 ORDER BY posting_purpose`,
    [postingId, scope.companyId],
  );
  const numbers = await journalNumbersOf(
    tx,
    scope.companyId,
    rows.map((r) => r.journal_entry_id).filter((v): v is string => v !== null),
  );
  return rows.map((r) => ({
    postingPurpose: r.posting_purpose,
    journalEntryId: r.journal_entry_id,
    journalNumber: r.journal_entry_id === null ? null : (numbers.get(r.journal_entry_id) ?? null),
  }));
}

/** Nilai per baris dari movement posting (`sku|location` → valueDelta). */
export async function movementValues(
  tx: PoolClient,
  scope: CompanyScope,
  postingId: string | null,
): Promise<Map<string, string>> {
  if (postingId === null) return new Map();
  const { rows } = await tx.query<{ sku_id: string; location_id: string; value_delta: string }>(
    `SELECT m.sku_id, m.location_id, sum(c.value_delta)::text AS value_delta
       FROM inventory_movements m
       JOIN inventory_cost_ledger c
         ON c.inventory_movement_id = m.id AND c.company_id = m.company_id
      WHERE m.inventory_posting_id = $1 AND m.company_id = $2
      GROUP BY m.sku_id, m.location_id`,
    [postingId, scope.companyId],
  );
  return new Map(
    rows.map((r) => [`${r.sku_id}|${r.location_id}`, normalizeDecimal(r.value_delta, 4) ?? '0']),
  );
}

/** Read di bawah konteks + RLS; error dipetakan seperti jalur read lain. */
export async function runDocumentRead<T>(
  call: DomainCall,
  fn: (tx: PoolClient, scope: CompanyScope) => Promise<T>,
): Promise<T> {
  const scope = requireCompanyScope(call.ctx);
  try {
    return await withResolvedContext(call.pool, call.ctx, (tx) => fn(tx, scope));
  } catch (error) {
    if (error instanceof AppError) throw error;
    return mapDatabaseError(error, scope.correlationId);
  }
}

export type { Page } from './read.js';

export function pageArgs(
  errors: FieldErrors,
  input: { cursor?: unknown; limit?: unknown },
): { cursor: string | null; limit: number } {
  let limit = 50;
  if (input.limit !== undefined && input.limit !== null) {
    if (
      typeof input.limit !== 'number' ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 100
    ) {
      errors.add('limit', 'Bilangan bulat 1–100');
    } else limit = input.limit;
  }
  let cursor: string | null = null;
  if (input.cursor !== undefined && input.cursor !== null) {
    if (typeof input.cursor !== 'string' || !isUuid(input.cursor))
      errors.add('cursor', 'Cursor tidak sah');
    else cursor = input.cursor.toLowerCase();
  }
  return { cursor, limit };
}

/** Nomor adjustment dan opname untuk label audit (`16` §3.2); konteks company, tanpa permission. */
export async function inventoryDocumentNumbers(
  tx: PoolClient,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; number: string }>(
    `SELECT id, adjustment_number AS number FROM inventory_adjustments WHERE id = ANY($1::uuid[])
     UNION ALL
     SELECT id, count_number FROM stock_counts WHERE id = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(rows.map((r) => [r.id, r.number]));
}
