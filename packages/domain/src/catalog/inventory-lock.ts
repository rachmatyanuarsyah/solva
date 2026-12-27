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

/**
 * Kunci SKU `FOR SHARE` dan bandingkan `track_inventory` dengan snapshot pemanggil (DEC-R1A-45).
 * `false` bila ada yang berbeda. Kunci dipegang sampai commit, sehingga perubahan flag yang
 * menunggu melihat order pemanggil (`sku_track_inventory_open_order`).
 */
export async function lockSkusTrackInventoryUnchanged(
  tx: PoolClient,
  lines: readonly { readonly skuId: string; readonly trackInventory: boolean }[],
): Promise<boolean> {
  const facts = await lockSkusForInventory(
    tx,
    lines.map((l) => l.skuId),
  );
  return lines.every((l) => facts.get(l.skuId)?.trackInventory === l.trackInventory);
}

export interface SkuLabel {
  readonly skuId: string;
  readonly skuCode: string;
  readonly name: string;
}

/**
 * Label SKU untuk layar inventory (tanpa lock). Berjalan di transaksi pemanggil
 * di bawah RLS company konteks; SKU terhapus tetap dikembalikan karena saldo dan
 * riwayat movement tetap merujuknya.
 */
export async function skuLabelsForInventory(
  tx: PoolClient,
  skuIds: readonly string[],
): Promise<Map<string, SkuLabel>> {
  const ids = [...new Set(skuIds)];
  if (ids.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; sku_code: string; name: string }>(
    `SELECT id, sku_code, name FROM skus
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND id = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(rows.map((r) => [r.id, { skuId: r.id, skuCode: r.sku_code, name: r.name }]));
}

/** Satuan company konteks: id → kode dan status (untuk modul lain, architecture 7.4). */
export async function describeUoms(
  tx: PoolClient,
  ids: readonly string[],
): Promise<Map<string, { readonly code: string; readonly active: boolean }>> {
  const { rows } = await tx.query<{ id: string; code: string; status: string }>(
    `SELECT id, code, status FROM uoms
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND id = ANY($1::uuid[])`,
    [[...new Set(ids)]],
  );
  return new Map(rows.map((r) => [r.id, { code: r.code, active: r.status === 'ACTIVE' }]));
}

/**
 * Semua id SKU company konteks yang kode atau namanya cocok dengan `pattern`
 * (ILIKE, wildcard sudah di-escape pemanggil). Tanpa batas jumlah: hasil dipakai
 * sebagai filter, dan memotongnya akan menyembunyikan saldo tanpa tanda
 * (review PR #101). Ukuran halaman dibatasi paginasi pemanggil.
 */
export async function findSkuIdsForInventory(tx: PoolClient, pattern: string): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM skus
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND (sku_code ILIKE $1 OR name ILIKE $1)`,
    [pattern],
  );
  return rows.map((r) => r.id);
}

export interface OpeningSku {
  readonly id: string;
  readonly code: string;
  readonly active: boolean;
  readonly trackInventory: boolean;
}

/** SKU saldo awal menurut id atau kode persis (kontrak R1a `14` §3.4); yang terhapus tidak ada. */
export async function openingSkus(
  tx: PoolClient,
  by: { readonly ids?: readonly string[]; readonly codes?: readonly string[] },
): Promise<OpeningSku[]> {
  const { rows } = await tx.query<{ id: string; code: string; active: boolean; track: boolean }>(
    `SELECT id, sku_code AS code, status = 'ACTIVE' AS active, track_inventory AS track FROM skus
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND deleted_at IS NULL AND (id = ANY($1::uuid[]) OR sku_code = ANY($2::text[]))`,
    [by.ids ?? [], by.codes ?? []],
  );
  return rows.map((r) => ({ id: r.id, code: r.code, active: r.active, trackInventory: r.track }));
}
