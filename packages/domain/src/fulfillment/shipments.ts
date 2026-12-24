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
  fulfillmentId: string,
): Promise<ShipmentRow[]> {
  const { rows } = await tx.query<DbShipment>(
    `SELECT ${S_COLUMNS} FROM shipments s WHERE s.fulfillment_id = $1
      ORDER BY s.created_at DESC, s.id DESC`,
    [fulfillmentId.toLowerCase()],
  );
  return rows.map(toRow);
}

/** Kunci semua shipment order (urut `id`), terbaru dulu. Order dan fulfillment sudah dikunci. */
export async function lockOrderShipments(tx: PoolClient, orderId: string): Promise<ShipmentRow[]> {
  const { rows } = await tx.query<DbShipment>(
    `SELECT ${S_COLUMNS} FROM shipments s WHERE s.order_id = $1 ORDER BY s.id FOR UPDATE`,
    [orderId],
  );
  return rows
    .map(toRow)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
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
      WHERE s.courier_code = $1 AND upper(s.tracking_number) = upper($2)
        AND lower(btrim(s.courier_name)) IS NOT DISTINCT FROM lower(btrim($3::text))
        AND s.status <> 'CANCELLED'
      LIMIT 20`,
    [input.courierCode, input.trackingNumber, input.courierName],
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
       FROM shipment_events WHERE shipment_id = $1 ORDER BY occurred_at, id`,
    [shipmentId],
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

/**
 * Halaman fulfillment `HANDED_OVER` beserta shipment berlakunya, serah terima terbaru dulu;
 * kursor = id fulfillment terakhir.
 */
export async function pageShippableFulfillments(
  tx: PoolClient,
  input: ShippablePageInput,
): Promise<{ rows: ShippableRow[]; nextCursor: string | null }> {
  const params: unknown[] = [];
  const p = (value: unknown): string => {
    params.push(value);
    return `$${String(params.length)}`;
  };
  const where = [
    `f.status = 'HANDED_OVER'`,
    input.orderFilter.sql('f.order_id', p(input.orderFilter.value)),
  ];
  if (input.warehouseIds !== null) {
    where.push(`f.warehouse_id = ANY(${p(input.warehouseIds)}::uuid[])`);
  }
  if (input.orderIds !== null) where.push(`f.order_id = ANY(${p(input.orderIds)}::uuid[])`);
  if (input.needsTracking === true) {
    where.push(`(s.id IS NULL OR s.status IN ('FAILED', 'CANCELLED'))`);
  }
  if (input.status !== undefined) where.push(`s.status = ${p(input.status)}`);
  if (input.cursor !== undefined) {
    where.push(
      `(f.handed_over_at, f.id) < (SELECT c.handed_over_at, c.id FROM fulfillments c WHERE c.id = ${p(input.cursor.toLowerCase())})`,
    );
  }
  const { rows } = await tx.query<
    {
      f_id: string;
      f_number: string;
      f_order_id: string;
      f_warehouse_id: string;
      f_handed_over_at: Date;
    } & { [K in keyof DbShipment]: DbShipment[K] | null }
  >(
    `SELECT f.id AS f_id, f.fulfillment_number AS f_number, f.order_id AS f_order_id,
            f.warehouse_id AS f_warehouse_id, f.handed_over_at AS f_handed_over_at, s.*
       FROM fulfillments f
       LEFT JOIN LATERAL (
         SELECT ${S_COLUMNS} FROM shipments s
          WHERE s.fulfillment_id = f.id AND s.company_id = f.company_id AND s.tenant_id = f.tenant_id
          ORDER BY (s.status NOT IN ('FAILED', 'CANCELLED')) DESC, s.created_at DESC, s.id DESC
          LIMIT 1
       ) s ON true
      WHERE ${where.join(' AND ')}
      ORDER BY f.handed_over_at DESC, f.id DESC
      LIMIT ${p(input.limit + 1)}`,
    params,
  );
  const page = rows.slice(0, input.limit).map((r) => ({
    fulfillmentId: r.f_id,
    fulfillmentNumber: r.f_number,
    orderId: r.f_order_id,
    warehouseId: r.f_warehouse_id,
    handedOverAt: r.f_handed_over_at,
    shipment: r.id === null ? null : toRow(r as DbShipment),
  }));
  return {
    rows: page,
    nextCursor: rows.length > input.limit ? (page.at(-1)?.fulfillmentId ?? null) : null,
  };
}
