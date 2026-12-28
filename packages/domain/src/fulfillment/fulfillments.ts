/**
 * Fulfillment (modul Fulfillment) — kontrak R1a `11` §2.1–§2.3, §4 (S7a, DEC-R1A-40..42).
 *
 * Pemilik `fulfillments`, `fulfillment_lines`, `fulfillment_events`. Modul ini tidak memanggil
 * Order (DEF-R1A-87): orkestrator di `order/fulfillment-flow.ts` mengunci order lebih dulu
 * (`11` §1.2) lalu memanggil fungsi-fungsi di sini dalam transaksi yang sama, meneruskan data
 * order yang dibutuhkan sebagai input. Fungsi di sini tidak memeriksa permission.
 */
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import { NEXT_VERSION } from '../catalog/mutation.js';
import { formatScaled, parseScaled, QTY_SCALE } from '../inventory/decimal.js';
import {
  activeReservationRemaining,
  listActiveReservationsForSource,
  releaseReservationQty,
} from '../inventory/reservations.js';
import { allocateDocumentNumbers, ensureDocumentSequence } from '../provisioning/sequence.js';

export const FULFILLMENT_STATUSES = [
  'PENDING',
  'ALLOCATED',
  'PICKING',
  'PACKED',
  'HANDED_OVER',
  'EXCEPTION',
  'CANCELLED',
] as const;
export type FulfillmentStatus = (typeof FULFILLMENT_STATUSES)[number];

const SYSTEM_ACTOR_ID = '00000000-0000-7000-8000-000000000000';

/** Aktor perubahan fulfillment: user staf, atau sistem (konfirmasi tanpa user). */
export type FulfillmentActor =
  { readonly type: 'USER'; readonly id: string } | { readonly type: 'SYSTEM' };

export interface FulfillmentScope {
  readonly tenantId: string;
  readonly companyId: string;
  readonly correlationId: string;
}

