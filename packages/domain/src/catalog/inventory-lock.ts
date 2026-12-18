/**
 * Layanan milik modul katalog untuk modul inventory (DEF-R1A-21).
 *
 * Inventory tidak meng-query `skus` langsung (architecture 7.4). Fungsi ini
 * mengunci baris SKU `FOR SHARE` di transaksi pemanggil dan mengembalikan kolom
 * yang dibutuhkan mesin posting/reservasi. `FOR SHARE` bentrok dengan `UPDATE`
 * `track_inventory`/`base_uom_id`, sehingga perubahan itu menunggu posting yang
 * sedang berjalan (kontrak R1a `04` §3).
 */
import type { PoolClient } from 'pg';

export interface SkuInventoryFacts {
  readonly skuId: string;
  readonly trackInventory: boolean;
  readonly baseUomId: string;
  readonly status: string;
  readonly deleted: boolean;
}

/** Urut id agar dua transaksi mengunci SKU dalam urutan yang sama. */
export async function lockSkusForInventory(
  tx: PoolClient,
  skuIds: readonly string[],
): Promise<Map<string, SkuInventoryFacts>> {
  const ids = [...new Set(skuIds)].sort();
  if (ids.length === 0) return new Map();
  const { rows } = await tx.query<{
    id: string;
    track_inventory: boolean;
    base_uom_id: string;
    status: string;
    deleted_at: Date | null;
  }>(
    `SELECT id, track_inventory, base_uom_id, status, deleted_at
       FROM skus WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE`,
    [ids],
  );
  return new Map(
    rows.map((r) => [
      r.id,
      {
        skuId: r.id,
        trackInventory: r.track_inventory,
        baseUomId: r.base_uom_id,
        status: r.status,
        deleted: r.deleted_at !== null,
      },
    ]),
  );
}
