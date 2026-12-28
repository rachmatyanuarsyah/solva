/**
 * Layanan reservasi dan ketersediaan — R1a S3a (kontrak R1a `05` §2.2, 3.1.12.5).
 *
 * Dipanggil di dalam transaksi pemanggil (S4 checkout, S5 expiry, S7 handover).
 * Tidak membuka, mengulang, atau mengatur timeout transaksi (kontrak `04` §5.5).
 *
 * Urutan lock sama dengan mesin posting: `FOR SHARE` gudang → SKU (modul katalog)
 * → `inventory_balances FOR UPDATE` urut `(warehouse_id, sku_id)` (ADR-010),
 * sehingga reserve, release, dan posting pada pool yang sama tidak saling deadlock.
 */
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import { lockSkusForInventory } from '../catalog/inventory-lock.js';
import { appendEvent, appendEvents } from '../outbox/outbox.js';
import { QTY_SCALE, formatScaled, parseScaled } from './decimal.js';
import type { PostingScope } from './posting.js';

const SYSTEM_ACTOR_ID = '00000000-0000-7000-8000-000000000000';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ReservationSourceType = 'ORDER_LINE';

export interface ReserveLine {
  readonly sourceId: string;
  readonly skuId: string;
  readonly warehouseId: string;
  readonly qty: string;
}

export interface ReserveInput {
  readonly sourceType: ReservationSourceType;
  readonly lines: readonly ReserveLine[];
  readonly expiresAt?: string | null;
}

export interface ReservationRef {
  readonly reservationId: string;
  readonly sourceId: string;
  readonly warehouseId: string;
  readonly skuId: string;
  readonly qty: string;
}

/** Aktor reservasi: user staf bila ada, selain itu aktor sistem (checkout customer/guest, job). */
export interface ReservationScope extends Omit<PostingScope, 'userId'> {
  readonly userId: string | null;
}

const poolKey = (w: string, s: string): string => `${w}|${s}`;

function fail(
  code: 'VALIDATION_FAILED',
  correlationId: string,
  fieldErrors: Record<string, string[]>,
): never {
  throw new AppError(code, 'Input reservasi tidak sah', correlationId, { fieldErrors });
}

async function lockPools(
  tx: PoolClient,
  keys: readonly string[],
): Promise<Map<string, { onHand: bigint; reserved: bigint }>> {
  // Satu statement; `FOR UPDATE` mengunci menurut `ORDER BY` (warehouse_id, sku_id).
  const sorted = [...keys].sort();
  const { rows } = await tx.query<{
    warehouse_id: string;
    sku_id: string;
    quantity_on_hand: string;
    quantity_reserved: string;
  }>(
    `SELECT b.warehouse_id, b.sku_id, b.quantity_on_hand::text, b.quantity_reserved::text
       FROM inventory_balances b
       JOIN unnest($1::uuid[], $2::uuid[]) AS x(warehouse_id, sku_id)
         ON x.warehouse_id = b.warehouse_id AND x.sku_id = b.sku_id
      ORDER BY b.warehouse_id, b.sku_id FOR UPDATE OF b`,
    [sorted.map((k) => k.slice(0, k.indexOf('|'))), sorted.map((k) => k.slice(k.indexOf('|') + 1))],
  );
  const found = new Map(rows.map((r) => [poolKey(r.warehouse_id, r.sku_id), r]));
  const out = new Map<string, { onHand: bigint; reserved: bigint }>();
  for (const k of sorted) {
    const r = found.get(k);
    out.set(k, {
      onHand: r === undefined ? 0n : (parseScaled(r.quantity_on_hand, QTY_SCALE) ?? 0n),
      reserved: r === undefined ? 0n : (parseScaled(r.quantity_reserved, QTY_SCALE) ?? 0n),
    });
  }
  return out;
}

/**
 * Kunci gudang, SKU, lalu semua pool sekaligus menurut urutan mesin, untuk transaksi yang memproses
 * banyak order: melepas atau mengalokasikan per order akan mengambil pool tidak berurutan (`14` §1).
 */
