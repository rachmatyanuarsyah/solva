/**
 * Laporan pembelian — kontrak R1a `13` §8 (3.1.13.1, DEF-R1A-111). Total setiap laporan = saldo GL
 * akun kontrolnya. Subledger `GRNI` di R1a = nilai penerimaan `POSTED` ditambah GRNI saldo awal
 * (`14` §6); bill barang yang menutupnya baru ada di R1b.
 */
import type { PoolClient } from 'pg';
import { AppError, isUuid } from '@solva/shared';
import { MAX_EXPORT_ROWS, csv, raw, text } from '../accounting/csv.js';
import { FieldErrors, requirePermission, runQuery } from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import { companyToday, pageArgs } from '../inventory/doc-common.js';
import { openPassThroughRows, orderPassThroughTotal } from '../order/courier-billing.js';
import type { OpenPassThroughRow } from '../order/courier-billing.js';
import { READ, audit, checkDate } from './common.js';

export interface OpenGrniRow {
  readonly goodsReceiptId: string;
  readonly receiptNumber: string;
  readonly poNumber: string;
  readonly supplierName: string;
  readonly documentDate: string;
  readonly ageDays: number;
  readonly value: string;
  /** Dari saldo awal: `receiptNumber` = referensi lama dan `poNumber` kosong. */
  readonly opening: boolean;
}

export interface OpenGrniReport {
  readonly items: readonly OpenGrniRow[];
  readonly nextCursor: string | null;
  /** Seluruh laporan, bukan halaman ini. */
  readonly total: string;
}

interface Cursor {
  readonly date: string;
  readonly id: string;
}

const encode = (c: Cursor): string => Buffer.from(`${c.date}|${c.id}`).toString('base64url');

function decode(raw: unknown): Cursor | null {
  if (typeof raw !== 'string' || raw.length > 100) return null;
  const [date, id, ...rest] = Buffer.from(raw, 'base64url').toString('utf8').split('|');
  if (date === undefined || id === undefined || rest.length > 0 || !isUuid(id)) return null;
  return checkDate(new FieldErrors(), 'cursor', date) === null ? null : { date, id };
}

async function readOpen(
  tx: PoolClient,
  scope: CompanyScope,
  cursor: Cursor | null,
  limit: number,
): Promise<OpenGrniRow[]> {
  const { rows } = await tx.query<{
    id: string;
    receipt_number: string;
    po_number: string;
    supplier_name: string;
    document_date: string;
    age_days: number;
    total_value: string;
    opening: boolean;
  }>(
    `SELECT g.id, g.receipt_number, g.po_number, s.name AS supplier_name,
            to_char(g.document_date, 'YYYY-MM-DD') AS document_date,
            $5::date - g.document_date AS age_days, g.total_value::text, g.opening
       FROM (
         SELECT r.id, r.receipt_number, o.po_number, o.supplier_id, r.document_date, r.total_value,
                false AS opening
           FROM goods_receipts r
           JOIN purchase_orders o ON o.tenant_id = r.tenant_id AND o.company_id = r.company_id
                                 AND o.id = r.purchase_order_id
          WHERE r.tenant_id = $1 AND r.company_id = $2 AND r.status = 'POSTED' AND r.total_value > 0
         UNION ALL
         SELECT id, reference, '', supplier_id, document_date, value, true
           FROM opening_grni_items
          WHERE tenant_id = $1 AND company_id = $2 AND reversed_at IS NULL
       ) g
       JOIN suppliers s ON s.tenant_id = $1 AND s.company_id = $2 AND s.id = g.supplier_id
      WHERE $3::uuid IS NULL OR (g.document_date, g.id) > ($6::date, $3::uuid)
      ORDER BY g.document_date, g.id LIMIT $4`,
    [
      scope.tenantId,
      scope.companyId,
      cursor?.id ?? null,
      limit,
      await companyToday(tx, scope),
      cursor?.date ?? null,
    ],
  );
  return rows.map((r) => ({
    goodsReceiptId: r.id,
    receiptNumber: r.receipt_number,
    poNumber: r.po_number,
    supplierName: r.supplier_name,
    documentDate: r.document_date,
    ageDays: r.age_days,
    value: r.total_value,
    opening: r.opening,
  }));
}

