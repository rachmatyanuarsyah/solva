/**
 * Shipment — kontrak R1a `11` §8 (S7b; FR-076, DEC-R1A-46–50). Pemilik tabel `shipments` dan
 * `shipment_events`; tidak membaca `orders` (Order mengorkestrasi, `11` §1.1, §8.2).
 *
 * Shipment berlaku sebuah fulfillment = yang menempati slot aktif (bukan FAILED/CANCELLED);
 * bila tidak ada, yang terbaru (`11` §8.1).
 */
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';
import type { FulfillmentActor, FulfillmentScope } from './fulfillments.js';

export const SHIPMENT_STATUSES = [
  'DRAFT',
  'BOOKED',
  'IN_TRANSIT',
  'DELIVERED',
  'FAILED',
  'CANCELLED',
  'RETURN_TO_SENDER',
] as const;
export type ShipmentStatus = (typeof SHIPMENT_STATUSES)[number];
export type DeliveryBasis = 'ACTUAL' | 'ASSUMED';

/** Daftar kurir (`11` §9, DEC-R1A-50) → nama tampilan. */
export const COURIERS = {
  JNE: 'JNE',
  JNT: 'J&T Express',
  SICEPAT: 'SiCepat',
  ANTERAJA: 'AnterAja',
  POS: 'POS Indonesia',
  TIKI: 'TIKI',
  NINJA: 'Ninja Xpress',
  LION: 'Lion Parcel',
  WAHANA: 'Wahana',
  IDEXPRESS: 'ID Express',
  GOSEND: 'GoSend',
  GRAB: 'GrabExpress',
  SELF: 'Diantar toko',
  OTHER: 'Lainnya',
} as const;
export type CourierCode = keyof typeof COURIERS;

export const isCourierCode = (v: unknown): v is CourierCode =>
  typeof v === 'string' && Object.hasOwn(COURIERS, v);

/** Nama kurir untuk ditampilkan; `OTHER` memakai nama yang diisi staf. */
export const courierLabel = (code: string, name: string | null): string =>
  name ?? (isCourierCode(code) ? COURIERS[code] : code);