export async function lockStockPools(
  tx: PoolClient,
  scope: Pick<ReservationScope, 'tenantId' | 'companyId'>,
  pools: readonly { readonly warehouseId: string; readonly skuId: string }[],
): Promise<void> {
  if (pools.length === 0) return;
  const warehouses = pools.map((p) => p.warehouseId);
  const skus = pools.map((p) => p.skuId);
  await tx.query(
    `SELECT id FROM warehouses WHERE tenant_id = $1 AND company_id = $2 AND id = ANY($3::uuid[])
      ORDER BY id FOR SHARE`,
    [scope.tenantId, scope.companyId, [...new Set(warehouses)]],
  );
  await lockSkusForInventory(tx, [...new Set(skus)]);
  await tx.query(
    `SELECT 1 FROM inventory_balances
      WHERE tenant_id = $1 AND company_id = $2
        AND (warehouse_id, sku_id) IN (SELECT * FROM unnest($3::uuid[], $4::uuid[]))
      ORDER BY warehouse_id, sku_id FOR UPDATE`,
    [scope.tenantId, scope.companyId, warehouses, skus],
  );
}

/**
 * Reservasi atomik (FR-090): semua baris berhasil atau seluruh panggilan
 * `INSUFFICIENT_STOCK`. Satu reservasi per `(sourceId, warehouseId)`; baris
 * dengan pasangan sama digabung.
 */