type Tenancy = Pick<CompanyScope, 'tenantId' | 'companyId'>;

/** Seluruh GRNI terbuka = saldo GL `GRNI` (`13` §8). */
export async function openGrniTotal(tx: PoolClient, scope: Tenancy): Promise<string> {
  const { rows } = await tx.query<{ total: string }>(
    `SELECT (
        (SELECT coalesce(sum(total_value), 0) FROM goods_receipts
          WHERE tenant_id = $1 AND company_id = $2 AND status = 'POSTED')
      + (SELECT coalesce(sum(value), 0) FROM opening_grni_items
          WHERE tenant_id = $1 AND company_id = $2 AND reversed_at IS NULL)
      )::numeric(19, 4)::text AS total`,
    [scope.tenantId, scope.companyId],
  );
  return (rows[0] as { total: string }).total;
}

/** Seluruh utang terbuka = saldo GL `ACCOUNTS_PAYABLE` (`13` §8). */
export async function openPayablesTotal(tx: PoolClient, scope: Tenancy): Promise<string> {
  const { rows } = await tx.query<{ total: string }>(
    `SELECT coalesce(sum(total - amount_paid), 0)::numeric(19, 4)::text AS total
       FROM supplier_bills
      WHERE tenant_id = $1 AND company_id = $2 AND status IN ('POSTED', 'PARTIALLY_PAID')`,
    [scope.tenantId, scope.companyId],
  );
  return (rows[0] as { total: string }).total;
}

/** `purchasing.report.openGrni` — penerimaan terlama dulu. */
export function openGrniReport(
  call: DomainCall,
  input: { readonly cursor?: unknown; readonly limit?: unknown } = {},
): Promise<OpenGrniReport> {
  let limit = 50;
  const cursor = input.cursor === undefined || input.cursor === null ? null : decode(input.cursor);
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const rows = await readOpen(tx, scope, cursor, limit + 1);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      const total = await openGrniTotal(tx, scope);
      return {
        items,
        nextCursor:
          rows.length > limit && last !== undefined
            ? encode({ date: last.documentDate, id: last.goodsReceiptId })
            : null,
        total,
      };
    },
    (errors) => {
      limit = pageArgs(errors, { limit: input.limit }).limit;
      if (input.cursor !== undefined && input.cursor !== null && cursor === null)
        errors.add('cursor', 'Cursor tidak sah');
    },
  );
}

export interface PurchasingExport {
  readonly filename: string;
  readonly contentType: 'text/csv';
  readonly rowCount: number;
  readonly content: string;
}

type Sheet = {
  readonly header: readonly string[];
  readonly rows: readonly string[][];
};

/** CSV laporan: juga butuh `accounting.export.create`, dibatasi `MAX_EXPORT_ROWS`, diaudit. */
function exportReport(
  call: DomainCall,
  report: 'OPEN_GRNI' | 'OPEN_PAYABLES' | 'OPEN_PASS_THROUGH',
  file: string,
  read: (tx: PoolClient, scope: CompanyScope, limit: number) => Promise<Sheet>,
): Promise<PurchasingExport> {
  return runQuery(call, READ, async (tx, scope) => {
    requirePermission(call.ctx, 'accounting.export.create');
    const { header, rows } = await read(tx, scope, MAX_EXPORT_ROWS + 1);
    if (rows.length > MAX_EXPORT_ROWS) {
      throw new AppError('VALIDATION_FAILED', 'Laporan terlalu besar', scope.correlationId, {
        reason: 'EXPORT_TOO_LARGE',
        maxRows: MAX_EXPORT_ROWS,
      });
    }
    await audit(tx, scope, 'report.exported', { type: 'company', id: scope.companyId }, null, {
      report,
      rowCount: rows.length,
    });
    return {
      filename: `${file}_${await companyToday(tx, scope)}.csv`,
      contentType: 'text/csv' as const,
      rowCount: rows.length,
      content: csv(header, rows),
    };
  });
}

