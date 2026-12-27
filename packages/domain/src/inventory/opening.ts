/**
 * Layanan Inventory untuk modul Saldo awal — kontrak R1a `14` §3 (S10a).
 */
import type { PoolClient } from 'pg';
import type { CompanyScope } from '../catalog/mutation.js';

export interface OpeningLocation {
  readonly id: string;
  readonly code: string;
  readonly active: boolean;
  readonly isDefault: boolean;
}

export interface OpeningWarehouse {
  readonly id: string;
  readonly code: string;
  /** Fisik dan aktif: boleh menerima stok awal. */
  readonly receivable: boolean;
  readonly locations: readonly OpeningLocation[];
}

/** Semua gudang company beserta lokasinya (jumlahnya kecil). */
export async function openingWarehouses(
  tx: PoolClient,
  scope: Pick<CompanyScope, 'tenantId' | 'companyId'>,
): Promise<OpeningWarehouse[]> {
  const { rows } = await tx.query<{
    id: string;
    code: string;
    receivable: boolean;
    location_id: string | null;
    location_code: string;
    location_active: boolean;
    is_default: boolean;
  }>(
    `SELECT w.id, w.code, w.warehouse_type = 'PHYSICAL' AND w.status = 'ACTIVE' AS receivable,
            l.id AS location_id, l.code AS location_code, l.status = 'ACTIVE' AS location_active,
            l.is_default
       FROM warehouses w
       LEFT JOIN warehouse_locations l ON l.tenant_id = w.tenant_id AND l.company_id = w.company_id
                                      AND l.warehouse_id = w.id
      WHERE w.tenant_id = $1 AND w.company_id = $2`,
    [scope.tenantId, scope.companyId],
  );
  const out = new Map<string, OpeningWarehouse & { locations: OpeningLocation[] }>();
  for (const r of rows) {
    const w = out.get(r.id) ?? { id: r.id, code: r.code, receivable: r.receivable, locations: [] };
    if (r.location_id !== null)
      w.locations.push({
        id: r.location_id,
        code: r.location_code,
        active: r.location_active,
        isDefault: r.is_default,
      });
    out.set(r.id, w);
  }
  return [...out.values()];
}

/** Ada posting stok selain saldo awal dan pembalikannya (`14` §3.3 butir 1). */
export async function hasOperationalStockPosting(
  tx: PoolClient,
  scope: Pick<CompanyScope, 'tenantId' | 'companyId'>,
): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT 1 FROM inventory_postings p
       LEFT JOIN inventory_postings o ON o.tenant_id = p.tenant_id AND o.company_id = p.company_id
                                     AND o.id = p.reversal_of_posting_id
      WHERE p.tenant_id = $1 AND p.company_id = $2
        AND coalesce(o.posting_type, p.posting_type) <> 'OPENING_BALANCE' LIMIT 1`,
    [scope.tenantId, scope.companyId],
  );
  return rows.length > 0;
}

/** Reservasi order yang masih aktif atas SKU-SKU ini. */
export async function activeReservationsOfSkus(
  tx: PoolClient,
  scope: Pick<CompanyScope, 'tenantId' | 'companyId'>,
  skuIds: readonly string[],
): Promise<{ readonly skuId: string; readonly orderLineId: string }[]> {
  if (skuIds.length === 0) return [];
  const { rows } = await tx.query<{ sku_id: string; source_id: string }>(
    `SELECT sku_id, source_id FROM inventory_reservations
      WHERE tenant_id = $1 AND company_id = $2 AND sku_id = ANY($3::uuid[])
        AND source_type = 'ORDER_LINE' AND status = 'ACTIVE' ORDER BY id`,
    [scope.tenantId, scope.companyId, [...new Set(skuIds)]],
  );
  return rows.map((r) => ({ skuId: r.sku_id, orderLineId: r.source_id }));
}
