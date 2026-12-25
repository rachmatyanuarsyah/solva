/**
 * Laporan GRNI terbuka — kontrak R1a `13` §8 (3.1.13.1, DEF-R1A-111). Subledger `GRNI` di R1a =
 * nilai penerimaan `POSTED`; bill barang yang menutupnya baru ada di R1b.
 */
import type { PoolClient } from 'pg';
import { AppError } from '@solva/shared';
import { MAX_EXPORT_ROWS, csv, raw, text } from '../accounting/csv.js';
import { requirePermission, runQuery } from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import { companyToday, pageArgs } from '../inventory/doc-common.js';
import { READ, audit } from './common.js';

export interface OpenGrniRow {
  readonly goodsReceiptId: string;
  readonly receiptNumber: string;
  readonly poNumber: string;
  readonly supplierName: string;
  readonly documentDate: string;
  readonly ageDays: number;
  readonly value: string;
}

export interface OpenGrniReport {
  readonly items: readonly OpenGrniRow[];
  readonly nextCursor: string | null;
  /** Seluruh laporan, bukan halaman ini. */
  readonly total: string;
}

async function readOpen(
  tx: PoolClient,
  scope: CompanyScope,
  cursor: string | null,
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
  }>(
    `SELECT g.id, g.receipt_number, o.po_number, s.name AS supplier_name,
            to_char(g.document_date, 'YYYY-MM-DD') AS document_date,
            $5::date - g.document_date AS age_days, g.total_value::text
       FROM goods_receipts g
       JOIN purchase_orders o ON o.tenant_id = g.tenant_id AND o.company_id = g.company_id
                             AND o.id = g.purchase_order_id
       JOIN suppliers s ON s.tenant_id = o.tenant_id AND s.company_id = o.company_id
                       AND s.id = o.supplier_id
      WHERE g.tenant_id = $1 AND g.company_id = $2 AND g.status = 'POSTED' AND g.total_value > 0
        AND ($3::uuid IS NULL OR g.id > $3)
      ORDER BY g.id LIMIT $4`,
    [scope.tenantId, scope.companyId, cursor, limit, await companyToday(tx, scope)],
  );
  return rows.map((r) => ({
    goodsReceiptId: r.id,
    receiptNumber: r.receipt_number,
    poNumber: r.po_number,
    supplierName: r.supplier_name,
    documentDate: r.document_date,
    ageDays: r.age_days,
    value: r.total_value,
  }));
}

/** `purchasing.report.openGrni` — penerimaan terlama dulu. */
export function openGrniReport(
  call: DomainCall,
  input: { readonly cursor?: unknown; readonly limit?: unknown } = {},
): Promise<OpenGrniReport> {
  let page = { cursor: null as string | null, limit: 50 };
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const rows = await readOpen(tx, scope, page.cursor, page.limit + 1);
      const items = rows.slice(0, page.limit);
      const { rows: sum } = await tx.query<{ total: string }>(
        `SELECT coalesce(sum(total_value), 0)::numeric(19, 4)::text AS total FROM goods_receipts
          WHERE tenant_id = $1 AND company_id = $2 AND status = 'POSTED'`,
        [scope.tenantId, scope.companyId],
      );
      return {
        items,
        nextCursor: rows.length > page.limit ? (items.at(-1)?.goodsReceiptId ?? null) : null,
        total: (sum[0] as { total: string }).total,
      };
    },
    (errors) => {
      page = pageArgs(errors, input);
    },
  );
}

export interface PurchasingExport {
  readonly filename: string;
  readonly contentType: 'text/csv';
  readonly rowCount: number;
  readonly content: string;
}

/** `purchasing.report.exportOpenGrni` — CSV; juga butuh `accounting.export.create`, diaudit. */
export function exportOpenGrni(call: DomainCall): Promise<PurchasingExport> {
  return runQuery(call, READ, async (tx, scope) => {
    requirePermission(call.ctx, 'accounting.export.create');
    const rows = await readOpen(tx, scope, null, MAX_EXPORT_ROWS + 1);
    if (rows.length > MAX_EXPORT_ROWS) {
      throw new AppError('VALIDATION_FAILED', 'Laporan terlalu besar', scope.correlationId, {
        reason: 'EXPORT_TOO_LARGE',
        maxRows: MAX_EXPORT_ROWS,
      });
    }
    const today = await companyToday(tx, scope);
    await audit(tx, scope, 'report.exported', { type: 'company', id: scope.companyId }, null, {
      report: 'OPEN_GRNI',
      rowCount: rows.length,
    });
    return {
      filename: `grni-terbuka_${today}.csv`,
      contentType: 'text/csv' as const,
      rowCount: rows.length,
      content: csv(
        ['nomor_penerimaan', 'nomor_po', 'supplier', 'tanggal', 'umur_hari', 'nilai'],
        rows.map((r) => [
          text(r.receiptNumber),
          text(r.poNumber),
          text(r.supplierName),
          raw(r.documentDate),
          raw(r.ageDays),
          raw(r.value),
        ]),
      ),
    };
  });
}