/** `purchasing.report.exportOpenGrni`. */
export const exportOpenGrni = (call: DomainCall): Promise<PurchasingExport> =>
  exportReport(call, 'OPEN_GRNI', 'grni-terbuka', async (tx, scope, limit) => ({
    header: ['nomor_penerimaan', 'nomor_po', 'supplier', 'tanggal', 'umur_hari', 'nilai'],
    rows: (await readOpen(tx, scope, null, limit)).map((r) => [
      text(r.receiptNumber),
      text(r.poNumber),
      text(r.supplierName),
      raw(r.documentDate),
      raw(r.ageDays),
      raw(r.value),
    ]),
  }));

// ---------------------------------------------------------------------------
// Utang terbuka
// ---------------------------------------------------------------------------

export interface OpenPayableRow {
  readonly supplierBillId: string;
  readonly billNumber: string;
  readonly supplierName: string;
  readonly billDate: string;
  readonly dueDate: string;
  /** > 0 bila sudah lewat jatuh tempo. */
  readonly daysOverdue: number;
  readonly total: string;
  readonly remaining: string;
  /** Dari saldo awal (`14` §6). */
  readonly opening: boolean;
}

export interface OpenPayablesReport {
  readonly items: readonly OpenPayableRow[];
  readonly nextCursor: string | null;
  /** Seluruh laporan, bukan halaman ini. */
  readonly total: string;
}

async function readPayables(
  tx: PoolClient,
  scope: CompanyScope,
  cursor: Cursor | null,
  limit: number,
): Promise<OpenPayableRow[]> {
  const { rows } = await tx.query<{
    id: string;
    bill_number: string;
    supplier_name: string;
    bill_date: string;
    due_date: string;
    overdue: number;
    total: string;
    remaining: string;
    opening: boolean;
  }>(
    `SELECT b.id, b.bill_number, s.name AS supplier_name,
            to_char(b.bill_date, 'YYYY-MM-DD') AS bill_date,
            to_char(b.due_date, 'YYYY-MM-DD') AS due_date,
            greatest($5::date - b.due_date, 0) AS overdue, b.total::text,
            (b.total - b.amount_paid)::text AS remaining, b.bill_type = 'OPENING' AS opening
       FROM supplier_bills b
       JOIN suppliers s ON s.tenant_id = b.tenant_id AND s.company_id = b.company_id
                       AND s.id = b.supplier_id
      WHERE b.tenant_id = $1 AND b.company_id = $2 AND b.status IN ('POSTED', 'PARTIALLY_PAID')
        AND ($3::uuid IS NULL OR (b.due_date, b.id) > ($6::date, $3::uuid))
      ORDER BY b.due_date, b.id LIMIT $4`,
    [
      scope.tenantId,
      scope.companyId,
      cursor?.id ?? null,
      limit,
      await companyToday(tx, scope),
      cursor?.date ?? null,
    ],
  );
  return rows.map((r) => ({
    supplierBillId: r.id,
    billNumber: r.bill_number,
    supplierName: r.supplier_name,
    billDate: r.bill_date,
    dueDate: r.due_date,
    daysOverdue: r.overdue,
    total: r.total,
    remaining: r.remaining,
    opening: r.opening,
  }));
}