export async function reserve(
  tx: PoolClient,
  scope: ReservationScope,
  rawInput: ReserveInput,
): Promise<ReservationRef[]> {
  const cid = scope.correlationId;
  // Id dinormalkan (B2 review #97): penggabungan dan pembandingan konsisten dengan DB.
  const input: ReserveInput = {
    ...rawInput,
    lines: (Array.isArray(rawInput.lines) ? rawInput.lines : []).map((l) => ({
      ...l,
      sourceId: String(l.sourceId).toLowerCase(),
      skuId: String(l.skuId).toLowerCase(),
      warehouseId: String(l.warehouseId).toLowerCase(),
    })),
  };
  if (input.sourceType !== 'ORDER_LINE')
    fail('VALIDATION_FAILED', cid, { sourceType: ['Hanya ORDER_LINE di R1a'] });
  if (!Array.isArray(input.lines) || input.lines.length === 0)
    fail('VALIDATION_FAILED', cid, { lines: ['Minimal satu baris'] });
  const merged = new Map<
    string,
    { sourceId: string; skuId: string; warehouseId: string; qty: bigint }
  >();
  input.lines.forEach((l, i) => {
    const q = parseScaled(l.qty, QTY_SCALE);
    if (
      !UUID_RE.test(l.sourceId) ||
      !UUID_RE.test(l.skuId) ||
      !UUID_RE.test(l.warehouseId) ||
      q === null ||
      q <= 0n
    ) {
      fail('VALIDATION_FAILED', cid, {
        [`lines.${i}`]: ['sourceId/skuId/warehouseId UUID; qty > 0, ≤ 6 desimal'],
      });
    }
    const key = `${l.sourceId}|${l.warehouseId}`;
    const prev = merged.get(key);
    if (prev !== undefined && prev.skuId !== l.skuId) {
      fail('VALIDATION_FAILED', cid, {
        [`lines.${i}.skuId`]: ['Satu sumber + gudang hanya satu SKU'],
      });
    }
    merged.set(key, {
      sourceId: l.sourceId,
      skuId: l.skuId,
      warehouseId: l.warehouseId,
      qty: (prev?.qty ?? 0n) + q,
    });
  });
  const lines = [...merged.values()];
  if (
    input.expiresAt !== undefined &&
    input.expiresAt !== null &&
    (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      input.expiresAt,
    ) ||
      Number.isNaN(Date.parse(input.expiresAt)))
  ) {
    fail('VALIDATION_FAILED', cid, { expiresAt: ['ISO 8601 dengan zona waktu'] });
  }

  // FOR SHARE gudang (+ SKU lewat katalog), cek di bawah lock.
  const warehouseIds = [...new Set(lines.map((l) => l.warehouseId))].sort();
  const { rows: whs } = await tx.query<{
    id: string;
    status: string;
    warehouse_type: string;
    is_sellable: boolean;
  }>(
    `SELECT id, status, warehouse_type, is_sellable FROM warehouses
      WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE`,
    [warehouseIds],
  );
  const whById = new Map(whs.map((w) => [w.id, w]));
  const skus = await lockSkusForInventory(
    tx,
    lines.map((l) => l.skuId),
  );
  const errors: Record<string, string[]> = {};
  for (const l of lines) {
    const w = whById.get(l.warehouseId);
    if (
      w === undefined ||
      w.status !== 'ACTIVE' ||
      w.warehouse_type !== 'PHYSICAL' ||
      !w.is_sellable
    ) {
      (errors.warehouseId ??= []).push(`Gudang ${l.warehouseId} tidak dapat direservasi`);
    }
    const s = skus.get(l.skuId);
    if (s === undefined || !s.trackInventory || s.status !== 'ACTIVE' || s.deleted) {
      (errors.skuId ??= []).push(`SKU ${l.skuId} tidak dapat direservasi`);
    }
  }
  if (Object.keys(errors).length > 0) fail('VALIDATION_FAILED', cid, errors);

  const pools = await lockPools(tx, [
    ...new Set(lines.map((l) => poolKey(l.warehouseId, l.skuId))),
  ]);
  for (const l of lines) {
    const p = pools.get(poolKey(l.warehouseId, l.skuId)) as { onHand: bigint; reserved: bigint };
    if (p.onHand - p.reserved < l.qty) {
      throw new AppError('INSUFFICIENT_STOCK', 'Stok tidak mencukupi', cid, {
        warehouseId: l.warehouseId,
        skuId: l.skuId,
      });
    }
    p.reserved += l.qty;
  }

  const refs: ReservationRef[] = lines.map((l) => ({
    reservationId: uuidv7(),
    sourceId: l.sourceId,
    warehouseId: l.warehouseId,
    skuId: l.skuId,
    qty: formatScaled(l.qty, QTY_SCALE),
  }));
  await tx.query(
    `INSERT INTO inventory_reservations (id, tenant_id, company_id, warehouse_id, sku_id, source_type,
       source_id, quantity, expires_at, created_by)
     SELECT r."reservationId", $1, $2, r."warehouseId", r."skuId", $3, r."sourceId", r.qty, $4, $5
       FROM jsonb_to_recordset($6::jsonb)
         AS r ("reservationId" uuid, "warehouseId" uuid, "skuId" uuid, "sourceId" uuid, qty numeric)`,
    [
      scope.tenantId,
      scope.companyId,
      input.sourceType,
      input.expiresAt ?? null,
      scope.userId ?? SYSTEM_ACTOR_ID,
      JSON.stringify(refs),
    ],
  );
  await tx.query(
    `UPDATE inventory_balances b
        SET quantity_reserved = r.reserved, version = b.version + 1, updated_at = now()
       FROM jsonb_to_recordset($3::jsonb) AS r (w uuid, s uuid, reserved numeric)
      WHERE b.tenant_id = $1 AND b.company_id = $2 AND b.warehouse_id = r.w AND b.sku_id = r.s`,
    [
      scope.tenantId,
      scope.companyId,
      JSON.stringify(
        [...pools].map(([k, p]) => ({
          w: k.slice(0, k.indexOf('|')),
          s: k.slice(k.indexOf('|') + 1),
          reserved: formatScaled(p.reserved, QTY_SCALE),
        })),
      ),
    ],
  );
  await appendEvent(tx, {
    eventId: uuidv7(),
    eventName: 'inventory.reserved',
    occurredAt: new Date(),
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    aggregateType: 'inventory_reservation',
    aggregateId: (refs[0] as ReservationRef).reservationId,
    correlationId: cid,
    actor:
      scope.userId === null
        ? { type: 'SYSTEM', id: SYSTEM_ACTOR_ID }
        : { type: 'USER', id: scope.userId },
    payload: { sourceType: input.sourceType, lines: refs },
  });
  return refs;
}

