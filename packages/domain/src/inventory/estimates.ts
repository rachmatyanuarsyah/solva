/**
 * Estimasi cost untuk snapshot line order — kontrak R1a `09` §4.2 butir 12, 3.1.5.5.
 *
 * Average cost pool `(gudang, SKU)` saat checkout. `null` bila pool belum pernah punya
 * average cost (`last_cost_ledger_id IS NULL`). Hanya estimasi; cost riil ditetapkan saat
 * handover (S7). Tidak mengunci baris.
 */
import type { PoolClient } from 'pg';

export async function getEstimatedUnitCosts(
  tx: PoolClient,
  pools: readonly { readonly warehouseId: string; readonly skuId: string }[],
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (pools.length === 0) return out;
  const { rows } = await tx.query<{ warehouse_id: string; sku_id: string; cost: string | null }>(
    `SELECT c.warehouse_id, c.sku_id,
            CASE WHEN c.last_cost_ledger_id IS NULL THEN NULL ELSE c.average_cost::text END AS cost
       FROM inventory_cost_balances c
       JOIN unnest($1::uuid[], $2::uuid[]) AS p(warehouse_id, sku_id)
         ON p.warehouse_id = c.warehouse_id AND p.sku_id = c.sku_id`,
    [pools.map((p) => p.warehouseId), pools.map((p) => p.skuId)],
  );
  for (const p of pools) out.set(`${p.warehouseId}|${p.skuId}`, null);
  for (const r of rows) out.set(`${r.warehouse_id}|${r.sku_id}`, r.cost);
  return out;
}
