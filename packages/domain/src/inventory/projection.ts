/**
 * Proyeksi stok terhadap ledger-nya — kontrak R1a `15` §3, §5 (3.1.12.10, FR-094).
 *
 * `inventoryChecks` membaca R-01–R-09 seluruh company; `rebuildPool` menulis ulang satu pool dari
 * ledger. Keduanya memakai rumus `LEDGER_POOL` yang sama, sehingga pool yang baru dihitung ulang
 * selalu lulus. Ledger, reservasi, dan jurnal tidak pernah diubah di sini.
 */
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';
import { COST_SCALE, QTY_SCALE, VALUE_SCALE, formatScaled, parseScaled } from './decimal.js';

interface Tenancy {
  readonly tenantId: string;
  readonly companyId: string;
}

export type InventoryCheckCode =
  'R-01' | 'R-02' | 'R-03' | 'R-04' | 'R-05' | 'R-06' | 'R-07' | 'R-08' | 'R-09';

export interface InventoryMismatch {
  readonly check: InventoryCheckCode;
  readonly warehouseId: string;
  readonly skuId: string;
  readonly expected: string;
  readonly actual: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface CheckResult<T> {
  readonly items: readonly T[];
  /** Jumlah sebenarnya; `items` dibatasi pemanggil. */
  readonly count: number;
}

/**
 * Nilai proyeksi biaya menurut ledger, per pool (`15` §5.2). Pool kosong karena pembalikan tanpa
 * baris lain yang bukan pembalikan dan belum dibalik = belum pernah punya average cost (`13` §5.3).
 */
const LEDGER_POOL = (where: string): string => `
  SELECT t.warehouse_id, t.sku_id, t.qty, t.value, l.id AS last_id,
         CASE WHEN t.qty > 0 THEN round(t.value / t.qty, 8) ELSE l.average_cost_after END AS average,
         CASE WHEN l.transaction_type = 'REVERSAL' AND t.qty = 0 AND NOT EXISTS (
                SELECT 1 FROM inventory_cost_ledger c
                 WHERE c.tenant_id = $1 AND c.company_id = $2
                   AND c.warehouse_id = t.warehouse_id AND c.sku_id = t.sku_id
                   AND c.transaction_type <> 'REVERSAL'
                   AND NOT EXISTS (SELECT 1 FROM inventory_cost_ledger r
                                    WHERE r.tenant_id = $1 AND r.company_id = $2
                                      AND r.warehouse_id = t.warehouse_id AND r.sku_id = t.sku_id
                                      AND r.reversal_of_id = c.id))
              THEN NULL ELSE l.id END AS cost_history_id
    FROM (SELECT warehouse_id, sku_id, sum(quantity_delta) AS qty, sum(value_delta) AS value,
                 max(id) AS last_id
            FROM inventory_cost_ledger WHERE tenant_id = $1 AND company_id = $2 ${where}
           GROUP BY warehouse_id, sku_id) t
   -- LIMIT 1: selalu satu pencarian per pool, bukan pembacaan seluruh ledger.
   CROSS JOIN LATERAL (SELECT id, average_cost_after, transaction_type FROM inventory_cost_ledger
                        WHERE tenant_id = $1 AND company_id = $2 AND id = t.last_id LIMIT 1) l`;

/** Baris ledger biaya yang tidak cocok dengan movement-nya. */
const ROW_MISMATCH = `
  l.quantity_delta <> m.quantity_delta OR l.warehouse_id <> m.warehouse_id OR l.sku_id <> m.sku_id`;

/** Saldo berjalan pertama yang salah per pool, sesudah rebuild terakhir pool itu (`15` §3). */
const RUNNING = (where: string): string => `
  SELECT DISTINCT ON (x.warehouse_id, x.sku_id) x.*
    FROM (SELECT l.id, l.warehouse_id, l.sku_id, l.balance_quantity_after, l.balance_value_after,
                 sum(l.quantity_delta) OVER w AS running_qty, sum(l.value_delta) OVER w AS running_value
            FROM inventory_cost_ledger l
           WHERE l.tenant_id = $1 AND l.company_id = $2 ${where}
          WINDOW w AS (PARTITION BY l.warehouse_id, l.sku_id ORDER BY l.id)) x
    LEFT JOIN (SELECT warehouse_id, sku_id, max(coalesce(last_cost_ledger_id, 0)) AS upto
                 FROM inventory_projection_rebuilds WHERE tenant_id = $1 AND company_id = $2
                GROUP BY warehouse_id, sku_id) r USING (warehouse_id, sku_id)
   WHERE x.id > coalesce(r.upto, 0)
     AND (x.balance_quantity_after <> x.running_qty OR x.balance_value_after <> x.running_value)
   ORDER BY x.warehouse_id, x.sku_id, x.id`;

/** Setiap kueri: warehouse_id, sku_id, expected, actual, detail. */
const CHECKS: Readonly<Record<InventoryCheckCode, string>> = {
  'R-01': `
    SELECT warehouse_id, sku_id, coalesce(m.q, 0) AS expected, coalesce(b.quantity_on_hand, 0) AS actual,
           '{}'::jsonb AS detail
      FROM (SELECT warehouse_id, sku_id, sum(quantity_delta) AS q FROM inventory_movements
             WHERE tenant_id = $1 AND company_id = $2 GROUP BY 1, 2) m
      FULL JOIN (SELECT warehouse_id, sku_id, quantity_on_hand FROM inventory_balances
                  WHERE tenant_id = $1 AND company_id = $2) b USING (warehouse_id, sku_id)
     WHERE coalesce(m.q, 0) <> coalesce(b.quantity_on_hand, 0)`,
  'R-02': `
    SELECT warehouse_id, sku_id, coalesce(b.quantity_on_hand, 0) AS expected,
           coalesce(d.q, 0) AS actual, '{"part": "TOTAL"}'::jsonb AS detail
      FROM (SELECT warehouse_id, sku_id, sum(quantity_on_hand) AS q FROM inventory_balance_details
             WHERE tenant_id = $1 AND company_id = $2 GROUP BY 1, 2) d
      FULL JOIN (SELECT warehouse_id, sku_id, quantity_on_hand FROM inventory_balances
                  WHERE tenant_id = $1 AND company_id = $2) b USING (warehouse_id, sku_id)
     WHERE coalesce(d.q, 0) <> coalesce(b.quantity_on_hand, 0)
    UNION ALL
    SELECT warehouse_id, sku_id, coalesce(m.q, 0), coalesce(d.q, 0),
           jsonb_build_object('part', 'LOCATION', 'locationId', location_id)
      FROM (SELECT warehouse_id, sku_id, location_id, sum(quantity_delta) AS q
              FROM inventory_movements WHERE tenant_id = $1 AND company_id = $2 GROUP BY 1, 2, 3) m
      FULL JOIN (SELECT warehouse_id, sku_id, location_id, sum(quantity_on_hand) AS q
                   FROM inventory_balance_details WHERE tenant_id = $1 AND company_id = $2
                  GROUP BY 1, 2, 3) d USING (warehouse_id, sku_id, location_id)
     WHERE coalesce(m.q, 0) <> coalesce(d.q, 0)`,
  'R-03': `
    SELECT b.warehouse_id, b.sku_id, coalesce(r.q, 0) AS expected, b.quantity_reserved AS actual,
           '{}'::jsonb AS detail
      FROM inventory_balances b
      LEFT JOIN (SELECT warehouse_id, sku_id, sum(quantity_remaining) AS q
                   FROM inventory_reservations
                  WHERE tenant_id = $1 AND company_id = $2 AND status = 'ACTIVE' GROUP BY 1, 2) r
        USING (warehouse_id, sku_id)
     WHERE b.tenant_id = $1 AND b.company_id = $2 AND b.quantity_reserved <> coalesce(r.q, 0)`,
  // `expected` = batas yang dilanggar.
  'R-04': `
    SELECT b.warehouse_id, b.sku_id,
           CASE WHEN w.warehouse_type = 'IN_TRANSIT' OR b.quantity_reserved < 0 THEN 0
                ELSE b.quantity_on_hand END AS expected,
           b.quantity_reserved AS actual, '{}'::jsonb AS detail
      FROM inventory_balances b
      JOIN warehouses w ON w.tenant_id = $1 AND w.company_id = $2 AND w.id = b.warehouse_id
     WHERE b.tenant_id = $1 AND b.company_id = $2
       AND (b.quantity_reserved < 0 OR b.quantity_reserved > b.quantity_on_hand
            OR (w.warehouse_type = 'IN_TRANSIT' AND b.quantity_reserved <> 0))`,
  'R-05': `
    SELECT warehouse_id, sku_id, coalesce(l.v, 0) AS expected, coalesce(c.inventory_value, 0) AS actual,
           '{}'::jsonb AS detail
      FROM (SELECT warehouse_id, sku_id, sum(value_delta) AS v FROM inventory_cost_ledger
             WHERE tenant_id = $1 AND company_id = $2 GROUP BY 1, 2) l
      FULL JOIN (SELECT warehouse_id, sku_id, inventory_value FROM inventory_cost_balances
                  WHERE tenant_id = $1 AND company_id = $2) c USING (warehouse_id, sku_id)
     WHERE coalesce(l.v, 0) <> coalesce(c.inventory_value, 0)`,
  'R-06': `
    SELECT warehouse_id, sku_id, coalesce(b.quantity_on_hand, 0) AS expected,
           coalesce(l.q, 0) AS actual, '{"part": "TOTAL"}'::jsonb AS detail
      FROM (SELECT warehouse_id, sku_id, sum(quantity_delta) AS q FROM inventory_cost_ledger
             WHERE tenant_id = $1 AND company_id = $2 GROUP BY 1, 2) l
      FULL JOIN (SELECT warehouse_id, sku_id, quantity_on_hand FROM inventory_balances
                  WHERE tenant_id = $1 AND company_id = $2) b USING (warehouse_id, sku_id)
     WHERE coalesce(l.q, 0) <> coalesce(b.quantity_on_hand, 0)
    UNION ALL
    SELECT l.warehouse_id, l.sku_id, m.quantity_delta, l.quantity_delta,
           jsonb_build_object('part', 'ROW', 'movementId', m.id, 'costLedgerId', l.id::text)
      FROM inventory_cost_ledger l
      JOIN inventory_movements m ON m.tenant_id = $1 AND m.company_id = $2
                                AND m.id = l.inventory_movement_id
     WHERE l.tenant_id = $1 AND l.company_id = $2 AND (${ROW_MISMATCH})
    UNION ALL
    SELECT warehouse_id, sku_id,
           CASE WHEN balance_quantity_after <> running_qty THEN running_qty ELSE running_value END,
           CASE WHEN balance_quantity_after <> running_qty THEN balance_quantity_after
                ELSE balance_value_after END,
           jsonb_build_object('part', CASE WHEN balance_quantity_after <> running_qty
                                           THEN 'RUNNING_QUANTITY' ELSE 'RUNNING_VALUE' END,
                              'costLedgerId', id::text)
      FROM (${RUNNING('')}) r`,
  'R-07': `
    SELECT m.warehouse_id, m.sku_id, count(*) AS expected, 0 AS actual,
           jsonb_build_object('movementIds', (array_agg(m.id ORDER BY m.id))[1:20]) AS detail
      FROM inventory_movements m
     WHERE m.tenant_id = $1 AND m.company_id = $2
       AND NOT EXISTS (SELECT 1 FROM inventory_cost_ledger l
                        WHERE l.tenant_id = $1 AND l.company_id = $2 AND l.inventory_movement_id = m.id)
     GROUP BY 1, 2`,
  'R-08': `
    SELECT b.warehouse_id, b.sku_id, x.expected, x.actual, jsonb_build_object('part', x.part) AS detail
      FROM inventory_balances b
      JOIN inventory_cost_balances c ON c.tenant_id = $1 AND c.company_id = $2
                                    AND c.warehouse_id = b.warehouse_id AND c.sku_id = b.sku_id
      LEFT JOIN (${LEDGER_POOL('')}) l ON l.warehouse_id = b.warehouse_id AND l.sku_id = b.sku_id
     CROSS JOIN LATERAL (VALUES
       ('VALUE', 0::numeric, c.inventory_value, b.quantity_on_hand = 0 AND c.inventory_value <> 0),
       ('AVERAGE',
        CASE WHEN b.quantity_on_hand > 0 THEN round(c.inventory_value / b.quantity_on_hand, 8)
             ELSE coalesce(l.average, 0) END,
        c.average_cost,
        c.average_cost <> CASE WHEN b.quantity_on_hand > 0
                               THEN round(c.inventory_value / b.quantity_on_hand, 8)
                               WHEN coalesce(l.qty, 0) = 0 THEN coalesce(l.average, 0)
                               ELSE c.average_cost END),
       ('COST_HISTORY', coalesce(l.cost_history_id, 0)::numeric,
        coalesce(c.last_cost_ledger_id, 0)::numeric,
        c.last_cost_ledger_id IS DISTINCT FROM l.cost_history_id)
     ) AS x(part, expected, actual, wrong)
     WHERE b.tenant_id = $1 AND b.company_id = $2 AND x.wrong`,
  'R-09': `
    SELECT b.warehouse_id, b.sku_id, 0 AS expected,
           CASE WHEN b.quantity_on_hand <> 0 THEN b.quantity_on_hand
                ELSE coalesce(c.inventory_value, 0) END AS actual,
           jsonb_build_object('part', CASE WHEN b.quantity_on_hand <> 0 THEN 'QUANTITY'
                                           ELSE 'VALUE' END) AS detail
      FROM inventory_balances b
      JOIN warehouses w ON w.tenant_id = $1 AND w.company_id = $2 AND w.id = b.warehouse_id
                       AND w.warehouse_type = 'IN_TRANSIT'
      LEFT JOIN inventory_cost_balances c ON c.tenant_id = $1 AND c.company_id = $2
                                         AND c.warehouse_id = b.warehouse_id AND c.sku_id = b.sku_id
     WHERE b.tenant_id = $1 AND b.company_id = $2
       AND (b.quantity_on_hand <> 0 OR coalesce(c.inventory_value, 0) <> 0)`,
};

export const INVENTORY_CHECK_CODES = Object.keys(CHECKS) as InventoryCheckCode[];

/** Satu pemeriksaan seluruh company; dipanggil di transaksi snapshot milik pemanggil. */
export async function inventoryCheck(
  tx: PoolClient,
  scope: Tenancy,
  check: InventoryCheckCode,
  limit: number,
): Promise<CheckResult<InventoryMismatch>> {
  const { rows } = await tx.query<{
    warehouse_id: string;
    sku_id: string;
    expected: string;
    actual: string;
    detail: Record<string, unknown>;
    n: number;
  }>(
    `SELECT q.warehouse_id, q.sku_id, q.expected::text, q.actual::text, q.detail,
            (count(*) OVER ())::int AS n
       FROM (${CHECKS[check]}) q ORDER BY q.warehouse_id, q.sku_id, q.detail::text LIMIT $3`,
    [scope.tenantId, scope.companyId, limit],
  );
  return {
    count: rows[0]?.n ?? 0,
    items: rows.map((r) => ({
      check,
      warehouseId: r.warehouse_id,
      skuId: r.sku_id,
      expected: r.expected,
      actual: r.actual,
      detail: r.detail,
    })),
  };
}

export async function countPools(tx: PoolClient, scope: Tenancy): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM inventory_balances WHERE tenant_id = $1 AND company_id = $2`,
    [scope.tenantId, scope.companyId],
  );
  return (rows[0] as { n: number }).n;
}

// ---------------------------------------------------------------------------
// Hitung ulang satu pool (15 §5)
// ---------------------------------------------------------------------------

export interface ProjectionState {
  readonly quantityOnHand: string;
  readonly quantityReserved: string;
  readonly inventoryValue: string;
  readonly averageCost: string;
  readonly lastCostLedgerId: string | null;
  /** Lokasi dengan saldo ≠ 0. */
  readonly locations: readonly { readonly locationId: string; readonly quantity: string }[];
}

/** Sebab hitung ulang ditolak, dengan angka untuk langkah `15` §5.3. */
export type RebuildProblem =
  | { readonly code: 'LEDGER_INCONSISTENT' }
  | {
      readonly code: 'REBUILD_BELOW_ZERO';
      /** Kekurangan qty pool; `0` bila hanya lokasi atau nilainya yang kurang. */
      readonly quantityShort: string;
      readonly locations: readonly {
        readonly locationId: string;
        readonly quantityShort: string;
      }[];
      readonly valueShort: string;
      /** Qty adjustment masuk yang menutup kekurangan nilai; `null` bila average saat ini 0. */
      readonly quantityForValue: string | null;
    }
  | { readonly code: 'REBUILD_BELOW_RESERVED'; readonly quantityShort: string };

export interface RebuildPlan {
  readonly before: ProjectionState;
  readonly after: ProjectionState;
  /** Proyeksi berbeda, atau bukti saldo berjalannya salah sejak rebuild terakhir. */
  readonly changed: boolean;
  readonly problem: RebuildProblem | null;
}

const q6 = (t: string): bigint => parseScaled(t, QTY_SCALE) ?? 0n;
const v4 = (t: string): bigint => parseScaled(t, VALUE_SCALE) ?? 0n;
const c8 = (t: string): bigint => parseScaled(t, COST_SCALE) ?? 0n;
const qty = (n: bigint): string => formatScaled(n, QTY_SCALE);

function sameState(a: ProjectionState, b: ProjectionState): boolean {
  const key = (s: ProjectionState): string =>
    JSON.stringify([
      s.quantityOnHand,
      s.quantityReserved,
      s.inventoryValue,
      s.averageCost,
      s.lastCostLedgerId,
      s.locations,
    ]);
  return key(a) === key(b);
}

/**
 * Keadaan sekarang dan menurut ledger. `lock`: kunci pool dalam urutan mesin posting (`04` §5.3),
 * dan buat saldo biaya yang hilang. `null` bila pool tidak ada.
 */
export async function planPoolRebuild(
  tx: PoolClient,
  scope: Tenancy,
  pool: { readonly warehouseId: string; readonly skuId: string },
  lock: boolean,
): Promise<RebuildPlan | null> {
  const args = [scope.tenantId, scope.companyId, pool.warehouseId, pool.skuId];
  const forUpdate = lock ? 'FOR UPDATE' : '';
  const { rows: stock } = await tx.query<{ on_hand: string; reserved: string }>(
    `SELECT quantity_on_hand::text AS on_hand, quantity_reserved::text AS reserved
       FROM inventory_balances
      WHERE tenant_id = $1 AND company_id = $2 AND warehouse_id = $3 AND sku_id = $4 ${forUpdate}`,
    args,
  );
  const s = stock[0];
  if (s === undefined) return null;
  if (lock)
    await tx.query(
      `INSERT INTO inventory_cost_balances (id, tenant_id, company_id, warehouse_id, sku_id)
       VALUES ($5, $1, $2, $3, $4)
       ON CONFLICT (tenant_id, company_id, warehouse_id, sku_id) DO NOTHING`,
      [...args, uuidv7()],
    );
  const { rows: cost } = await tx.query<{ value: string; avg: string; last_id: string | null }>(
    `SELECT inventory_value::text AS value, average_cost::text AS avg,
            last_cost_ledger_id::text AS last_id
       FROM inventory_cost_balances
      WHERE tenant_id = $1 AND company_id = $2 AND warehouse_id = $3 AND sku_id = $4 ${forUpdate}`,
    args,
  );
  const { rows: details } = await tx.query<{ location_id: string; q: string }>(
    `SELECT location_id, quantity_on_hand::text AS q FROM inventory_balance_details
      WHERE tenant_id = $1 AND company_id = $2 AND warehouse_id = $3 AND sku_id = $4
      ORDER BY location_id ${forUpdate}`,
    args,
  );
  // Statement sesudah lock: membaca semua posting yang sudah commit.
  const { rows: moves } = await tx.query<{ location_id: string; q: string }>(
    `SELECT location_id, sum(quantity_delta)::numeric(20, 6)::text AS q FROM inventory_movements
      WHERE tenant_id = $1 AND company_id = $2 AND warehouse_id = $3 AND sku_id = $4
      GROUP BY location_id ORDER BY location_id`,
    args,
  );
  const { rows: reserved } = await tx.query<{ q: string }>(
    `SELECT coalesce(sum(quantity_remaining), 0)::numeric(20, 6)::text AS q
       FROM inventory_reservations
      WHERE tenant_id = $1 AND company_id = $2 AND warehouse_id = $3 AND sku_id = $4
        AND status = 'ACTIVE'`,
    args,
  );
  const { rows: ledger } = await tx.query<{
    value: string;
    avg: string;
    history: string | null;
  }>(
    `SELECT p.value::numeric(19, 4)::text AS value, p.average::numeric(24, 8)::text AS avg,
            p.cost_history_id::text AS history
       FROM (${LEDGER_POOL('AND warehouse_id = $3 AND sku_id = $4')}) p`,
    args,
  );
  // Delta ledger biaya harus sama dengan movement, satu lawan satu.
  const { rows: bad } = await tx.query(
    `SELECT 1 FROM inventory_movements m
       LEFT JOIN inventory_cost_ledger l ON l.inventory_movement_id = m.id
      WHERE m.tenant_id = $1 AND m.company_id = $2 AND m.warehouse_id = $3 AND m.sku_id = $4
        AND (l.id IS NULL OR ${ROW_MISMATCH})
      UNION ALL
     SELECT 1 FROM inventory_cost_ledger l
       JOIN inventory_movements m ON m.tenant_id = $1 AND m.company_id = $2
                                 AND m.id = l.inventory_movement_id
      WHERE l.tenant_id = $1 AND l.company_id = $2 AND l.warehouse_id = $3 AND l.sku_id = $4
        AND (${ROW_MISMATCH})
      LIMIT 1`,
    args,
  );
  const { rows: evidence } = await tx.query(
    `SELECT 1 FROM (${RUNNING('AND l.warehouse_id = $3 AND l.sku_id = $4')}) r`,
    args,
  );

  const c = cost[0];
  const nonZero = (list: readonly { location_id: string; q: string }[]) =>
    list
      .filter((d) => q6(d.q) !== 0n)
      .map((d) => ({ locationId: d.location_id, quantity: qty(q6(d.q)) }));
  const before: ProjectionState = {
    quantityOnHand: s.on_hand,
    quantityReserved: s.reserved,
    inventoryValue: c?.value ?? '0.0000',
    averageCost: c?.avg ?? '0.00000000',
    lastCostLedgerId: c?.last_id ?? null,
    locations: nonZero(details),
  };
  const onHand = moves.reduce((a, m) => a + q6(m.q), 0n);
  const held = q6((reserved[0] as { q: string }).q);
  const l = ledger[0];
  const value = v4(l?.value ?? '0');
  const after: ProjectionState = {
    quantityOnHand: qty(onHand),
    quantityReserved: qty(held),
    inventoryValue: formatScaled(value, VALUE_SCALE),
    averageCost: l?.avg ?? '0.00000000',
    lastCostLedgerId: l?.history ?? null,
    locations: nonZero(moves),
  };

  const shortLocations = moves
    .filter((m) => q6(m.q) < 0n)
    .map((m) => ({ locationId: m.location_id, quantityShort: qty(-q6(m.q)) }));
  let problem: RebuildProblem | null = null;
  if (bad.length > 0) problem = { code: 'LEDGER_INCONSISTENT' };
  else if (onHand < 0n || value < 0n || shortLocations.length > 0) {
    const avg = c8(before.averageCost);
    // Skala: nilai 4 desimal, average 8 → qty 6 desimal; dibulatkan ke atas.
    const need = value < 0n && avg > 0n ? (-value * 10n ** 10n + avg - 1n) / avg : null;
    problem = {
      code: 'REBUILD_BELOW_ZERO',
      quantityShort: qty(onHand < 0n ? -onHand : 0n),
      locations: shortLocations,
      valueShort: formatScaled(value < 0n ? -value : 0n, VALUE_SCALE),
      quantityForValue: need === null ? null : qty(need),
    };
  } else if (onHand < held)
    problem = { code: 'REBUILD_BELOW_RESERVED', quantityShort: qty(held - onHand) };
  return { before, after, changed: evidence.length > 0 || !sameState(before, after), problem };
}

/** Tulis `after` ke proyeksi pool yang sudah dikunci `planPoolRebuild`, lalu catat rebuild-nya. */
export async function applyPoolRebuild(
  tx: PoolClient,
  scope: Tenancy & { readonly userId: string },
  pool: { readonly warehouseId: string; readonly skuId: string },
  plan: RebuildPlan,
  reason: string,
): Promise<void> {
  const args = [scope.tenantId, scope.companyId, pool.warehouseId, pool.skuId];
  const { after } = plan;
  await tx.query(
    `UPDATE inventory_balances
        SET quantity_on_hand = $5, quantity_reserved = $6, version = version + 1, updated_at = now()
      WHERE tenant_id = $1 AND company_id = $2 AND warehouse_id = $3 AND sku_id = $4`,
    [...args, after.quantityOnHand, after.quantityReserved],
  );
  await tx.query(
    `UPDATE inventory_cost_balances
        SET inventory_value = $5, average_cost = $6, last_cost_ledger_id = $7,
            version = version + 1, updated_at = now()
      WHERE tenant_id = $1 AND company_id = $2 AND warehouse_id = $3 AND sku_id = $4`,
    [...args, after.inventoryValue, after.averageCost, after.lastCostLedgerId],
  );
  // Lokasi tanpa movement menjadi 0; lokasi yang hilang dibuat.
  await tx.query(
    `UPDATE inventory_balance_details SET quantity_on_hand = 0, updated_at = now()
      WHERE tenant_id = $1 AND company_id = $2 AND warehouse_id = $3 AND sku_id = $4
        AND quantity_on_hand <> 0 AND location_id <> ALL($5::uuid[])`,
    [...args, after.locations.map((d) => d.locationId)],
  );
  await tx.query(
    `INSERT INTO inventory_balance_details (id, tenant_id, company_id, warehouse_id, sku_id,
        location_id, quantity_on_hand)
     SELECT x.id, $1, $2, $3, $4, x.location_id, x.q
       FROM unnest($5::uuid[], $6::uuid[], $7::numeric[]) AS x(id, location_id, q)
     ON CONFLICT ON CONSTRAINT inventory_balance_details_grain_uq
       DO UPDATE SET quantity_on_hand = EXCLUDED.quantity_on_hand, updated_at = now()`,
    [
      ...args,
      after.locations.map(() => uuidv7()),
      after.locations.map((d) => d.locationId),
      after.locations.map((d) => d.quantity),
    ],
  );
  await tx.query(
    `INSERT INTO inventory_projection_rebuilds (id, tenant_id, company_id, warehouse_id, sku_id,
        last_cost_ledger_id, before, after, reason, created_by)
     VALUES ($5, $1, $2, $3, $4,
       (SELECT max(id) FROM inventory_cost_ledger
         WHERE tenant_id = $1 AND company_id = $2 AND warehouse_id = $3 AND sku_id = $4),
       $6::jsonb, $7::jsonb, $8, $9)`,
    [...args, uuidv7(), JSON.stringify(plan.before), JSON.stringify(after), reason, scope.userId],
  );
}