export interface ShipmentRow {
  readonly id: string;
  readonly orderId: string;
  readonly fulfillmentId: string;
  readonly status: ShipmentStatus;
  readonly courierCode: string;
  readonly courierName: string | null;
  readonly trackingNumber: string | null;
  readonly bookedAt: Date | null;
  readonly deliveryBasis: DeliveryBasis | null;
  /** `YYYY-MM-DD`, zona waktu company. */
  readonly deliveredOn: string | null;
  readonly statusReason: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

interface DbShipment {
  id: string;
  order_id: string;
  fulfillment_id: string;
  status: ShipmentStatus;
  courier_code: string;
  courier_name: string | null;
  tracking_number: string | null;
  booked_at: Date | null;
  delivery_basis: DeliveryBasis | null;
  delivered_on: string | null;
  status_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

const S_COLUMNS = `s.id, s.order_id, s.fulfillment_id, s.status, s.courier_code, s.courier_name,
  s.tracking_number, s.booked_at, s.delivery_basis,
  to_char(s.delivered_on, 'YYYY-MM-DD') AS delivered_on, s.status_reason, s.created_at, s.updated_at`;

const toRow = (r: DbShipment): ShipmentRow => ({
  id: r.id,
  orderId: r.order_id,
  fulfillmentId: r.fulfillment_id,
  status: r.status,
  courierCode: r.courier_code,
  courierName: r.courier_name,
  trackingNumber: r.tracking_number,
  bookedAt: r.booked_at,
  deliveryBasis: r.delivery_basis,
  deliveredOn: r.delivered_on,
  statusReason: r.status_reason,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/**
 * Tenant/company eksplisit di WHERE: cabang OR pada policy RLS tidak dapat menjadi index
 * condition, sehingga tanpa ini index komposit tidak terpakai.
 */
type ScopeIds = Pick<FulfillmentScope, 'tenantId' | 'companyId'>;

const isActive = (s: ShipmentRow): boolean => s.status !== 'FAILED' && s.status !== 'CANCELLED';

/** Shipment berlaku dari shipment satu fulfillment yang urut terbaru dulu (`11` §8.1). */
export const currentShipment = (newestFirst: readonly ShipmentRow[]): ShipmentRow | null =>
  newestFirst.find(isActive) ?? newestFirst[0] ?? null;

export async function findShipmentRef(
  tx: PoolClient,
  shipmentId: string,
): Promise<{ orderId: string; fulfillmentId: string } | null> {
  const { rows } = await tx.query<{ order_id: string; fulfillment_id: string }>(
    `SELECT order_id, fulfillment_id FROM shipments WHERE id = $1`,
    [shipmentId.toLowerCase()],
  );
  const r = rows[0];
  return r === undefined ? null : { orderId: r.order_id, fulfillmentId: r.fulfillment_id };
}

/** Semua shipment sebuah fulfillment, terbaru dulu. */
export async function listFulfillmentShipments(
  tx: PoolClient,
  scope: ScopeIds,
  fulfillmentId: string,
): Promise<ShipmentRow[]> {
  const { rows } = await tx.query<DbShipment>(
    `SELECT ${S_COLUMNS} FROM shipments s
      WHERE s.tenant_id = $1 AND s.company_id = $2 AND s.fulfillment_id = $3
      ORDER BY s.created_at DESC, s.id DESC`,
    [scope.tenantId, scope.companyId, fulfillmentId.toLowerCase()],
  );
  return rows.map(toRow);
}

/** Kunci semua shipment order (urut `id`), terbaru dulu. Order dan fulfillment sudah dikunci. */
export async function lockOrderShipments(
  tx: PoolClient,
  scope: ScopeIds,
  orderId: string,
): Promise<ShipmentRow[]> {
  const { rows } = await tx.query<DbShipment>(
    `SELECT ${S_COLUMNS} FROM shipments s
      WHERE s.tenant_id = $1 AND s.company_id = $2 AND s.order_id = $3 ORDER BY s.id FOR UPDATE`,
    [scope.tenantId, scope.companyId, orderId],
  );
  return rows
    .map(toRow)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
}

/**
 * Semua shipment beberapa order menurut order, terlama dulu; dengan `lock` dikunci urut `id`
 * (order sudah dikunci). Pengiriman pertama = `firstCourierShipment`.
 */
export async function shipmentsByOrder(
  tx: PoolClient,
  scope: ScopeIds,
  orderIds: readonly string[],
  lock: boolean,
): Promise<Map<string, ShipmentRow[]>> {
  const { rows } = await tx.query<DbShipment>(
    `SELECT ${S_COLUMNS} FROM shipments s
      WHERE s.tenant_id = $1 AND s.company_id = $2 AND s.order_id = ANY($3::uuid[])
      ORDER BY s.id${lock ? ' FOR UPDATE' : ''}`,
    [scope.tenantId, scope.companyId, orderIds],
  );
  const out = new Map<string, ShipmentRow[]>();
  for (const s of rows
    .map(toRow)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))) {
    const list = out.get(s.orderId) ?? [];
    list.push(s);
    out.set(s.orderId, list);
  }
  return out;
}

/** Pengiriman pertama satu fulfillment (`13` §7.1); `oldestFirst` boleh memuat fulfillment lain. */
export const firstCourierShipment = (
  oldestFirst: readonly ShipmentRow[],
  fulfillmentId: string,
): ShipmentRow | null =>
  oldestFirst.find(
    (s) =>
      s.fulfillmentId === fulfillmentId && s.status !== 'CANCELLED' && s.courierCode !== 'SELF',
  ) ?? null;

export async function readShipments(
  tx: PoolClient,
  scope: ScopeIds,
  ids: readonly string[],
): Promise<Map<string, ShipmentRow>> {
  const { rows } = await tx.query<DbShipment>(
    `SELECT ${S_COLUMNS} FROM shipments s
      WHERE s.tenant_id = $1 AND s.company_id = $2 AND s.id = ANY($3::uuid[])`,
    [scope.tenantId, scope.companyId, ids],
  );
  return new Map(rows.map((r) => [r.id, toRow(r)]));
}

/** Shipment per resi (huruf besar) lintas kurir, termasuk `CANCELLED` (`13` §6). */
export async function findShipmentsByTracking(
  tx: PoolClient,
  scope: ScopeIds,
  trackingKeys: readonly string[],
): Promise<ShipmentRow[]> {
  const { rows } = await tx.query<DbShipment>(
    `SELECT ${S_COLUMNS} FROM shipments s
      WHERE s.tenant_id = $1 AND s.company_id = $2 AND s.tracking_key = ANY($3::text[])
      ORDER BY s.id DESC`,
    [scope.tenantId, scope.companyId, trackingKeys],
  );
  return rows.map(toRow);
}

async function appendEvent(
  tx: PoolClient,
  scope: FulfillmentScope,
  e: {
    readonly shipmentId: string;
    readonly from: ShipmentStatus | null;
    readonly to: ShipmentStatus;
    readonly basis: DeliveryBasis | null;
    readonly deliveredOn: string | null;
    readonly reason: string | null;
    readonly actor: FulfillmentActor;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO shipment_events (id, tenant_id, company_id, shipment_id, from_status, to_status,
        delivery_basis, delivered_on, reason, actor_type, actor_id, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9, $10, $11, clock_timestamp())`,
    [
      uuidv7(),
      scope.tenantId,
      scope.companyId,
      e.shipmentId,
      e.from,
      e.to,
      e.basis,
      e.deliveredOn,
      e.reason,
      e.actor.type,
      e.actor.type === 'USER' ? e.actor.id : null,
    ],
  );
}

export async function insertBookedShipment(
  tx: PoolClient,
  scope: FulfillmentScope,
  input: {
    readonly orderId: string;
    readonly fulfillmentId: string;
    readonly courierCode: CourierCode;
    readonly courierName: string | null;
    readonly trackingNumber: string | null;
    readonly userId: string;
  },
): Promise<string> {
  const id = uuidv7();
  await tx.query(
    `INSERT INTO shipments (id, tenant_id, company_id, order_id, fulfillment_id, status,
        courier_code, courier_name, tracking_number, booked_at, booked_by, created_by,
        created_at, updated_at)
     SELECT $1, $2, $3, $4, $5, 'BOOKED', $6, $7, $8, t.now, $9::uuid, $9::uuid, t.now, t.now
       FROM (SELECT clock_timestamp() AS now) t`,
    [
      id,
      scope.tenantId,
      scope.companyId,
      input.orderId,
      input.fulfillmentId,
      input.courierCode,
      input.courierName,
      input.trackingNumber,
      input.userId,
    ],
  );
  await appendEvent(tx, scope, {
    shipmentId: id,
    from: null,
    to: 'BOOKED',
    basis: null,
    deliveredOn: null,
    reason: null,
    actor: { type: 'USER', id: input.userId },
  });
  return id;
}

/** Transisi satu shipment + riwayat; penjaga DB `shipments_transition`. */
export async function changeShipmentStatus(
  tx: PoolClient,
  scope: FulfillmentScope,
  input: {
    readonly shipment: ShipmentRow;
    readonly to: ShipmentStatus;
    readonly delivery?: { readonly basis: DeliveryBasis; readonly on: string };
    readonly reason?: string;
    readonly actor: FulfillmentActor;
  },
): Promise<void> {
  const basis = input.delivery?.basis ?? null;
  const on = input.delivery?.on ?? null;
  const reason = input.reason ?? null;
  await tx.query(
    `UPDATE shipments SET status = $2, delivery_basis = $3, delivered_on = $4::date,
            status_reason = $5,
            updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond')
      WHERE id = $1`,
    [input.shipment.id, input.to, basis, on, reason],
  );
  await appendEvent(tx, scope, {
    shipmentId: input.shipment.id,
    from: input.shipment.status,
    to: input.to,
    basis,
    deliveredOn: on,
    reason,
    actor: input.actor,
  });
}

/** Fulfillment lain yang shipment non-`CANCELLED`-nya memakai kurir dan resi sama (`11` §8.3). */
export async function findSameTracking(
  tx: PoolClient,
  scope: ScopeIds,
  input: {
    readonly courierCode: string;
    readonly courierName: string | null;
    readonly trackingNumber: string;
  },
): Promise<{ orderId: string; warehouseId: string }[]> {
  const { rows } = await tx.query<{ order_id: string; warehouse_id: string }>(
    `SELECT DISTINCT s.order_id, f.warehouse_id
       FROM shipments s
       JOIN fulfillments f ON f.id = s.fulfillment_id AND f.company_id = s.company_id
      WHERE s.tenant_id = $4 AND s.company_id = $5 AND s.courier_code = $1 AND s.tracking_key = $2
        AND lower(btrim(s.courier_name)) IS NOT DISTINCT FROM lower(btrim($3::text))
        AND s.status <> 'CANCELLED'
      LIMIT 20`,
    [
      input.courierCode,
      input.trackingNumber.toUpperCase(),
      input.courierName,
      scope.tenantId,
      scope.companyId,
    ],
  );
  return rows.map((r) => ({ orderId: r.order_id, warehouseId: r.warehouse_id }));
}

export interface ShipmentEventRow {
  readonly id: string;
  readonly shipmentId: string;
  readonly fromStatus: string | null;
  readonly toStatus: string;
  readonly deliveryBasis: string | null;
  readonly deliveredOn: string | null;
  readonly reason: string | null;
  readonly actorType: string;
  readonly occurredAt: Date;
}

export async function listShipmentEvents(
  tx: PoolClient,
  scope: ScopeIds,
  shipmentId: string,
): Promise<ShipmentEventRow[]> {
  const { rows } = await tx.query<{
    id: string;
    shipment_id: string;
    from_status: string | null;
    to_status: string;
    delivery_basis: string | null;
    delivered_on: string | null;
    reason: string | null;
    actor_type: string;
    occurred_at: Date;
  }>(
    `SELECT id, shipment_id, from_status, to_status, delivery_basis,
            to_char(delivered_on, 'YYYY-MM-DD') AS delivered_on, reason, actor_type, occurred_at
       FROM shipment_events
      WHERE tenant_id = $1 AND company_id = $2 AND shipment_id = $3 ORDER BY occurred_at, id`,
    [scope.tenantId, scope.companyId, shipmentId],
  );
  return rows.map((r) => ({
    id: r.id,
    shipmentId: r.shipment_id,
    fromStatus: r.from_status,
    toStatus: r.to_status,
    deliveryBasis: r.delivery_basis,
    deliveredOn: r.delivered_on,
    reason: r.reason,
    actorType: r.actor_type,
    occurredAt: r.occurred_at,
  }));
}

export interface ShippableRow {
  readonly fulfillmentId: string;
  readonly fulfillmentNumber: string;
  readonly orderId: string;
  readonly warehouseId: string;
  readonly handedOverAt: Date;
  readonly shipment: ShipmentRow | null;
}

export interface ShippablePageInput {
  /** `true` = hanya yang tanpa shipment aktif (perlu resi). */
  readonly needsTracking?: boolean;
  /** Status shipment berlaku. */
  readonly status?: ShipmentStatus;
  readonly warehouseIds: readonly string[] | null;
  readonly orderIds: readonly string[] | null;
  /** Potongan SQL milik Order: order ber-metode kirim tertentu (`11` §8.3). */
  readonly orderFilter: {
    readonly sql: (orderIdSql: string, param: string) => string;
    readonly value: unknown;
  };
  readonly cursor?: string;
  readonly limit: number;
}

const ofFulfillment = `s.tenant_id = f.tenant_id AND s.company_id = f.company_id
           AND s.fulfillment_id = f.id`;
const NO_ACTIVE = `NOT EXISTS (SELECT 1 FROM shipments s
         WHERE ${ofFulfillment} AND s.status NOT IN ('FAILED', 'CANCELLED'))`;

/**
 * Halaman fulfillment `HANDED_OVER` beserta shipment berlakunya, serah terima terbaru dulu;
 * kursor = id fulfillment terakhir. Shipment dibaca hanya untuk baris halaman itu.
 */
export async function pageShippableFulfillments(
  tx: PoolClient,
  scope: ScopeIds,
  input: ShippablePageInput,
): Promise<{ rows: ShippableRow[]; nextCursor: string | null }> {
  const params: unknown[] = [];
  const p = (value: unknown): string => {
    params.push(value);
    return `$${String(params.length)}`;
  };
  const where = [
    `f.tenant_id = ${p(scope.tenantId)}`,
    `f.company_id = ${p(scope.companyId)}`,
    `f.status = 'HANDED_OVER'`,
    input.orderFilter.sql('f.order_id', p(input.orderFilter.value)),
  ];
  if (input.warehouseIds !== null) {
    where.push(`f.warehouse_id = ANY(${p(input.warehouseIds)}::uuid[])`);
  }
  if (input.orderIds !== null) where.push(`f.order_id = ANY(${p(input.orderIds)}::uuid[])`);
  if (input.needsTracking === true) where.push(NO_ACTIVE);
  if (input.status === 'FAILED' || input.status === 'CANCELLED') {
    // Berlaku hanya bila tidak ada yang aktif dan ia yang terbaru.
    where.push(
      NO_ACTIVE,
      `(SELECT s.status FROM shipments s WHERE ${ofFulfillment}
          ORDER BY s.created_at DESC, s.id DESC LIMIT 1) = ${p(input.status)}`,
    );
  } else if (input.status !== undefined) {
    // Status aktif: paling banyak satu per fulfillment, jadi pasti yang berlaku.
    where.push(
      `EXISTS (SELECT 1 FROM shipments s WHERE ${ofFulfillment} AND s.status = ${p(input.status)})`,
    );
  }
  if (input.cursor !== undefined) {
    where.push(
      `(f.handed_over_at, f.id) < (SELECT c.handed_over_at, c.id FROM fulfillments c WHERE c.id = ${p(input.cursor.toLowerCase())})`,
    );
  }
  const { rows } = await tx.query<{
    id: string;
    fulfillment_number: string;
    order_id: string;
    warehouse_id: string;
    handed_over_at: Date;
  }>(
    `SELECT f.id, f.fulfillment_number, f.order_id, f.warehouse_id, f.handed_over_at
       FROM fulfillments f
      WHERE ${where.join(' AND ')}
      ORDER BY f.handed_over_at DESC, f.id DESC
      LIMIT ${p(input.limit + 1)}`,
    params,
  );
  const page = rows.slice(0, input.limit);
  const current = await currentShipments(
    tx,
    scope,
    page.map((r) => r.id),
  );
  return {
    rows: page.map((r) => ({
      fulfillmentId: r.id,
      fulfillmentNumber: r.fulfillment_number,
      orderId: r.order_id,
      warehouseId: r.warehouse_id,
      handedOverAt: r.handed_over_at,
      shipment: current.get(r.id) ?? null,
    })),
    nextCursor: rows.length > input.limit ? (page.at(-1)?.id ?? null) : null,
  };
}

/** Shipment berlaku per fulfillment. */
export async function currentShipments(
  tx: PoolClient,
  scope: ScopeIds,
  fulfillmentIds: readonly string[],
): Promise<Map<string, ShipmentRow>> {
  if (fulfillmentIds.length === 0) return new Map();
  const { rows } = await tx.query<DbShipment>(
    `SELECT DISTINCT ON (s.fulfillment_id) ${S_COLUMNS} FROM shipments s
      WHERE s.tenant_id = $1 AND s.company_id = $2 AND s.fulfillment_id = ANY($3::uuid[])
      ORDER BY s.fulfillment_id, (s.status NOT IN ('FAILED', 'CANCELLED')) DESC,
               s.created_at DESC, s.id DESC`,
    [scope.tenantId, scope.companyId, fulfillmentIds],
  );
  return new Map(rows.map((r) => [r.fulfillment_id, toRow(r)]));
}

export interface DueShipment {
  readonly id: string;
  readonly orderId: string;
  /** Kursor halaman (presisi penuh, tidak lewat `Date`). */
  readonly bookedAt: string;
}

/** Shipment di tangan kurir yang resinya dicatat sebelum `before` (`11` §8.4), tertua dulu. */
export async function listDueShipments(
  tx: PoolClient,
  scope: ScopeIds,
  input: { readonly before: Date; readonly after: DueShipment | null; readonly limit: number },
): Promise<DueShipment[]> {
  const { rows } = await tx.query<{ id: string; order_id: string; booked_at: string }>(
    `SELECT id, order_id, booked_at::text AS booked_at FROM shipments
      WHERE tenant_id = $1 AND company_id = $2 AND status IN ('BOOKED', 'IN_TRANSIT')
        AND booked_at < $3
        AND ($4::timestamptz IS NULL OR (booked_at, id) > ($4::timestamptz, $5::uuid))
      ORDER BY shipments.booked_at, id LIMIT $6`,
    [
      scope.tenantId,
      scope.companyId,
      input.before,
      input.after?.bookedAt ?? null,
      input.after?.id ?? null,
      input.limit,
    ],
  );
  return rows.map((r) => ({ id: r.id, orderId: r.order_id, bookedAt: r.booked_at }));
}

export interface DeliveryDates {
  /** Tanggal terkirim terakhir; `null` bila ada fulfillment tanpa shipment `DELIVERED`. */
  readonly lastDeliveredOn: string | null;
  readonly lastHandedOverOn: string;
}

/** Tanggal dasar penyelesaian per order dari fulfillment `HANDED_OVER` (`11` §8.6). */
export async function listFulfilledDeliveryDates(
  tx: PoolClient,
  scope: ScopeIds,
  orderIds: readonly string[],
): Promise<Map<string, DeliveryDates>> {
  if (orderIds.length === 0) return new Map();
  const { rows } = await tx.query<{
    order_id: string;
    delivered_on: string | null;
    handed_over_on: string;
  }>(
    // Paling banyak satu shipment DELIVERED per fulfillment (shipments_active_uq).
    `SELECT f.order_id,
            CASE WHEN count(*) = count(s.id)
                 THEN to_char(max(s.delivered_on), 'YYYY-MM-DD') END AS delivered_on,
            to_char(max((f.handed_over_at AT TIME ZONE c.timezone)::date), 'YYYY-MM-DD')
              AS handed_over_on
       FROM fulfillments f
       JOIN companies c ON c.id = f.company_id
       LEFT JOIN shipments s ON ${ofFulfillment} AND s.status = 'DELIVERED'
      WHERE f.tenant_id = $1 AND f.company_id = $2 AND f.order_id = ANY($3::uuid[])
        AND f.status = 'HANDED_OVER'
      GROUP BY f.order_id`,
    [scope.tenantId, scope.companyId, orderIds],
  );
  return new Map(
    rows.map((r) => [
      r.order_id,
      { lastDeliveredOn: r.delivered_on, lastHandedOverOn: r.handed_over_on },
    ]),
  );
}

/** Shipment order untuk halaman customer: tanpa `CANCELLED` dan alasan, terlama dulu (`11` §8.8). */
export async function listCustomerShipments(
  tx: PoolClient,
  scope: ScopeIds,
  orderId: string,
): Promise<ShipmentRow[]> {
  const { rows } = await tx.query<DbShipment>(
    `SELECT ${S_COLUMNS} FROM shipments s
      WHERE s.tenant_id = $1 AND s.company_id = $2 AND s.order_id = $3
        AND s.status NOT IN ('DRAFT', 'CANCELLED')
      ORDER BY s.booked_at, s.id`,
    [scope.tenantId, scope.companyId, orderId],
  );
  return rows.map(toRow);
}

/** Order di balik shipment dan fulfillment, untuk label audit (`16` §3.2). */
export async function orderIdsOfDeliveries(
  tx: PoolClient,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; order_id: string }>(
    `SELECT id, order_id FROM shipments WHERE id = ANY($1::uuid[])
     UNION ALL SELECT id, order_id FROM fulfillments WHERE id = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(rows.map((r) => [r.id, r.order_id]));
}