/** `purchasing.report.openPayables` — jatuh tempo terdekat dulu. */
export function openPayablesReport(
  call: DomainCall,
  input: { readonly cursor?: unknown; readonly limit?: unknown } = {},
): Promise<OpenPayablesReport> {
  let limit = 50;
  const cursor = input.cursor === undefined || input.cursor === null ? null : decode(input.cursor);
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const rows = await readPayables(tx, scope, cursor, limit + 1);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      const total = await openPayablesTotal(tx, scope);
      return {
        items,
        nextCursor:
          rows.length > limit && last !== undefined
            ? encode({ date: last.dueDate, id: last.supplierBillId })
            : null,
        total,
      };
    },
    (errors) => {
      limit = pageArgs(errors, { limit: input.limit }).limit;
      if (input.cursor !== undefined && input.cursor !== null && cursor === null)
        errors.add('cursor', 'Cursor tidak sah');
    },
  );
}

/** `purchasing.report.exportOpenPayables`. */
export const exportOpenPayables = (call: DomainCall): Promise<PurchasingExport> =>
  exportReport(call, 'OPEN_PAYABLES', 'utang-terbuka', async (tx, scope, limit) => ({
    header: ['nomor_tagihan', 'supplier', 'tanggal', 'jatuh_tempo', 'lewat_hari', 'total', 'sisa'],
    rows: (await readPayables(tx, scope, null, limit)).map((r) => [
      text(r.billNumber),
      text(r.supplierName),
      raw(r.billDate),
      raw(r.dueDate),
      raw(r.daysOverdue),
      raw(r.total),
      raw(r.remaining),
    ]),
  }));

// ---------------------------------------------------------------------------
// Titipan terbuka
// ---------------------------------------------------------------------------

export interface OpenPassThroughReport {
  readonly items: readonly (OpenPassThroughRow & { readonly ageDays: number })[];
  readonly nextCursor: string | null;
  /** Seluruh laporan, bukan halaman ini. */
  readonly total: string;
}

const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** `purchasing.report.openPassThrough` — order terlama dulu. */
export function openPassThroughReport(
  call: DomainCall,
  input: { readonly cursor?: unknown; readonly limit?: unknown } = {},
): Promise<OpenPassThroughReport> {
  let page = { cursor: null as string | null, limit: 50 };
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const today = await companyToday(tx, scope);
      const rows = await openPassThroughRows(tx, scope, {
        after: page.cursor,
        limit: page.limit + 1,
      });
      const items = rows
        .slice(0, page.limit)
        .map((r) => ({ ...r, ageDays: daysBetween(r.collectedOn, today) }));
      return {
        items,
        nextCursor: rows.length > page.limit ? (items.at(-1)?.orderId ?? null) : null,
        total: await orderPassThroughTotal(tx, scope),
      };
    },
    (errors) => {
      page = pageArgs(errors, input);
    },
  );
}

const EXPORT_PAGE = 1000;

/** `purchasing.report.exportOpenPassThrough` — tanpa data pribadi customer. */
export const exportOpenPassThrough = (call: DomainCall): Promise<PurchasingExport> =>
  exportReport(call, 'OPEN_PASS_THROUGH', 'titipan-terbuka', async (tx, scope, limit) => {
    const today = await companyToday(tx, scope);
    const rows: string[][] = [];
    let after: string | null = null;
    while (rows.length < limit) {
      const page: OpenPassThroughRow[] = await openPassThroughRows(tx, scope, {
        after,
        limit: EXPORT_PAGE,
      });
      for (const r of page)
        rows.push([
          text(r.orderNumber),
          raw(r.collectedOn),
          raw(daysBetween(r.collectedOn, today)),
          raw(r.collected),
          raw(r.used),
          raw(r.balance),
          text(r.waitingFor.join(' ')),
        ]);
      if (page.length < EXPORT_PAGE) break;
      after = page.at(-1)?.orderId ?? null;
    }
    return {
      header: [
        'nomor_order',
        'diterima_pada',
        'umur_hari',
        'diterima',
        'terpakai',
        'saldo',
        'menunggu',
      ],
      rows,
    };
  });
