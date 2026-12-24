/**
 * Cost snapshot `ACTUAL` handover (Costing) — kontrak R1a `11` §2.5, 3.1.14.7 (FR-108).
 *
 * Append-only; `issue_value` = nilai absolut movement apa adanya (COGS), `unit_cost` hanya
 * informasi. Dipanggil orkestrator handover di transaksi posting `ISSUE`.
 */
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import {
  COST_SCALE,
  QTY_SCALE,
  VALUE_SCALE,
  averageOf,
  formatScaled,
  parseScaled,
} from './decimal.js';
import type { InventoryPostingResultLine, PostingScope } from './posting.js';

/** Tulis snapshot per baris; hasil = Σ `issue_value` (skala 4). */
export async function recordCostSnapshots(
  tx: PoolClient,
  scope: PostingScope,
  input: {
    readonly orderId: string;
    readonly fulfillmentId: string;
    readonly lines: readonly {
      readonly orderLineId: string;
      readonly fulfillmentLineId: string;
      readonly posted: InventoryPostingResultLine | undefined;
    }[];
  },
): Promise<bigint> {
  let total = 0n;
  for (const l of input.lines) {
    const p = l.posted;
    const qty = -(parseScaled(p?.quantityDelta ?? '0', QTY_SCALE) ?? 0n);
    const value = -(parseScaled(p?.valueDelta ?? '0', VALUE_SCALE) ?? 0n);
    if (p === undefined || qty <= 0n) {
      throw new AppError('INTERNAL_ERROR', 'Baris handover tanpa movement', scope.correlationId);
    }
    await tx.query(
      `INSERT INTO cost_snapshots (id, tenant_id, company_id, snapshot_type, order_id,
          fulfillment_id, order_line_id, fulfillment_line_id, warehouse_id, sku_id, qty,
          unit_cost, issue_value, inventory_movement_id, cost_ledger_id)
       VALUES ($1, $2, $3, 'ACTUAL', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::bigint)`,
      [
        uuidv7(),
        scope.tenantId,
        scope.companyId,
        input.orderId,
        input.fulfillmentId,
        l.orderLineId,
        l.fulfillmentLineId,
        p.warehouseId,
        p.skuId,
        formatScaled(qty, QTY_SCALE),
        formatScaled(averageOf(value, qty), COST_SCALE),
        formatScaled(value, VALUE_SCALE),
        p.movementId,
        p.costLedgerId,
      ],
    );
    total += value;
  }
  return total;
}

/** COGS satu fulfillment = Σ `issue_value` (`0.0000` bila semua baris tanpa stok). */
export async function fulfillmentCogs(tx: PoolClient, fulfillmentId: string): Promise<string> {
  const { rows } = await tx.query<{ cogs: string }>(
    `SELECT coalesce(sum(issue_value), 0)::numeric(19, 4)::text AS cogs
       FROM cost_snapshots WHERE fulfillment_id = $1`,
    [fulfillmentId],
  );
  return (rows[0] as { cogs: string }).cogs;
}
