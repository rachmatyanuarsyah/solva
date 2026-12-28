/**
 * Valuasi persediaan saat ini — kontrak R1a `15` §6.2 (3.1.15.8, DEF-R1A-124). Per gudang dan SKU
 * yang stok atau nilainya ≠ 0; totalnya = saldo GL persediaan.
 */
import type { PoolClient } from 'pg';
import { isUuid } from '@solva/shared';
import { raw, text } from '../accounting/csv.js';
import { exportReport } from '../accounting/report-export.js';
import type { ReportExport } from '../accounting/report-export.js';
import { skuLabelsForInventory } from '../catalog/inventory-lock.js';
import { runQuery } from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import { COST_READ, pageArgs } from './doc-common.js';

export interface ValuationRow {
  readonly warehouseId: string;
  readonly warehouseCode: string;
  readonly warehouseName: string;
  readonly skuId: string;
  readonly skuCode: string;
  readonly skuName: string;
  readonly quantity: string;
  readonly averageCost: string;
  readonly value: string;
}

export interface ValuationReport {
  readonly items: readonly ValuationRow[];
  readonly nextCursor: string | null;
  /** Seluruh laporan, bukan halaman ini. */
  readonly warehouses: readonly {
    readonly warehouseId: string;
    readonly code: string;
    readonly name: string;
    readonly value: string;
  }[];
  readonly total: string;
}

interface Position {
  readonly warehouseId: string;
  readonly skuId: string;
}

const FROM = `
  FROM inventory_balances b
  LEFT JOIN inventory_cost_balances c
    ON c.tenant_id = b.tenant_id AND c.company_id = b.company_id
   AND c.warehouse_id = b.warehouse_id AND c.sku_id = b.sku_id
  JOIN warehouses w ON w.tenant_id = b.tenant_id AND w.company_id = b.company_id
                   AND w.id = b.warehouse_id
 WHERE b.tenant_id = $1 AND b.company_id = $2
   AND (b.quantity_on_hand <> 0 OR coalesce(c.inventory_value, 0) <> 0)`;

async function readRows(
  tx: PoolClient,
  scope: CompanyScope,
  after: Position | null,
  limit: number,
): Promise<ValuationRow[]> {
  const { rows } = await tx.query<{
    warehouse_id: string;
    code: string;
    name: string;
    sku_id: string;
    quantity: string;
    average_cost: string;
    value: string;
  }>(
    `SELECT b.warehouse_id, w.code, w.name, b.sku_id, b.quantity_on_hand::text AS quantity,
            coalesce(c.average_cost, 0)::numeric(24, 8)::text AS average_cost,
            coalesce(c.inventory_value, 0)::numeric(19, 4)::text AS value
       ${FROM} AND ($3::uuid IS NULL OR (b.warehouse_id, b.sku_id) > ($3::uuid, $4::uuid))
      ORDER BY b.warehouse_id, b.sku_id LIMIT $5`,
    [scope.tenantId, scope.companyId, after?.warehouseId ?? null, after?.skuId ?? null, limit],
  );
  const skus = await skuLabelsForInventory(
    tx,
    rows.map((r) => r.sku_id),
  );
  return rows.map((r) => ({
    warehouseId: r.warehouse_id,
    warehouseCode: r.code,
    warehouseName: r.name,
    skuId: r.sku_id,
    skuCode: skus.get(r.sku_id)?.skuCode ?? '',
    skuName: skus.get(r.sku_id)?.name ?? '',
    quantity: r.quantity,
    averageCost: r.average_cost,
    value: r.value,
  }));
}

function decode(value: unknown): Position | null {
  if (typeof value !== 'string' || value.length > 200) return null;
  const [warehouseId = '', skuId = '', ...rest] = Buffer.from(value, 'base64url')
    .toString('utf8')
    .split('|');
  return isUuid(warehouseId) && isUuid(skuId) && rest.length === 0 ? { warehouseId, skuId } : null;
}

/** `inventory.report.valuation` — urut gudang lalu SKU. */
export function inventoryValuation(
  call: DomainCall,
  input: { readonly cursor?: unknown; readonly limit?: unknown } = {},
): Promise<ValuationReport> {
  let limit = 50;
  const given = input.cursor !== undefined && input.cursor !== null;
  const after = given ? decode(input.cursor) : null;
  return runQuery(
    call,
    COST_READ,
    async (tx, scope) => {
      const rows = await readRows(tx, scope, after, limit + 1);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      const { rows: sums } = await tx.query<{
        warehouse_id: string | null;
        code: string | null;
        name: string | null;
        value: string;
      }>(
        `SELECT b.warehouse_id, w.code, w.name,
                coalesce(sum(c.inventory_value), 0)::numeric(19, 4)::text AS value
           ${FROM} GROUP BY GROUPING SETS ((b.warehouse_id, w.code, w.name), ())
          ORDER BY w.code NULLS LAST`,
        [scope.tenantId, scope.companyId],
      );
      return {
        items,
        nextCursor:
          rows.length > limit && last !== undefined
            ? Buffer.from(`${last.warehouseId}|${last.skuId}`).toString('base64url')
            : null,
        warehouses: sums.flatMap((s) =>
          s.warehouse_id === null
            ? []
            : [
                {
                  warehouseId: s.warehouse_id,
                  code: s.code ?? '',
                  name: s.name ?? '',
                  value: s.value,
                },
              ],
        ),
        total: sums.find((s) => s.warehouse_id === null)?.value ?? '0.0000',
      };
    },
    (errors) => {
      limit = pageArgs(errors, { limit: input.limit }).limit;
      if (given && after === null) errors.add('cursor', 'Cursor tidak sah');
    },
    'snapshot',
  );
}

/** `inventory.report.exportValuation`. */
export const exportValuation = (call: DomainCall): Promise<ReportExport> =>
  exportReport(call, COST_READ, 'VALUATION', 'valuasi-persediaan', async (tx, scope, limit) => ({
    header: ['kode_gudang', 'gudang', 'kode_sku', 'nama_sku', 'qty', 'average_cost', 'nilai'],
    rows: (await readRows(tx, scope, null, limit)).map((r) => [
      text(r.warehouseCode),
      text(r.warehouseName),
      text(r.skuCode),
      text(r.skuName),
      raw(r.quantity),
      raw(r.averageCost),
      raw(r.value),
    ]),
  }));