export interface FulfillmentRow {
  readonly id: string;
  readonly orderId: string;
  readonly warehouseId: string;
  readonly fulfillmentNumber: string;
  readonly status: FulfillmentStatus;
  readonly splitFromId: string | null;
  readonly exceptionReason: string | null;
  readonly handedOverAt: Date | null;
  readonly inventoryPostingId: string | null;
  readonly salesInvoiceId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface FulfillmentLineRow {
  readonly id: string;
  readonly fulfillmentId: string;
  readonly orderLineId: string;
  readonly skuId: string;
  readonly qty: string;
  readonly qtyCancelled: string;
  readonly reservationId: string | null;
}

interface DbFulfillment {
  id: string;
  order_id: string;
  warehouse_id: string;
  fulfillment_number: string;
  status: FulfillmentStatus;
  split_from_id: string | null;
  exception_reason: string | null;
  handed_over_at: Date | null;
  inventory_posting_id: string | null;
  sales_invoice_id: string | null;
  created_at: Date;
  updated_at: Date;
}

const F_COLUMNS = `id, order_id, warehouse_id, fulfillment_number, status, split_from_id,
  exception_reason, handed_over_at, inventory_posting_id, sales_invoice_id, created_at, updated_at`;

const toRow = (r: DbFulfillment): FulfillmentRow => ({
  id: r.id,
  orderId: r.order_id,
  warehouseId: r.warehouse_id,
  fulfillmentNumber: r.fulfillment_number,
  status: r.status,
  splitFromId: r.split_from_id,
  exceptionReason: r.exception_reason,
  handedOverAt: r.handed_over_at,
  inventoryPostingId: r.inventory_posting_id,
  salesInvoiceId: r.sales_invoice_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const L_COLUMNS = `id, fulfillment_id, order_line_id, sku_id, qty::text AS qty,
  qty_cancelled::text AS qty_cancelled, reservation_id`;

interface DbLine {
  id: string;
  fulfillment_id: string;
  order_line_id: string;
  sku_id: string;
  qty: string;
  qty_cancelled: string;
  reservation_id: string | null;
}

const toLine = (r: DbLine): FulfillmentLineRow => ({
  id: r.id,
  fulfillmentId: r.fulfillment_id,
  orderLineId: r.order_line_id,
  skuId: r.sku_id,
  qty: r.qty,
  qtyCancelled: r.qty_cancelled,
  reservationId: r.reservation_id,
});

const q6 = (v: string): bigint => parseScaled(v, QTY_SCALE) ?? 0n;

/** Qty efektif baris = `qty − qty_cancelled` (`11` §2.2), skala 6. */
export const effectiveQty = (l: FulfillmentLineRow): bigint => q6(l.qty) - q6(l.qtyCancelled);

// ---------------------------------------------------------------------------
// Baca dan kunci
// ---------------------------------------------------------------------------

/** Order dan gudang satu fulfillment (tanpa lock), untuk otorisasi dan urutan lock. */
export async function findFulfillmentRef(
  tx: PoolClient,
  fulfillmentId: string,
): Promise<{ orderId: string; warehouseId: string } | null> {
  const { rows } = await tx.query<{ order_id: string; warehouse_id: string }>(
    `SELECT order_id, warehouse_id FROM fulfillments WHERE id = $1`,
    [fulfillmentId.toLowerCase()],
  );
  const r = rows[0];
  return r === undefined ? null : { orderId: r.order_id, warehouseId: r.warehouse_id };
}

/**
 * Kunci semua fulfillment order (urut `id`) lalu barisnya (`11` §1.2 butir 2). Order sudah
 * dikunci pemanggil.
 */
export async function lockOrderFulfillments(
  tx: PoolClient,
  orderId: string,
): Promise<{ fulfillments: FulfillmentRow[]; lines: FulfillmentLineRow[] }> {
  const { rows } = await tx.query<DbFulfillment>(
    `SELECT ${F_COLUMNS} FROM fulfillments WHERE order_id = $1 ORDER BY id FOR UPDATE`,
    [orderId],
  );
  const { rows: lines } = await tx.query<DbLine>(
    `SELECT ${L_COLUMNS} FROM fulfillment_lines WHERE order_id = $1 ORDER BY id FOR UPDATE`,
    [orderId],
  );
  return { fulfillments: rows.map(toRow), lines: lines.map(toLine) };
}

/** Semua fulfillment order dan barisnya, tanpa lock (bacaan). */
export async function readOrderFulfillments(
  tx: PoolClient,
  orderId: string,
): Promise<{ fulfillments: FulfillmentRow[]; lines: FulfillmentLineRow[] }> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM fulfillments WHERE order_id = $1`,
    [orderId],
  );
  return readFulfillments(
    tx,
    rows.map((r) => r.id),
  );
}

/**
 * Klausa SQL "order (`alias.id`) punya fulfillment di gudang `param`" untuk filter scope gudang
 * milik Order (`11` §4.1); satu sumber supaya Order tidak menulis query tabel fulfillment.
 */
export const orderInWarehousesSql = (orderIdSql: string, param: string): string =>
  `EXISTS (SELECT 1 FROM fulfillments fw
     WHERE fw.order_id = ${orderIdSql} AND fw.warehouse_id = ANY(${param}::uuid[]))`;

/** Order line yang punya baris fulfillment di gudang tertentu. */
export async function orderLineIdsInWarehouses(
  tx: PoolClient,
  orderId: string,
  warehouseIds: readonly string[],
): Promise<Set<string>> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT DISTINCT l.order_line_id AS id
       FROM fulfillment_lines l
       JOIN fulfillments f ON f.id = l.fulfillment_id AND f.company_id = l.company_id
      WHERE f.order_id = $1 AND f.warehouse_id = ANY($2::uuid[])`,
    [orderId, warehouseIds],
  );
  return new Set(rows.map((r) => r.id));
}

/** Fulfillment + baris (tanpa lock). */
export async function readFulfillments(
  tx: PoolClient,
  ids: readonly string[],
): Promise<{ fulfillments: FulfillmentRow[]; lines: FulfillmentLineRow[] }> {
  if (ids.length === 0) return { fulfillments: [], lines: [] };
  const { rows } = await tx.query<DbFulfillment>(
    `SELECT ${F_COLUMNS} FROM fulfillments WHERE id = ANY($1::uuid[])`,
    [ids],
  );
  const { rows: lines } = await tx.query<DbLine>(
    `SELECT ${L_COLUMNS} FROM fulfillment_lines WHERE fulfillment_id = ANY($1::uuid[])
      ORDER BY created_at, id`,
    [ids],
  );
  return { fulfillments: rows.map(toRow), lines: lines.map(toLine) };
}

export interface FulfillmentEventRow {
  readonly id: string;
  readonly eventType: string;
  readonly fromStatus: string | null;
  readonly toStatus: string | null;
  readonly actorType: string;
  readonly actorId: string | null;
  readonly reason: string | null;
  readonly data: Record<string, unknown>;
  readonly occurredAt: Date;
}

export async function listFulfillmentEvents(
  tx: PoolClient,
  fulfillmentId: string,
): Promise<FulfillmentEventRow[]> {
  const { rows } = await tx.query<{
    id: string;
    event_type: string;
    from_status: string | null;
    to_status: string | null;
    actor_type: string;
    actor_id: string | null;
    reason: string | null;
    data: Record<string, unknown>;
    occurred_at: Date;
  }>(
    `SELECT id, event_type, from_status, to_status, actor_type, actor_id, reason, data, occurred_at
       FROM fulfillment_events WHERE fulfillment_id = $1 ORDER BY occurred_at, id`,
    [fulfillmentId],
  );
  return rows.map((r) => ({
    id: r.id,
    eventType: r.event_type,
    fromStatus: r.from_status,
    toStatus: r.to_status,
    actorType: r.actor_type,
    actorId: r.actor_id,
    reason: r.reason,
    data: r.data,
    occurredAt: r.occurred_at,
  }));
}

export interface FulfillmentPageInput {
  readonly status?: FulfillmentStatus;
  /** `null` = semua gudang. */
  readonly warehouseIds: readonly string[] | null;
  /** `null` = semua order. */
  readonly orderIds: readonly string[] | null;
  readonly cursor?: string;
  readonly limit: number;
}

/** Halaman fulfillment terbaru dulu (`created_at DESC, id DESC`); kursor = id terakhir. */
export async function pageFulfillments(
  tx: PoolClient,
  input: FulfillmentPageInput,
): Promise<{ rows: FulfillmentRow[]; nextCursor: string | null }> {
  const params: unknown[] = [];
  const where: string[] = ['true'];
  const add = (sql: string, value: unknown): void => {
    params.push(value);
    where.push(sql.replace('$?', `$${String(params.length)}`));
  };
  if (input.status !== undefined) add('status = $?', input.status);
  if (input.warehouseIds !== null) add('warehouse_id = ANY($?::uuid[])', input.warehouseIds);
  if (input.orderIds !== null) add('order_id = ANY($?::uuid[])', input.orderIds);
  if (input.cursor !== undefined) {
    add(
      '(created_at, id) < (SELECT c.created_at, c.id FROM fulfillments c WHERE c.id = $?)',
      input.cursor.toLowerCase(),
    );
  }
  params.push(input.limit + 1);
  const { rows } = await tx.query<DbFulfillment>(
    `SELECT ${F_COLUMNS} FROM fulfillments
      WHERE ${where.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT $${String(params.length)}`,
    params,
  );
  const page = rows.slice(0, input.limit).map(toRow);
  return {
    rows: page,
    nextCursor: rows.length > input.limit ? (page.at(-1)?.id ?? null) : null,
  };
}

/** Fulfillment hasil pecah dari `fulfillmentId` (urut pembuatan). */
export async function listSplitChildren(tx: PoolClient, fulfillmentId: string): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM fulfillments WHERE split_from_id = $1 ORDER BY created_at, id`,
    [fulfillmentId],
  );
  return rows.map((r) => r.id);
}

/** Qty per order line yang belum diserahkan dan belum batal (batas `order.cancelLines`, `11` §6). */
export async function openQtyByOrderLine(
  tx: PoolClient,
  orderId: string,
): Promise<Map<string, string>> {
  const { rows } = await tx.query<{ order_line_id: string; qty: string }>(
    `SELECT l.order_line_id, sum(l.qty - l.qty_cancelled)::text AS qty
       FROM fulfillments f
       JOIN fulfillment_lines l ON l.fulfillment_id = f.id AND l.company_id = f.company_id
      WHERE f.order_id = $1 AND f.status NOT IN ('HANDED_OVER', 'CANCELLED')
      GROUP BY l.order_line_id`,
    [orderId],
  );
  return new Map(rows.map((r) => [r.order_line_id, r.qty]));
}

/** Σ qty efektif per order line dari fulfillment non-`CANCELLED` (Invariant Q, `11` §2.2). */
export async function effectiveQtyByOrderLine(
  tx: PoolClient,
  orderId: string,
): Promise<Map<string, bigint>> {
  const { rows } = await tx.query<{ order_line_id: string; qty: string }>(
    `SELECT l.order_line_id, sum(l.qty - l.qty_cancelled)::text AS qty
       FROM fulfillment_lines l
       JOIN fulfillments f ON f.id = l.fulfillment_id AND f.company_id = l.company_id
      WHERE l.order_id = $1 AND f.status <> 'CANCELLED'
      GROUP BY l.order_line_id`,
    [orderId],
  );
  return new Map(rows.map((r) => [r.order_line_id, q6(r.qty)]));
}

// ---------------------------------------------------------------------------
// Tulis
// ---------------------------------------------------------------------------

async function allocateNumbers(
  tx: PoolClient,
  scope: FulfillmentScope,
  count: number,
): Promise<string[]> {
  const { rows } = await tx.query<{ y: string }>(
    `SELECT to_char((now() AT TIME ZONE timezone)::date, 'YYYY') AS y FROM companies WHERE id = $1`,
    [scope.companyId],
  );
  const year = (rows[0] as { y: string }).y;
  const prefix = `FUL-${year}-`;
  await ensureDocumentSequence(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    docType: 'FULFILLMENT',
    periodKey: year,
    prefix,
    createdBy: SYSTEM_ACTOR_ID,
  });
  const out = await allocateDocumentNumbers(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    docType: 'FULFILLMENT',
    periodKey: year,
    prefix,
    count,
  });
  return out.map((n) => n.formatted);
}

const actorId = (a: FulfillmentActor): string => (a.type === 'USER' ? a.id : SYSTEM_ACTOR_ID);

async function insertFulfillment(
  tx: PoolClient,
  scope: FulfillmentScope,
  input: {
    readonly id: string;
    readonly orderId: string;
    readonly warehouseId: string;
    readonly number: string;
    readonly splitFromId: string | null;
    readonly actor: FulfillmentActor;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO fulfillments (id, tenant_id, company_id, order_id, warehouse_id,
        fulfillment_number, split_from_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      input.id,
      scope.tenantId,
      scope.companyId,
      input.orderId,
      input.warehouseId,
      input.number,
      input.splitFromId,
      actorId(input.actor),
    ],
  );
}

interface FulfillmentLineInsert {
  readonly fulfillmentId: string;
  readonly orderId: string;
  readonly orderLineId: string;
  readonly skuId: string;
  readonly qty: string;
  readonly reservationId: string | null;
}

async function insertLines(
  tx: PoolClient,
  scope: FulfillmentScope,
  lines: readonly FulfillmentLineInsert[],
): Promise<void> {
  if (lines.length === 0) return;
  await tx.query(
    `INSERT INTO fulfillment_lines (id, tenant_id, company_id, fulfillment_id, order_id,
        order_line_id, sku_id, qty, reservation_id)
     SELECT r.id, $1, $2, r."fulfillmentId", r."orderId", r."orderLineId", r."skuId", r.qty,
            r."reservationId"
       FROM jsonb_to_recordset($3::jsonb)
         AS r (ord int, id uuid, "fulfillmentId" uuid, "orderId" uuid, "orderLineId" uuid,
               "skuId" uuid, qty numeric, "reservationId" uuid)
      ORDER BY r.ord`,
    [
      scope.tenantId,
      scope.companyId,
      JSON.stringify(lines.map((l, ord) => ({ ...l, ord, id: uuidv7() }))),
    ],
  );
}

export async function appendFulfillmentEvent(
  tx: PoolClient,
  scope: FulfillmentScope,
  input: {
    readonly fulfillmentId: string;
    readonly eventType: 'STATUS' | 'SPLIT' | 'QTY_CANCELLED';
    readonly fromStatus: string | null;
    readonly toStatus: string | null;
    readonly actor: FulfillmentActor;
    readonly reason?: string | null;
    readonly data?: Record<string, unknown>;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO fulfillment_events (id, tenant_id, company_id, fulfillment_id, event_type,
        from_status, to_status, actor_type, actor_id, reason, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
    [
      uuidv7(),
      scope.tenantId,
      scope.companyId,
      input.fulfillmentId,
      input.eventType,
      input.fromStatus,
      input.toStatus,
      input.actor.type,
      input.actor.type === 'USER' ? input.actor.id : null,
      input.reason ?? null,
      JSON.stringify(input.data ?? {}),
    ],
  );
}

/** Baris order yang diteruskan orkestrator untuk pembuatan fulfillment (`11` §4.2). */
export interface OrderLineForFulfillment {
  readonly orderLineId: string;
  readonly skuId: string;
  readonly trackInventory: boolean;
  /** Qty efektif line (`qty − qty_cancelled`). */
  readonly qty: string;
}

/**
 * Pembuatan otomatis saat order dikonfirmasi (`11` §4.2, DEC-R1A-42): satu fulfillment
 * `PENDING` per gudang reservasi aktif; baris tanpa stok ke fulfillment pertama (urut
 * `warehouseOrder`); order tanpa line ber-stok → satu fulfillment di `warehouseOrder[0]`.
 * Idempotent: order yang sudah punya fulfillment tidak dibuatkan lagi (hasil `null`).
 * Tanpa gudang efektif dipakai `fallbackWarehouseIds` (gudang fisik aktif, bukan sellable).
 */
export async function createFulfillmentsForOrder(
  tx: PoolClient,
  scope: FulfillmentScope,
  input: {
    readonly orderId: string;
    readonly lines: readonly OrderLineForFulfillment[];
    /** Gudang efektif storefront (prioritas tersaring, `11` §2.7). */
    readonly warehouseOrder: readonly string[];
    /** Cadangan bila `warehouseOrder` kosong dan order tanpa line ber-stok. */
    readonly fallbackWarehouseIds: readonly string[];
    readonly actor: FulfillmentActor;
  },
): Promise<string[] | null> {
  const existing = await tx.query(`SELECT 1 FROM fulfillments WHERE order_id = $1 LIMIT 1`, [
    input.orderId,
  ]);
  if ((existing.rowCount ?? 0) > 0) return null;
  const tracked = input.lines.filter((l) => l.trackInventory);
  const untracked = input.lines.filter((l) => !l.trackInventory && q6(l.qty) > 0n);
  const reservations = await listActiveReservationsForSource(tx, {
    sourceType: 'ORDER_LINE',
    sourceIds: tracked.map((l) => l.orderLineId),
  });
  const skuOf = new Map(input.lines.map((l) => [l.orderLineId, l.skuId]));
  // Gudang urut prioritas; gudang reservasi di luar daftar menyusul (urut id).
  const rank = (w: string): number => {
    const i = input.warehouseOrder.indexOf(w);
    return i === -1 ? input.warehouseOrder.length : i;
  };
  const warehouses = [...new Set(reservations.map((r) => r.warehouseId))].sort(
    (a, b) => rank(a) - rank(b) || a.localeCompare(b),
  );
  if (warehouses.length === 0) {
    if (untracked.length === 0) return [];
    const first = input.warehouseOrder[0] ?? input.fallbackWarehouseIds[0];
    if (first === undefined) {
      throw new AppError(
        'INTEGRATION_NOT_CONFIGURED',
        'Tidak ada gudang yang dapat dipakai untuk fulfillment',
        scope.correlationId,
      );
    }
    warehouses.push(first);
  }
  // SKU tanpa stok ke fulfillment pertama yang gudangnya masih di daftar efektif; bila tidak
  // ada (semua gudang reservasi sudah tidak sellable), ke fulfillment pertama.
  const untrackedAt = Math.max(
    0,
    warehouses.findIndex((w) => input.warehouseOrder.includes(w)),
  );
  const numbers = await allocateNumbers(tx, scope, warehouses.length);
  const ids: string[] = [];
  for (const [i, warehouseId] of warehouses.entries()) {
    const id = uuidv7();
    ids.push(id);
    await insertFulfillment(tx, scope, {
      id,
      orderId: input.orderId,
      warehouseId,
      number: numbers[i] as string,
      splitFromId: null,
      actor: input.actor,
    });
    const seen = new Set<string>();
    const lines: FulfillmentLineInsert[] = [];
    for (const r of reservations.filter((x) => x.warehouseId === warehouseId)) {
      // Satu reservasi per (line, gudang) dari alokasi (`allocateReservations`); lebih dari satu
      // = data tidak konsisten, dan konfirmasi ditolak. Perubahan alokator wajib menjaga ini.
      if (seen.has(r.sourceId) || skuOf.get(r.sourceId) !== r.skuId) {
        throw new AppError('CONFLICT', 'Reservasi order tidak konsisten', scope.correlationId, {
          reason: 'RESERVATION_MISMATCH',
        });
      }
      seen.add(r.sourceId);
      lines.push({
        fulfillmentId: id,
        orderId: input.orderId,
        orderLineId: r.sourceId,
        skuId: r.skuId,
        qty: r.remaining,
        reservationId: r.reservationId,
      });
    }
    if (i === untrackedAt) {
      for (const l of untracked) {
        lines.push({
          fulfillmentId: id,
          orderId: input.orderId,
          orderLineId: l.orderLineId,
          skuId: l.skuId,
          qty: l.qty,
          reservationId: null,
        });
      }
    }
    await insertLines(tx, scope, lines);
    await appendFulfillmentEvent(tx, scope, {
      fulfillmentId: id,
      eventType: 'STATUS',
      fromStatus: null,
      toStatus: 'PENDING',
      actor: input.actor,
    });
  }
  return ids;
}

/**
 * Transisi status satu fulfillment (penjaga DB `fulfillments_transition`) + event `STATUS`.
 * Fulfillment sudah dikunci pemanggil.
 */
export async function changeFulfillmentStatus(
  tx: PoolClient,
  scope: FulfillmentScope,
  input: {
    readonly fulfillment: FulfillmentRow;
    readonly to: FulfillmentStatus;
    readonly exceptionReason?: string | null;
    readonly actor: FulfillmentActor;
  },
): Promise<void> {
  const reason = input.to === 'EXCEPTION' ? (input.exceptionReason ?? null) : null;
  await tx.query(
    `UPDATE fulfillments SET status = $2, exception_reason = $3, updated_at = ${NEXT_VERSION}
      WHERE id = $1`,
    [input.fulfillment.id, input.to, reason],
  );
  await appendFulfillmentEvent(tx, scope, {
    fulfillmentId: input.fulfillment.id,
    eventType: 'STATUS',
    fromStatus: input.fulfillment.status,
    toStatus: input.to,
    actor: input.actor,
    reason,
  });
}

/**
 * Status akhir handover (`11` §5 butir 8): → `HANDED_OVER` dengan posting dan invoice (penjaga DB
 * `fulfillments_transition`, `fulfillments_handover_ck`) + event `STATUS`. Sudah dikunci.
 */
export async function markHandedOver(
  tx: PoolClient,
  scope: FulfillmentScope,
  input: {
    readonly fulfillment: FulfillmentRow;
    readonly userId: string;
    /** `null` bila semua baris tanpa stok. */
    readonly inventoryPostingId: string | null;
    readonly salesInvoiceId: string;
  },
): Promise<void> {
  await tx.query(
    `UPDATE fulfillments
        SET status = 'HANDED_OVER', handed_over_at = now(), handed_over_by = $2,
            inventory_posting_id = $3, sales_invoice_id = $4, updated_at = ${NEXT_VERSION}
      WHERE id = $1`,
    [input.fulfillment.id, input.userId, input.inventoryPostingId, input.salesInvoiceId],
  );
  await appendFulfillmentEvent(tx, scope, {
    fulfillmentId: input.fulfillment.id,
    eventType: 'STATUS',
    fromStatus: input.fulfillment.status,
    toStatus: 'HANDED_OVER',
    actor: { type: 'USER', id: input.userId },
  });
}

export interface SplitLine {
  readonly fulfillmentLineId: string;
  /** Qty pindah, skala 6. */
  readonly qty: bigint;
}

/**
 * Pecah fulfillment (`11` §4.3, DEC-R1A-40): baris baru di fulfillment `PENDING` baru (gudang
 * sama, `split_from_id` = asal) menunjuk reservasi yang sama; qty asal berkurang. Validasi qty
 * oleh pemanggil. Hasil: id fulfillment baru.
 */
export async function splitFulfillment(
  tx: PoolClient,
  scope: FulfillmentScope,
  input: {
    readonly fulfillment: FulfillmentRow;
    readonly lines: readonly FulfillmentLineRow[];
    readonly moves: readonly SplitLine[];
    readonly actor: FulfillmentActor;
  },
): Promise<string> {
  const [number] = await allocateNumbers(tx, scope, 1);
  const id = uuidv7();
  const f = input.fulfillment;
  await insertFulfillment(tx, scope, {
    id,
    orderId: f.orderId,
    warehouseId: f.warehouseId,
    number: number as string,
    splitFromId: f.id,
    actor: input.actor,
  });
  const byId = new Map(input.lines.map((l) => [l.id, l]));
  const moved: { orderLineId: string; qty: string }[] = [];
  for (const m of input.moves) {
    const line = byId.get(m.fulfillmentLineId) as FulfillmentLineRow;
    const qty = formatScaled(m.qty, QTY_SCALE);
    await tx.query(
      `UPDATE fulfillment_lines SET qty = qty - $2, updated_at = clock_timestamp() WHERE id = $1`,
      [line.id, qty],
    );
    await insertLines(tx, scope, [
      {
        fulfillmentId: id,
        orderId: f.orderId,
        orderLineId: line.orderLineId,
        skuId: line.skuId,
        qty,
        reservationId: line.reservationId,
      },
    ]);
    moved.push({ orderLineId: line.orderLineId, qty });
  }
  await tx.query(`UPDATE fulfillments SET updated_at = ${NEXT_VERSION} WHERE id = $1`, [f.id]);
  await appendFulfillmentEvent(tx, scope, {
    fulfillmentId: f.id,
    eventType: 'SPLIT',
    fromStatus: null,
    toStatus: null,
    actor: input.actor,
    data: { toFulfillmentId: id, lines: moved },
  });
  await appendFulfillmentEvent(tx, scope, {
    fulfillmentId: id,
    eventType: 'STATUS',
    fromStatus: null,
    toStatus: 'PENDING',
    actor: input.actor,
  });
  await appendFulfillmentEvent(tx, scope, {
    fulfillmentId: id,
    eventType: 'SPLIT',
    fromStatus: null,
    toStatus: null,
    actor: input.actor,
    data: { fromFulfillmentId: f.id, lines: moved },
  });
  return id;
}

/**
 * Pembatalan order penuh: semua fulfillment non-terminal order → `CANCELLED` (qty baris tidak
 * diubah; Invariant Q dikecualikan untuk order `CANCELLED`, `11` §2.4). Order sudah dikunci.
 */
export async function cancelOrderFulfillments(
  tx: PoolClient,
  scope: FulfillmentScope,
  input: { readonly orderId: string; readonly actor: FulfillmentActor },
): Promise<number | 'HANDED_OVER'> {
  const { fulfillments } = await lockOrderFulfillments(tx, input.orderId);
  // Ada yang sudah diserahkan: pembatalan penuh tidak boleh (`11` §6), tanpa perubahan.
  if (fulfillments.some((f) => f.status === 'HANDED_OVER')) return 'HANDED_OVER';
  let n = 0;
  for (const f of fulfillments) {
    if (f.status === 'HANDED_OVER' || f.status === 'CANCELLED') continue;
    await changeFulfillmentStatus(tx, scope, {
      fulfillment: f,
      to: 'CANCELLED',
      actor: input.actor,
    });
    n += 1;
  }
  return n;
}

/** Belum diserahkan dan belum batal. */
export const isOpenFulfillment = (f: FulfillmentRow): boolean =>
  f.status !== 'HANDED_OVER' && f.status !== 'CANCELLED';

/**
 * Invariant R (`11` §2.2): Σ qty efektif baris fulfillment terbuka per reservasi = sisa
 * reservasi. `all`/`lines` = semua fulfillment order dan barisnya, sudah dikunci.
 */
export async function assertReservationsMatch(
  tx: PoolClient,
  scope: FulfillmentScope,
  input: {
    readonly reservationIds: readonly string[];
    readonly all: readonly FulfillmentRow[];
    readonly lines: readonly FulfillmentLineRow[];
  },
): Promise<void> {
  const open = new Set(input.all.filter(isOpenFulfillment).map((x) => x.id));
  const remaining = await activeReservationRemaining(tx, input.reservationIds);
  for (const id of input.reservationIds) {
    const sum = input.lines
      .filter((x) => x.reservationId === id && open.has(x.fulfillmentId))
      .reduce((a, x) => a + effectiveQty(x), 0n);
    if (sum !== q6(remaining.get(id) ?? '0')) {
      throw new AppError(
        'CONFLICT',
        'Reservasi tidak sesuai qty fulfillment',
        scope.correlationId,
        { reason: 'RESERVATION_MISMATCH' },
      );
    }
  }
}

/**
 * Batal qty order (`11` §6): kurangi fulfillment yang belum diserahkan, gudang prioritas
 * terakhir dulu (gudang di luar `warehouseOrder` dianggap paling akhir), lalu nomor fulfillment
 * terbaru; reservasi dilepas sebagian; fulfillment yang habis → `CANCELLED`; Invariant R
 * diperiksa. Order, fulfillment, dan payment sudah dikunci; qty sudah divalidasi pemanggil
 * terhadap qty terbuka.
 */
export async function cancelFulfillmentQty(
  tx: PoolClient,
  scope: FulfillmentScope & { readonly userId: string },
  input: {
    readonly orderId: string;
    readonly all: readonly FulfillmentRow[];
    readonly lines: readonly FulfillmentLineRow[];
    /** Qty batal per order line, skala 6. */
    readonly cancel: ReadonlyMap<string, bigint>;
    readonly warehouseOrder: readonly string[];
  },
): Promise<void> {
  const actor: FulfillmentActor = { type: 'USER', id: scope.userId };
  const rank = (w: string): number => {
    const i = input.warehouseOrder.indexOf(w);
    return i === -1 ? input.warehouseOrder.length : i;
  };
  const open = input.all.filter(isOpenFulfillment).sort(
    (a, b) =>
      rank(b.warehouseId) - rank(a.warehouseId) ||
      b.warehouseId.localeCompare(a.warehouseId) ||
      // Nomor FUL-{tahun}-{6 digit}: urutan teks = urutan pembuatan.
      b.fulfillmentNumber.localeCompare(a.fulfillmentNumber),
  );
  const taken = new Map<string, bigint>();
  for (const [orderLineId, qty] of input.cancel) {
    let left = qty;
    for (const f of open) {
      const line = input.lines.find(
        (l) => l.fulfillmentId === f.id && l.orderLineId === orderLineId,
      );
      if (line === undefined || left === 0n) continue;
      const available = effectiveQty(line);
      const take = available < left ? available : left;
      if (take > 0n) taken.set(line.id, take);
      left -= take;
    }
    if (left !== 0n) {
      throw new AppError('CONFLICT', 'Qty fulfillment tidak sesuai order', scope.correlationId, {
        reason: 'FULFILLMENT_QTY_MISMATCH',
      });
    }
  }

  const release = new Map<string, bigint>();
  for (const f of open) {
    const own = input.lines.filter((l) => l.fulfillmentId === f.id);
    const changed = own.filter((l) => taken.has(l.id));
    if (changed.length === 0) continue;
    for (const l of changed) {
      const qty = taken.get(l.id) as bigint;
      await tx.query(
        `UPDATE fulfillment_lines
            SET qty_cancelled = qty_cancelled + $2, updated_at = clock_timestamp()
          WHERE id = $1`,
        [l.id, formatScaled(qty, QTY_SCALE)],
      );
      if (l.reservationId !== null) {
        release.set(l.reservationId, (release.get(l.reservationId) ?? 0n) + qty);
      }
    }
    await tx.query(`UPDATE fulfillments SET updated_at = ${NEXT_VERSION} WHERE id = $1`, [f.id]);
    await appendFulfillmentEvent(tx, scope, {
      fulfillmentId: f.id,
      eventType: 'QTY_CANCELLED',
      fromStatus: null,
      toStatus: null,
      actor,
      data: {
        lines: changed.map((l) => ({
          orderLineId: l.orderLineId,
          qty: formatScaled(taken.get(l.id) as bigint, QTY_SCALE),
        })),
      },
    });
    if (own.every((l) => effectiveQty(l) === (taken.get(l.id) ?? 0n))) {
      await changeFulfillmentStatus(tx, scope, { fulfillment: f, to: 'CANCELLED', actor });
    }
  }
  await releaseReservationQty(tx, scope, {
    lines: [...release].map(([reservationId, qty]) => ({ reservationId, qty })),
    reason: 'ORDER_LINE_CANCELLED',
  });
  const after = await lockOrderFulfillments(tx, input.orderId);
  await assertReservationsMatch(tx, scope, {
    reservationIds: [...release.keys()],
    all: after.fulfillments,
    lines: after.lines,
  });
}

/** Nomor fulfillment untuk label audit (`16` §3.2); konteks company, tanpa permission. */
export async function fulfillmentNumbers(
  tx: PoolClient,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; fulfillment_number: string }>(
    `SELECT id, fulfillment_number FROM fulfillments WHERE id = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(rows.map((r) => [r.id, r.fulfillment_number]));
}
