/**
 * Gudang struktural per company (kontrak R1a `04` §7, DEF-R1A-17):
 *   - tepat satu gudang `IN_TRANSIT` + lokasi sistem default;
 *   - gudang fisik default `MAIN` + lokasi default `MAIN`, bila company belum
 *     punya gudang fisik.
 *
 * Idempotent: dipanggil ulang tidak menggandakan apa pun (ADR-0042). Dijalankan
 * di transaksi provisioning (konteks tenant), sehingga constraint trigger deferred
 * `location_default_required` / `warehouse_location_required` diperiksa saat commit.
 */
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';

export interface EnsureWarehousesInput {
  readonly tenantId: string;
  readonly companyId: string;
  readonly createdBy: string;
}

export async function ensureCompanyWarehouses(
  client: PoolClient,
  input: EnsureWarehousesInput,
): Promise<{ inTransitId: string; defaultWarehouseId: string | null }> {
  const { tenantId, companyId, createdBy } = input;

  const { rows: transit } = await client.query<{ id: string }>(
    `SELECT id FROM warehouses
      WHERE tenant_id = $1 AND company_id = $2 AND warehouse_type = 'IN_TRANSIT'`,
    [tenantId, companyId],
  );
  let inTransitId = transit[0]?.id;
  if (inTransitId === undefined) {
    inTransitId = uuidv7();
    await client.query(
      `INSERT INTO warehouses (id, tenant_id, company_id, code, name, warehouse_type,
                               is_sellable, is_default, created_by)
       VALUES ($1, $2, $3, 'IN-TRANSIT', 'Dalam Perjalanan', 'IN_TRANSIT', false, false, $4)`,
      [inTransitId, tenantId, companyId, createdBy],
    );
    await client.query(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
                                        is_default, is_system, created_by)
       VALUES ($1, $2, $3, $4, 'IN-TRANSIT', 'Dalam Perjalanan', true, true, $5)`,
      [uuidv7(), tenantId, companyId, inTransitId, createdBy],
    );
  }

  const { rows: physical } = await client.query<{ id: string; is_default: boolean }>(
    `SELECT id, is_default FROM warehouses
      WHERE tenant_id = $1 AND company_id = $2 AND warehouse_type = 'PHYSICAL'
      ORDER BY is_default DESC, created_at
      LIMIT 1`,
    [tenantId, companyId],
  );
  if (physical[0] !== undefined) {
    return { inTransitId, defaultWarehouseId: physical[0].is_default ? physical[0].id : null };
  }

  const mainId = uuidv7();
  await client.query(
    `INSERT INTO warehouses (id, tenant_id, company_id, code, name, warehouse_type,
                             is_sellable, is_default, created_by)
     VALUES ($1, $2, $3, 'MAIN', 'Gudang Utama', 'PHYSICAL', true, true, $4)`,
    [mainId, tenantId, companyId, createdBy],
  );
  await client.query(
    `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
                                      is_default, is_system, created_by)
     VALUES ($1, $2, $3, $4, 'MAIN', 'Utama', true, false, $5)`,
    [uuidv7(), tenantId, companyId, mainId, createdBy],
  );
  return { inTransitId, defaultWarehouseId: mainId };
}
