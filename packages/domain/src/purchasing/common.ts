/**
 * Bagian bersama modul Pembelian — kontrak R1a `13` (S8a). Purchasing memanggil Catalog,
 * Inventory, dan Accounting lewat layanannya; tidak ada query ke tabel modul lain (§1).
 */
import type { PoolClient } from 'pg';
import { AppError, forbidden } from '@solva/shared';
import { writeAudit } from '../audit/audit.js';
import type { AuditSnapshot } from '../audit/audit.js';
import type { AuditAction } from '../audit/audit.js';
import type { CompanyScope, FieldErrors, PendingEvent } from '../catalog/mutation.js';
import type { RequestContext } from '../context/resolve.js';
import { VALUE_SCALE, formatScaled, parseScaled } from '../inventory/decimal.js';
import { DATE_RE, mapDocumentError } from '../inventory/doc-common.js';

export const READ = 'purchasing.read';
export const PO_MANAGE = 'purchasing.po.manage';
export const PO_APPROVE = 'purchasing.po.approve';
export const RECEIPT_POST = 'purchasing.receipt.post';
export const BILL_MANAGE = 'purchasing.bill.manage';
export const PAYMENT_RECORD = 'purchasing.payment.record';
export const MAX_LINES = 200;

export const companyWide = (ctx: RequestContext, key: string): boolean =>
  ctx.permissions.has(`${key}@TENANT`) || ctx.permissions.has(`${key}@COMPANY`);

/** Salah satu permission pada scope company ke atas. */
export function requireAnyPermission(
  ctx: RequestContext,
  keys: readonly string[],
  correlationId: string,
): void {
  if (!keys.some((k) => companyWide(ctx, k)))
    throw forbidden(correlationId, 'Tidak berhak melakukan tindakan ini');
}

const CONFLICTS: Readonly<Record<string, readonly [message: string, reason: string]>> = {
  suppliers_name_uq: ['Nama supplier sudah dipakai', 'SUPPLIER_NAME_TAKEN'],
  supplier_bills_number_uq: ['Nomor tagihan supplier ini sudah ada', 'BILL_NUMBER_TAKEN'],
  shipment_charges_main_uq: ['Pengiriman sudah ditagih', 'SHIPMENT_ALREADY_BILLED'],
};
const STATE_GUARDS = new Set([
  'purchase_orders_guard',
  'purchase_order_lines_guard',
  'goods_receipts_guard',
  'purchase_order_received_consistent',
  'goods_receipt_lines_total',
  'supplier_bills_guard',
  'supplier_bill_lines_guard',
  'supplier_payments_guard',
  'supplier_bill_paid_consistent',
  'shipment_charges_match_bill',
]);

export function mapPurchasingError(error: unknown, correlationId: string): never {
  const constraint = (error as { constraint?: string }).constraint;
  const conflict = constraint === undefined ? undefined : CONFLICTS[constraint];
  if (conflict !== undefined)
    throw new AppError('CONFLICT', conflict[0], correlationId, { reason: conflict[1] });
  if (constraint !== undefined && STATE_GUARDS.has(constraint)) {
    throw new AppError(
      'INVALID_STATE_TRANSITION',
      'Perubahan tidak diizinkan pada status dokumen saat ini',
      correlationId,
    );
  }
  return mapDocumentError(error, correlationId);
}

export function assertFresh(
  updatedAt: Date,
  expected: string,
  reason:
    'STALE_SUPPLIER' | 'STALE_PURCHASE_ORDER' | 'STALE_RECEIPT' | 'STALE_BILL' | 'STALE_PAYMENT',
  correlationId: string,
): void {
  if (updatedAt.toISOString() !== new Date(expected).toISOString()) {
    throw new AppError('CONFLICT', 'Data sudah diubah pengguna lain; muat ulang', correlationId, {
      reason,
    });
  }
}

/** Qty × konversi tidak tepat 6 desimal (`13` §3.2). */
export const QUANTITY_PRECISION = 'QUANTITY_PRECISION';

const CONTROL_RE = /\p{Cc}/u;

/** Teks satu baris; kosong → `null` (galat bila `required`). */
export function checkText(
  errors: FieldErrors,
  field: string,
  value: unknown,
  opts: { readonly min?: number; readonly max: number; readonly required?: boolean },
): string | null {
  const min = opts.min ?? 1;
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    if (opts.required === true) errors.add(field, 'Wajib diisi');
    return null;
  }
  const text = typeof value === 'string' ? value.trim().replace(/ +/g, ' ') : '';
  const length = [...text].length;
  if (length < min || length > opts.max || CONTROL_RE.test(text)) {
    errors.add(field, `${String(min)}–${String(opts.max)} karakter`);
    return null;
  }
  return text;
}

/** Tanggal kalender `YYYY-MM-DD` yang benar-benar ada. */
export function checkDate(errors: FieldErrors, field: string, value: unknown): string | null {
  if (typeof value === 'string' && DATE_RE.test(value)) {
    const at = new Date(`${value}T00:00:00Z`);
    if (!Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value) return value;
  }
  errors.add(field, 'Tanggal YYYY-MM-DD');
  return null;
}

export const v4 = (t: string): bigint => parseScaled(t, VALUE_SCALE) ?? 0n;
export const money = (n: bigint): string => formatScaled(n, VALUE_SCALE);

/** Uang > 0, maksimal 4 desimal, dalam batas `NUMERIC(19,4)` termasuk jumlah 200 baris. */
export function checkAmount(errors: FieldErrors, field: string, value: unknown): bigint | null {
  const n = typeof value === 'string' ? parseScaled(value, VALUE_SCALE) : null;
  if (n === null || n <= 0n || n >= 10n ** 17n) {
    errors.add(field, 'Desimal > 0, maksimal 4 angka di belakang koma');
    return null;
  }
  return n;
}

/** Audit tanpa teks bebas dan tanpa nomor rekening (`13` §4). */
export function audit(
  tx: PoolClient,
  scope: CompanyScope,
  action: AuditAction,
  resource: { readonly type: string; readonly id: string },
  before: AuditSnapshot | null,
  after: AuditSnapshot | null,
): Promise<void> {
  return writeAudit(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    actorType: 'USER',
    actorId: scope.userId,
    action,
    resourceType: resource.type,
    resourceId: resource.id,
    before,
    after,
    correlationId: scope.correlationId,
  });
}

export const event = (
  eventName: string,
  aggregateType: string,
  aggregateId: string,
  payload: Readonly<Record<string, unknown>>,
): PendingEvent => ({ eventName, aggregateType, aggregateId, payload });

/** Nomor PO, penerimaan, dan tagihan (juga di balik pembayarannya) untuk label audit (`16` §3.2); konteks company. */
export async function purchasingDocumentNumbers(
  tx: PoolClient,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; number: string }>(
    `SELECT id, po_number AS number FROM purchase_orders WHERE id = ANY($1::uuid[])
     UNION ALL
     SELECT id, receipt_number FROM goods_receipts WHERE id = ANY($1::uuid[])
     UNION ALL
     SELECT id, bill_number FROM supplier_bills WHERE id = ANY($1::uuid[])
     UNION ALL
     SELECT p.id, b.bill_number FROM supplier_payments p
       JOIN supplier_bills b ON b.id = p.supplier_bill_id WHERE p.id = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(rows.map((r) => [r.id, r.number]));
}