/** Reserved pool = SUM sisa reservasi `ACTIVE`; pool sudah dikunci pemanggil. */
async function refreshReserved(tx: PoolClient, keys: Iterable<string>): Promise<void> {
  const all = [...keys];
  await tx.query(
    `UPDATE inventory_balances b
        SET quantity_reserved = COALESCE((
              SELECT SUM(r.quantity_remaining) FROM inventory_reservations r
               WHERE r.warehouse_id = b.warehouse_id AND r.sku_id = b.sku_id AND r.status = 'ACTIVE'), 0),
            version = version + 1, updated_at = now()
       FROM unnest($1::uuid[], $2::uuid[]) AS x(warehouse_id, sku_id)
      WHERE b.warehouse_id = x.warehouse_id AND b.sku_id = x.sku_id`,
    [all.map((k) => k.slice(0, k.indexOf('|'))), all.map((k) => k.slice(k.indexOf('|') + 1))],
  );
}

async function appendReleasedEvents(
  tx: PoolClient,
  scope: ReservationScope,
  released: readonly { readonly id: string; readonly qty: string }[],
  reason: string,
): Promise<void> {
  await appendEvents(
    tx,
    released.map((input) => ({
      eventId: uuidv7(),
      eventName: 'inventory.reservation_released',
      occurredAt: new Date(),
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      aggregateType: 'inventory_reservation',
      aggregateId: input.id,
      correlationId: scope.correlationId,
      actor:
        scope.userId === null
          ? { type: 'SYSTEM', id: SYSTEM_ACTOR_ID }
          : { type: 'USER', id: scope.userId },
      payload: { reservationId: input.id, qty: input.qty, reason },
    })),
  );
}

/**
 * Lepas SELURUH sisa tiap reservasi (batal/expiry). Atomik: bila satu saja sudah
 * tidak `ACTIVE` atau tidak ada, seluruh panggilan `CONFLICT` (pelepasan ganda).
 */
export async function releaseReservations(
  tx: PoolClient,
  scope: ReservationScope,
  input: { readonly reservationIds: readonly string[]; readonly reason: string },
): Promise<void> {
  const cid = scope.correlationId;
  const ids = [...new Set(input.reservationIds.map((id) => String(id).toLowerCase()))];
  if (ids.length === 0 || ids.some((id) => !UUID_RE.test(id))) {
    fail('VALIDATION_FAILED', cid, { reservationIds: ['Minimal satu UUID'] });
  }
  if (typeof input.reason !== 'string' || input.reason.length === 0 || input.reason.length > 64) {
    fail('VALIDATION_FAILED', cid, { reason: ['Wajib, maksimal 64 karakter'] });
  }
  // Baca pool tanpa lock dulu untuk menentukan urutan lock pool (sama dengan reserve).
  const { rows: meta } = await tx.query<{ id: string; warehouse_id: string; sku_id: string }>(
    `SELECT id, warehouse_id, sku_id FROM inventory_reservations WHERE id = ANY($1::uuid[])`,
    [ids],
  );
  if (meta.length !== ids.length)
    throw new AppError('CONFLICT', 'Reservasi tidak ditemukan atau sudah dilepas', cid);
  const pools = await lockPools(tx, [
    ...new Set(meta.map((m) => poolKey(m.warehouse_id, m.sku_id))),
  ]);

  // Baris dikunci urut id; RETURNING memberi jumlah yang dilepas.
  const { rows: released } = await tx.query<{ id: string; qty: string }>(
    `WITH before AS (
       SELECT id, quantity_remaining FROM inventory_reservations
        WHERE id = ANY($1::uuid[]) AND status = 'ACTIVE' ORDER BY id FOR UPDATE
     )
     UPDATE inventory_reservations r
        SET quantity_released = r.quantity_released + before.quantity_remaining,
            status = 'CLOSED', updated_at = now()
       FROM before
      WHERE r.id = before.id
      RETURNING r.id, before.quantity_remaining::text AS qty`,
    [ids],
  );
  if (released.length !== ids.length)
    throw new AppError('CONFLICT', 'Reservasi tidak ditemukan atau sudah dilepas', cid);
  released.sort((a, b) => (a.id < b.id ? -1 : 1));
  await refreshReserved(tx, pools.keys());
  await appendReleasedEvents(tx, scope, released, input.reason);
}

/**
 * Lepas SEBAGIAN reservasi aktif (batal qty order, 3.1.12.5 butir 5, `11` §6); sisa 0 → `CLOSED`.
 * Atomik: qty melebihi sisa atau reservasi tidak `ACTIVE` → `CONFLICT` `RESERVATION_MISMATCH`.
 * Satu baris per reservasi. Urutan lock pool sama dengan `releaseReservations`.
 */
export async function releaseReservationQty(
  tx: PoolClient,
  scope: ReservationScope,
  input: {
    /** Qty skala 6, > 0. */
    readonly lines: readonly { readonly reservationId: string; readonly qty: bigint }[];
    readonly reason: string;
  },
): Promise<void> {
  const lines = [...input.lines].sort((a, b) =>
    a.reservationId < b.reservationId ? -1 : a.reservationId > b.reservationId ? 1 : 0,
  );
  if (lines.length === 0) return;
  const mismatch = (): AppError =>
    new AppError('CONFLICT', 'Reservasi tidak sesuai qty yang dilepas', scope.correlationId, {
      reason: 'RESERVATION_MISMATCH',
    });
  const { rows: meta } = await tx.query<{ id: string; warehouse_id: string; sku_id: string }>(
    `SELECT id, warehouse_id, sku_id FROM inventory_reservations WHERE id = ANY($1::uuid[])`,
    [lines.map((l) => l.reservationId)],
  );
  if (meta.length !== lines.length) throw mismatch();
  const pools = await lockPools(tx, [
    ...new Set(meta.map((m) => poolKey(m.warehouse_id, m.sku_id))),
  ]);
  for (const l of lines) {
    const res = await tx.query(
      `UPDATE inventory_reservations
          SET quantity_released = quantity_released + $2,
              status = CASE WHEN quantity_remaining = $2 THEN 'CLOSED' ELSE status END,
              updated_at = now()
        WHERE id = $1 AND status = 'ACTIVE' AND quantity_remaining >= $2`,
      [l.reservationId, formatScaled(l.qty, QTY_SCALE)],
    );
    if (res.rowCount !== 1) throw mismatch();
  }
  await refreshReserved(tx, pools.keys());
  await appendReleasedEvents(
    tx,
    scope,
    lines.map((l) => ({ id: l.reservationId, qty: formatScaled(l.qty, QTY_SCALE) })),
    input.reason,
  );
}

/**
 * Id reservasi `ACTIVE` untuk sumber tertentu (mis. line order). Untuk modul pemilik sumber
 * (order/payment) — tanpa permission, konteks company (RLS). Kontrak R1a `10` §1.
 */
export async function listActiveReservationIdsForSource(
  tx: PoolClient,
  input: { readonly sourceType: ReservationSourceType; readonly sourceIds: readonly string[] },
): Promise<string[]> {
  if (input.sourceIds.length === 0) return [];
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM inventory_reservations
      WHERE source_type = $1 AND source_id = ANY($2::uuid[]) AND status = 'ACTIVE'
      ORDER BY id`,
    [input.sourceType, input.sourceIds.map((id) => id.toLowerCase())],
  );
  return rows.map((r) => r.id);
}

/**
 * Gudang `PHYSICAL` + `ACTIVE` company konteks (default dulu, lalu kode), tanpa syarat sellable.
 * Cadangan untuk fulfillment order tanpa line ber-stok bila tidak ada gudang sellable lagi
 * setelah order ditempatkan (`11` §4.2): uang sudah diterima, fulfillment tetap dibuat.
 */
export async function listActivePhysicalWarehouseIds(tx: PoolClient): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM warehouses
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND warehouse_type = 'PHYSICAL' AND status = 'ACTIVE'
      ORDER BY is_default DESC, code, id`,
  );
  return rows.map((r) => r.id);
}

/** Kode dan nama gudang untuk ditampilkan modul lain (konteks company, RLS; tanpa permission). */
export async function warehouseLabels(
  tx: PoolClient,
  ids: readonly string[],
): Promise<Map<string, { readonly code: string; readonly name: string }>> {
  if (ids.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; code: string; name: string }>(
    `SELECT id, code, name FROM warehouses WHERE id = ANY($1::uuid[])`,
    [[...new Set(ids)]],
  );
  return new Map(rows.map((r) => [r.id, { code: r.code, name: r.name }]));
}

/** Kode lokasi untuk ditampilkan (konteks company, RLS; tanpa permission). */
export async function locationLabels(
  tx: PoolClient,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; code: string }>(
    `SELECT id, code FROM warehouse_locations WHERE id = ANY($1::uuid[])`,
    [[...new Set(ids)]],
  );
  return new Map(rows.map((r) => [r.id, r.code]));
}

/** Reservasi aktif beserta sisa qty (`quantity_remaining`), untuk pembuatan fulfillment (`11` §4.2). */
export interface ActiveReservation {
  readonly reservationId: string;
  readonly sourceId: string;
  readonly warehouseId: string;
  readonly skuId: string;
  readonly remaining: string;
}

/**
 * Reservasi `ACTIVE` untuk sumber tertentu, urut `id`. Tanpa permission, konteks company (RLS);
 * pemanggil (modul Fulfillment) sudah mengunci order pemilik sumber.
 */
export async function listActiveReservationsForSource(
  tx: PoolClient,
  input: { readonly sourceType: ReservationSourceType; readonly sourceIds: readonly string[] },
): Promise<ActiveReservation[]> {
  if (input.sourceIds.length === 0) return [];
  const { rows } = await tx.query<{
    id: string;
    source_id: string;
    warehouse_id: string;
    sku_id: string;
    remaining: string;
  }>(
    `SELECT id, source_id, warehouse_id, sku_id, quantity_remaining::text AS remaining
       FROM inventory_reservations
      WHERE source_type = $1 AND source_id = ANY($2::uuid[]) AND status = 'ACTIVE'
        AND quantity_remaining > 0
      ORDER BY id`,
    [input.sourceType, input.sourceIds.map((id) => id.toLowerCase())],
  );
  return rows.map((r) => ({
    reservationId: r.id,
    sourceId: r.source_id,
    warehouseId: r.warehouse_id,
    skuId: r.sku_id,
    remaining: r.remaining,
  }));
}

/** Sisa qty reservasi `ACTIVE` per id (Invariant R, `11` §2.2); id tidak aktif tidak ada di peta. */
export async function activeReservationRemaining(
  tx: PoolClient,
  reservationIds: readonly string[],
): Promise<Map<string, string>> {
  if (reservationIds.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; remaining: string }>(
    `SELECT id, quantity_remaining::text AS remaining FROM inventory_reservations
      WHERE id = ANY($1::uuid[]) AND status = 'ACTIVE'`,
    [reservationIds],
  );
  return new Map(rows.map((r) => [r.id, r.remaining]));
}

/** Order `CONFIRMED`: kosongkan `expires_at` reservasi aktif (3.1.12.5 butir 6). */
export async function clearReservationExpiry(
  tx: PoolClient,
  input: { readonly sourceType: ReservationSourceType; readonly sourceIds: readonly string[] },
): Promise<number> {
  const res = await tx.query(
    `UPDATE inventory_reservations SET expires_at = NULL, updated_at = now()
      WHERE source_type = $1 AND source_id = ANY($2::uuid[]) AND status = 'ACTIVE' AND expires_at IS NOT NULL`,
    [input.sourceType, input.sourceIds.map((id) => id.toLowerCase())],
  );
  return res.rowCount ?? 0;
}

export interface AvailabilityRow {
  readonly skuId: string;
  readonly warehouseId: string;
  readonly available: string;
}

/**
 * Ketersediaan jual (tanpa lock): hanya gudang PHYSICAL, sellable, ACTIVE.
 * Fondasi procedure `inventory.getAvailability` ber-channel (S2/S4, DEF-R1A-18).
 */
export async function getAvailability(
  tx: PoolClient,
  input: { readonly skuIds: readonly string[]; readonly warehouseIds?: readonly string[] },
): Promise<AvailabilityRow[]> {
  const { rows } = await tx.query<{ sku_id: string; warehouse_id: string; available: string }>(
    `SELECT b.sku_id, b.warehouse_id, b.quantity_available::text AS available
       FROM inventory_balances b
       JOIN warehouses w ON w.tenant_id = b.tenant_id AND w.company_id = b.company_id AND w.id = b.warehouse_id
      WHERE b.sku_id = ANY($1::uuid[])
        -- Pertahanan berlapis: walau dipanggil lewat koneksi privileged, hanya company konteks.
        AND b.company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND ($2::uuid[] IS NULL OR b.warehouse_id = ANY($2::uuid[]))
        AND w.warehouse_type = 'PHYSICAL' AND w.is_sellable AND w.status = 'ACTIVE'
      ORDER BY b.sku_id, b.warehouse_id`,
    [
      input.skuIds.map((id) => id.toLowerCase()),
      input.warehouseIds?.map((id) => id.toLowerCase()) ?? null,
    ],
  );
  return rows.map((r) => ({
    skuId: r.sku_id,
    warehouseId: r.warehouse_id,
    available: r.available,
  }));
}

/**
 * Gudang default company konteks yang dapat dijual (PHYSICAL, sellable, ACTIVE), atau
 * `null`. Nilai default `fulfillment.warehouse_priority` sampai parameter itu punya
 * penyimpanan (kontrak R1a `08` §4.3, DEF-R1A-51).
 */
export async function getDefaultSellableWarehouseId(tx: PoolClient): Promise<string | null> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM warehouses
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND is_default AND warehouse_type = 'PHYSICAL' AND is_sellable AND status = 'ACTIVE'
      LIMIT 1`,
  );
  return rows[0]?.id ?? null;
}

/**
 * Daftar gudang efektif storefront (kontrak R1a `11` §2.7, §3): kandidat (parameter
 * `fulfillment.warehouse_priority`) difilter `PHYSICAL`, `is_sellable`, `ACTIVE`, urutan
 * dipertahankan; kosong → gudang default company bila sellable; selain itu `[]`.
 */
export async function resolveSellableWarehouses(
  tx: PoolClient,
  candidates: readonly string[],
): Promise<string[]> {
  const out = await listSellableWarehouseIds(tx, candidates);
  if (out.length > 0) return out;
  const fallback = await getDefaultSellableWarehouseId(tx);
  return fallback === null ? [] : [fallback];
}

/**
 * Gudang company konteks yang `PHYSICAL`, sellable, dan `ACTIVE` di antara `ids`, urutan
 * kemunculan pertama dipertahankan (tanpa fallback). `lock`: `FOR SHARE` (urut id) supaya status
 * tidak berubah sampai transaksi selesai.
 */
export async function listSellableWarehouseIds(
  tx: PoolClient,
  ids: readonly string[],
  lock = false,
): Promise<string[]> {
  const wanted = [...new Set(ids.map((c) => c.toLowerCase()).filter((c) => UUID_RE.test(c)))];
  if (wanted.length === 0) return [];
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM warehouses
      WHERE id = ANY($1::uuid[])
        AND company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND warehouse_type = 'PHYSICAL' AND is_sellable AND status = 'ACTIVE'
      ORDER BY id${lock ? ' FOR SHARE' : ''}`,
    [wanted],
  );
  const ok = new Set(rows.map((r) => r.id));
  return wanted.filter((id) => ok.has(id));
}

export interface AllocateInput {
  readonly sourceType: ReservationSourceType;
  /** Daftar gudang efektif berurutan (hasil `resolveSellableWarehouses`). */
  readonly warehouseIds: readonly string[];
  readonly expiresAt?: string | null;
  /** Urut `line_no`; satu baris per sumber. */
  readonly lines: readonly {
    readonly sourceId: string;
    readonly skuId: string;
    readonly qty: string;
  }[];
}

export interface AllocationResult {
  readonly refs: readonly ReservationRef[];
  /** Gudang pertama yang dipakai tiap sumber (`order_lines.warehouse_id`, `11` §2.4). */
  readonly firstWarehouse: ReadonlyMap<string, string>;
}

/**
 * Alokasi gudang berprioritas (FR-075, 3.1.10.2, kontrak R1a `11` §3): per baris, gudang
 * pertama yang cukup → satu reservasi; tidak ada → dipecah mengikuti urutan; total kurang →
 * `INSUFFICIENT_STOCK` (`details.skuId`) untuk seluruh panggilan. Lock semua kandidat sekaligus
 * dengan urutan mesin (gudang `FOR SHARE` → SKU → pool urut `(warehouse_id, sku_id)`), lalu
 * reservasi di-insert lewat `reserve` (lock ulang di transaksi yang sama tidak menambah lock).
 */
export async function allocateReservations(
  tx: PoolClient,
  scope: ReservationScope,
  input: AllocateInput,
): Promise<AllocationResult> {
  const cid = scope.correlationId;
  if (input.lines.length === 0) return { refs: [], firstWarehouse: new Map() };
  // Kunci gudang lebih dulu (urutan mesin) dan saring ulang di bawah lock: gudang yang berubah
  // status setelah daftar efektif dihitung dilewati, bukan menggagalkan reservasi.
  const warehouses = await listSellableWarehouseIds(tx, input.warehouseIds, true);
  if (warehouses.length === 0) {
    throw new AppError('INSUFFICIENT_STOCK', 'Stok tidak mencukupi', cid, {
      skuId: input.lines[0]?.skuId.toLowerCase(),
    });
  }
  const lines = input.lines.map((l) => {
    const q = parseScaled(l.qty, QTY_SCALE);
    if (!UUID_RE.test(l.sourceId) || !UUID_RE.test(l.skuId) || q === null || q <= 0n) {
      fail('VALIDATION_FAILED', cid, { lines: ['sourceId/skuId UUID; qty > 0, ≤ 6 desimal'] });
    }
    return { sourceId: l.sourceId.toLowerCase(), skuId: l.skuId.toLowerCase(), qty: q };
  });
  await lockSkusForInventory(
    tx,
    lines.map((l) => l.skuId),
  );
  const keys = new Set<string>();
  for (const w of warehouses) for (const l of lines) keys.add(poolKey(w, l.skuId));
  const pools = await lockPools(tx, [...keys]);
  const avail = new Map<string, bigint>();
  for (const [k, p] of pools) avail.set(k, p.onHand - p.reserved);

  const planned: ReserveLine[] = [];
  const firstWarehouse = new Map<string, string>();
  for (const l of lines) {
    const take = (w: string, q: bigint): void => {
      const k = poolKey(w, l.skuId);
      avail.set(k, (avail.get(k) ?? 0n) - q);
      planned.push({
        sourceId: l.sourceId,
        skuId: l.skuId,
        warehouseId: w,
        qty: formatScaled(q, QTY_SCALE),
      });
      if (!firstWarehouse.has(l.sourceId)) firstWarehouse.set(l.sourceId, w);
    };
    const whole = warehouses.find((w) => (avail.get(poolKey(w, l.skuId)) ?? 0n) >= l.qty);
    if (whole !== undefined) {
      take(whole, l.qty);
      continue;
    }
    let rest = l.qty;
    const parts: [string, bigint][] = [];
    for (const w of warehouses) {
      const a = avail.get(poolKey(w, l.skuId)) ?? 0n;
      if (a <= 0n) continue;
      const q = a < rest ? a : rest;
      parts.push([w, q]);
      rest -= q;
      if (rest === 0n) break;
    }
    if (rest > 0n) {
      throw new AppError('INSUFFICIENT_STOCK', 'Stok tidak mencukupi', cid, { skuId: l.skuId });
    }
    for (const [w, q] of parts) take(w, q);
  }
  const refs = await reserve(tx, scope, {
    sourceType: input.sourceType,
    expiresAt: input.expiresAt ?? null,
    lines: planned,
  });
  return { refs, firstWarehouse };
}
