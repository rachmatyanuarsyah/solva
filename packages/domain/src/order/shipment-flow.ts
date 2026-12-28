/**
 * Orkestrator shipment di modul Order — kontrak R1a `11` §8.2–§8.5 (S7b; FR-076,
 * DEC-R1A-46–50). Urutan lock: `orders` → `fulfillments` → `shipments`. Mutation shipment tidak
 * mengubah stok, invoice, jurnal, atau versi order/fulfillment.
 */
import type { PoolClient } from 'pg';
import { AppError, forbidden, isUuid } from '@solva/shared';
import {
  FieldErrors,
  checkInstant,
  checkUuid,
  iso,
  mapDatabaseError,
  requireCompanyScope,
  runMutation,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall, PendingEvent } from '../catalog/mutation.js';
import { withResolvedContext } from '../context/resolve.js';
import type { RequestContext } from '../context/resolve.js';
import { writeAudit } from '../audit/audit.js';
import type { AuditSnapshot } from '../audit/audit.js';
import type { AuditAction } from '../audit/audit.js';
import {
  effectiveQty,
  findFulfillmentRef,
  lockOrderFulfillments,
  readFulfillments,
} from '../fulfillment/fulfillments.js';
import { activeShipmentCharges } from '../fulfillment/shipment-billing.js';
import type { FulfillmentRow, FulfillmentScope } from '../fulfillment/fulfillments.js';
import {
  SHIPMENT_STATUSES,
  changeShipmentStatus,
  courierLabel,
  currentShipment,
  findSameTracking,
  findShipmentRef,
  insertBookedShipment,
  isCourierCode,
  listFulfillmentShipments,
  listShipmentEvents,
  lockOrderShipments,
  pageShippableFulfillments,
} from '../fulfillment/shipments.js';
import type {
  CourierCode,
  DeliveryBasis,
  ShipmentRow,
  ShipmentStatus,
} from '../fulfillment/shipments.js';
import { getShippingMethodType, listFlatRateMethodIds } from '../fulfillment/shipping-methods.js';
import { formatScaled, QTY_SCALE } from '../inventory/decimal.js';
import { warehouseLabels } from '../inventory/reservations.js';
import { loadActorWarehouseScopes } from '../rbac/enforce.js';
import type { CheckoutAddress } from './checkout.js';
import { findOrderIdsByNumberPrefix, lockOrder } from './payment-ops.js';

const READ = 'fulfillment.read';
const BOOK = 'shipment.book';
const MARK = 'shipment.markDelivered';
const CUSTOMER_READ = 'customer.read';
const TRACKING_RE = /^[A-Za-z0-9./-]{3,64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NUMBER_RE = /^[A-Z0-9-]{1,32}$/;
/** Karakter kontrol selain baris baru dan tab (NUL ditolak Postgres). */
const UNPRINTABLE = /[^\P{Cc}\n\r\t]/u;
/** Order yang barangnya sudah (sebagian) diserahkan; `COMPLETED` untuk kirim ulang (`11` §8.6). */
const SHIPPABLE_ORDER = new Set(['PARTIALLY_FULFILLED', 'FULFILLED', 'COMPLETED']);
const RECIPIENT_STATUSES = new Set(['ALLOCATED', 'PICKING', 'PACKED', 'EXCEPTION', 'HANDED_OVER']);

/** "Order ber-metode kirim dalam `param`" untuk halaman shipment milik Fulfillment (`11` §8.3). */
const orderUsesMethodSql = (orderIdSql: string, param: string): string =>
  `EXISTS (SELECT 1 FROM orders ow
     WHERE ow.id = ${orderIdSql} AND ow.shipping_method_id = ANY(${param}::uuid[]))`;

// ---------------------------------------------------------------------------
// Otorisasi
// ---------------------------------------------------------------------------

type WarehouseSet = ReadonlySet<string> | null;

const companyWide = (ctx: RequestContext, key: string): boolean =>
  ctx.permissions.has(`${key}@TENANT`) || ctx.permissions.has(`${key}@COMPANY`);

const notFound = (cid: string): AppError =>
  new AppError('NOT_FOUND', 'Pengiriman tidak ditemukan', cid);

/** `null` = seluruh company; tanpa grant sama sekali → `FORBIDDEN`. */
async function requireWarehouses(
  tx: PoolClient,
  ctx: RequestContext,
  scope: CompanyScope,
  key: string,
): Promise<WarehouseSet> {
  if (companyWide(ctx, key)) return null;
  const set = await loadActorWarehouseScopes(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    userId: scope.userId,
    permissionKey: key,
  });
  if (set === undefined)
    throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
  return set;
}

/** Fulfillment ada dan gudangnya di himpunan; selain itu `NOT_FOUND`. */
async function visibleFulfillment(
  tx: PoolClient,
  scope: CompanyScope,
  set: WarehouseSet,
  raw: unknown,
): Promise<{ id: string; orderId: string; warehouseId: string }> {
  if (typeof raw !== 'string' || !isUuid(raw)) throw notFound(scope.correlationId);
  const ref = await findFulfillmentRef(tx, raw);
  if (ref === null || (set !== null && !set.has(ref.warehouseId))) {
    throw notFound(scope.correlationId);
  }
  return { id: raw.toLowerCase(), ...ref };
}

async function visibleShipment(
  tx: PoolClient,
  scope: CompanyScope,
  set: WarehouseSet,
  raw: unknown,
): Promise<{ id: string; fulfillmentId: string; orderId: string }> {
  if (typeof raw !== 'string' || !isUuid(raw)) throw notFound(scope.correlationId);
  const ref = await findShipmentRef(tx, raw);
  if (ref === null) throw notFound(scope.correlationId);
  await visibleFulfillment(tx, scope, set, ref.fulfillmentId);
  return { id: raw.toLowerCase(), ...ref };
}

const fscope = (s: CompanyScope): FulfillmentScope => ({
  tenantId: s.tenantId,
  companyId: s.companyId,
  correlationId: s.correlationId,
});

const fail = (
  code: 'CONFLICT' | 'INVALID_STATE_TRANSITION' | 'VALIDATION_FAILED',
  message: string,
  cid: string,
  reason: string,
  extra: Record<string, unknown> = {},
): AppError => new AppError(code, message, cid, { reason, ...extra });

/** Audit tanpa PII: status dan id; alasan hanya panjangnya (`11` §8.3). */
async function audit(
  tx: PoolClient,
  scope: CompanyScope,
  action: AuditAction,
  resource: { readonly type: 'shipment' | 'fulfillment'; readonly id: string },
  before: AuditSnapshot | null,
  after: AuditSnapshot,
): Promise<void> {
  await writeAudit(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    actorType: 'USER',
    actorId: scope.userId,
    action,
    resourceType: resource.type,
    resourceId: resource.id,
    before,
    after,
    correlationId: scope.correlationId,
  });
}

function checkReason(errors: FieldErrors, value: unknown): void {
  const n = typeof value === 'string' ? value.trim().length : 0;
  if (n < 3 || n > 500) errors.add('reason', 'Wajib 3–500 karakter');
  else if (UNPRINTABLE.test(String(value))) errors.add('reason', 'Memuat karakter tidak sah');
}

// ---------------------------------------------------------------------------
// shipment.book
// ---------------------------------------------------------------------------

export interface BookShipmentInput {
  fulfillmentId: string;
  courierCode: string;
  /** Wajib untuk `OTHER`. */
  courierName?: string | null;
  /** Wajib kecuali `SELF`. */
  trackingNumber?: string | null;
  /** Lanjutkan walau kurir dan resi sudah dipakai paket lain. */
  confirmDuplicate?: boolean;
  idempotencyKey: string;
}

/** `shipment.book`: catat kurir dan resi → `BOOKED` (`11` §8.3). */
export function bookShipment(call: DomainCall, input: BookShipmentInput): Promise<ShipmentDetail> {
  const { idempotencyKey, ...payload } = input;
  let set: WarehouseSet = null;
  return runMutation(
    call,
    {
      operation: 'shipment.book',
      permission: null,
      idempotencyKey,
      payload,
      authorize: async (tx, scope) => {
        set = await requireWarehouses(tx, call.ctx, scope, BOOK);
        await visibleFulfillment(tx, scope, set, input.fulfillmentId);
      },
      validate: (errors) => {
        if (!isCourierCode(input.courierCode)) errors.add('courierCode', 'Kurir tidak dikenal');
        const name = typeof input.courierName === 'string' ? input.courierName.trim() : null;
        if (input.courierCode === 'OTHER') {
          // Tampil di email dan halaman customer: satu baris, tanpa karakter kontrol/format.
          if (
            name === null ||
            name.length < 2 ||
            name.length > 60 ||
            /[\p{Cc}\p{Cf}]/u.test(name)
          ) {
            errors.add('courierName', 'Nama kurir wajib 2–60 karakter');
          }
        } else if (input.courierName !== undefined && input.courierName !== null) {
          errors.add('courierName', 'Hanya untuk kurir Lainnya');
        }
        const t = input.trackingNumber ?? null;
        if (
          t === null
            ? input.courierCode !== 'SELF'
            : typeof t !== 'string' || !TRACKING_RE.test(t.trim())
        ) {
          errors.add('trackingNumber', 'Resi 3–64 karakter: huruf, angka, - / .');
        }
        if (input.confirmDuplicate !== undefined && typeof input.confirmDuplicate !== 'boolean') {
          errors.add('confirmDuplicate', 'Harus boolean');
        }
      },
      concurrency: 'inventory',
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const ref = await findFulfillmentRef(tx, input.fulfillmentId);
      if (ref === null) throw notFound(cid);
      const order = await lockOrder(tx, ref.orderId, cid);
      const { fulfillments } = await lockOrderFulfillments(tx, order.id);
      const f = fulfillments.find((x) => x.id === input.fulfillmentId.toLowerCase());
      if (f === undefined) throw notFound(cid);
      const shipments = await lockOrderShipments(tx, scope, order.id);
      if ((await orderMethodType(tx, order.id)) !== 'FLAT_RATE') {
        throw fail(
          'VALIDATION_FAILED',
          'Order diambil sendiri tidak memakai pengiriman',
          cid,
          'SHIPMENT_NOT_APPLICABLE',
        );
      }
      if (f.status !== 'HANDED_OVER') {
        throw fail(
          'INVALID_STATE_TRANSITION',
          'Barang belum diserahkan dari gudang',
          cid,
          'FULFILLMENT_STATE',
        );
      }
      if (!SHIPPABLE_ORDER.has(order.status)) {
        throw fail(
          'INVALID_STATE_TRANSITION',
          'Order tidak dapat dikirim',
          cid,
          'ORDER_NOT_FULFILLABLE',
        );
      }
      const current = currentShipment(shipments.filter((s) => s.fulfillmentId === f.id));
      if (current !== null && current.status !== 'FAILED' && current.status !== 'CANCELLED') {
        throw fail('CONFLICT', 'Fulfillment sudah punya resi aktif', cid, 'SHIPMENT_EXISTS');
      }
      const courierCode = input.courierCode as CourierCode;
      const courierName = courierCode === 'OTHER' ? (input.courierName as string).trim() : null;
      const trackingNumber = input.trackingNumber?.trim() ?? null;
      if (trackingNumber !== null && input.confirmDuplicate !== true) {
        const same = await findSameTracking(tx, scope, {
          courierCode,
          courierName,
          trackingNumber,
        });
        if (same.length > 0) {
          // Nomor order gudang lain tidak dibocorkan ke scope gudang (`11` §8.3).
          const visible = same.filter((s) => set === null || set.has(s.warehouseId));
          throw fail(
            'VALIDATION_FAILED',
            'Resi ini sudah dipakai paket lain',
            cid,
            'DUPLICATE_TRACKING',
            {
              orderNumbers: await orderNumbers(
                tx,
                visible.map((s) => s.orderId),
              ),
            },
          );
        }
      }
      const id = await insertBookedShipment(tx, fscope(scope), {
        orderId: order.id,
        fulfillmentId: f.id,
        courierCode,
        courierName,
        trackingNumber,
        userId: scope.userId,
      });
      await audit(tx, scope, 'shipment.booked', { type: 'shipment', id }, null, {
        status: 'BOOKED',
        orderId: order.id,
        fulfillmentId: f.id,
        courierCode,
      });
      return {
        result: await detail(tx, scope, id),
        events: [
          {
            eventName: 'shipment.booked',
            aggregateType: 'shipment',
            aggregateId: id,
            payload: { shipmentId: id, orderId: order.id, fulfillmentId: f.id },
          },
        ],
      };
    },
  );
}

async function orderNumbers(tx: PoolClient, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await tx.query<{ order_number: string }>(
    `SELECT order_number FROM orders WHERE id = ANY($1::uuid[]) ORDER BY order_number`,
    [ids],
  );
  return rows.map((r) => r.order_number);
}

async function orderMethodType(tx: PoolClient, orderId: string): Promise<string | null> {
  const { rows } = await tx.query<{ shipping_method_id: string }>(
    `SELECT shipping_method_id FROM orders WHERE id = $1`,
    [orderId],
  );
  return rows[0] === undefined ? null : getShippingMethodType(tx, rows[0].shipping_method_id);
}

// ---------------------------------------------------------------------------
// Transisi
// ---------------------------------------------------------------------------

export interface ShipmentMutationInput {
  shipmentId: string;
  expectedUpdatedAt: string;
  idempotencyKey: string;
}

/** Event setiap transisi sesudah `BOOKED` (`11` §8.3); dipakai juga oleh job asumsi. */
export function shipmentStatusEvents(
  s: ShipmentRow,
  to: ShipmentStatus,
  basis: DeliveryBasis | null,
): PendingEvent[] {
  const base = { aggregateType: 'shipment', aggregateId: s.id };
  return [
    {
      ...base,
      eventName: 'shipment.status_changed',
      payload: {
        shipmentId: s.id,
        orderId: s.orderId,
        from: s.status,
        to,
        deliveryBasis: basis,
      },
    },
    ...(basis === 'ASSUMED'
      ? [
          {
            ...base,
            eventName: 'shipment.delivered_assumed',
            payload: { shipmentId: s.id, orderId: s.orderId },
          },
        ]
      : []),
  ];
}

interface TransitionSpec {
  readonly operation: string;
  readonly permission: string;
  readonly to: ShipmentStatus;
  readonly action: AuditAction;
  readonly allowed: (s: ShipmentRow, all: readonly ShipmentRow[]) => boolean;
  readonly validate: (errors: FieldErrors) => void;
  readonly reason?: string;
  /** Syarat di luar status, di bawah lock order dan shipment. */
  readonly guard?: (tx: PoolClient, scope: CompanyScope, s: ShipmentRow) => Promise<void>;
  readonly delivery?: (
    tx: PoolClient,
    scope: CompanyScope,
    f: FulfillmentRow,
  ) => Promise<{ basis: DeliveryBasis; on: string }>;
}

function transition(
  call: DomainCall,
  input: ShipmentMutationInput & Record<string, unknown>,
  spec: TransitionSpec,
): Promise<ShipmentDetail> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: spec.operation,
      permission: null,
      idempotencyKey,
      payload,
      authorize: async (tx, scope) => {
        const set = await requireWarehouses(tx, call.ctx, scope, spec.permission);
        await visibleShipment(tx, scope, set, input.shipmentId);
      },
      validate: (errors) => {
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        spec.validate(errors);
      },
      concurrency: 'inventory',
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const ref = await findShipmentRef(tx, input.shipmentId);
      if (ref === null) throw notFound(cid);
      const order = await lockOrder(tx, ref.orderId, cid);
      const { fulfillments } = await lockOrderFulfillments(tx, order.id);
      const f = fulfillments.find((x) => x.id === ref.fulfillmentId);
      const all = (await lockOrderShipments(tx, scope, order.id)).filter(
        (x) => x.fulfillmentId === ref.fulfillmentId,
      );
      const s = all.find((x) => x.id === input.shipmentId.toLowerCase());
      if (s === undefined || f === undefined) throw notFound(cid);
      if (iso(s.updatedAt) !== new Date(input.expectedUpdatedAt).toISOString()) {
        throw fail('CONFLICT', 'Pengiriman sudah diubah; muat ulang', cid, 'STALE_SHIPMENT');
      }
      if (!spec.allowed(s, all)) {
        throw fail(
          'INVALID_STATE_TRANSITION',
          'Status pengiriman tidak sesuai',
          cid,
          'SHIPMENT_STATE',
        );
      }
      await spec.guard?.(tx, scope, s);
      const delivery = await spec.delivery?.(tx, scope, f);
      await changeShipmentStatus(tx, fscope(scope), {
        shipment: s,
        to: spec.to,
        ...(delivery === undefined ? {} : { delivery }),
        ...(spec.reason === undefined ? {} : { reason: spec.reason }),
        actor: { type: 'USER', id: scope.userId },
      });
      await audit(
        tx,
        scope,
        spec.action,
        { type: 'shipment', id: s.id },
        { status: s.status, deliveryBasis: s.deliveryBasis, deliveredOn: s.deliveredOn },
        {
          status: spec.to,
          orderId: order.id,
          ...(delivery === undefined
            ? {}
            : { deliveryBasis: delivery.basis, deliveredOn: delivery.on }),
          ...(spec.reason === undefined ? {} : { reasonLength: spec.reason.length }),
        },
      );
      return {
        result: await detail(tx, scope, s.id),
        events: shipmentStatusEvents(s, spec.to, delivery?.basis ?? null),
      };
    },
  );
}

const inCourierHands = (s: ShipmentRow): boolean =>
  s.status === 'BOOKED' || s.status === 'IN_TRANSIT';
const assumed = (s: ShipmentRow): boolean =>
  s.status === 'DELIVERED' && s.deliveryBasis === 'ASSUMED';

/** `shipment.cancel`: `BOOKED → CANCELLED` (mis. resi salah ketik). */
export function cancelShipment(
  call: DomainCall,
  input: ShipmentMutationInput & { reason: string },
): Promise<ShipmentDetail> {
  return transition(
    call,
    { ...input },
    {
      operation: 'shipment.cancel',
      permission: BOOK,
      to: 'CANCELLED',
      action: 'shipment.cancelled',
      allowed: (s) => s.status === 'BOOKED',
      // Pembatalan dapat mengubah pengiriman mana yang memakai titipan (`13` §6.1).
      guard: async (tx, scope, s) => {
        const [charge] = await activeShipmentCharges(tx, scope, [s.id]);
        if (charge === undefined) return;
        throw new AppError(
          'CONFLICT',
          `Pengiriman sudah ditagih di ${charge.billNumber}`,
          scope.correlationId,
          { reason: 'SHIPMENT_BILLED', billNumber: charge.billNumber },
        );
      },
      validate: (errors) => checkReason(errors, input.reason),
      reason: String(input.reason).trim(),
    },
  );
}

/** `shipment.markDelivered`: → `DELIVERED` `ACTUAL`, tanggal antara handover dan hari ini. */
export function markShipmentDelivered(
  call: DomainCall,
  input: ShipmentMutationInput & { deliveredOn: string },
): Promise<ShipmentDetail> {
  return transition(
    call,
    { ...input },
    {
      operation: 'shipment.markDelivered',
      permission: MARK,
      to: 'DELIVERED',
      action: 'shipment.delivered',
      allowed: inCourierHands,
      validate: (errors) => {
        const t = `${String(input.deliveredOn)}T00:00:00Z`;
        if (
          typeof input.deliveredOn !== 'string' ||
          !DATE_RE.test(input.deliveredOn) ||
          Number.isNaN(Date.parse(t)) ||
          new Date(t).toISOString().slice(0, 10) !== input.deliveredOn
        ) {
          errors.add('deliveredOn', 'Tanggal YYYY-MM-DD');
        }
      },
      delivery: async (tx, scope, f) => {
        const { rows } = await tx.query<{ today: string; handed: string }>(
          `SELECT to_char((now() AT TIME ZONE timezone)::date, 'YYYY-MM-DD') AS today,
                  to_char(($2::timestamptz AT TIME ZONE timezone)::date, 'YYYY-MM-DD') AS handed
             FROM companies WHERE id = $1`,
          [scope.companyId, f.handedOverAt],
        );
        const r = rows[0] as { today: string; handed: string };
        if (input.deliveredOn < r.handed || input.deliveredOn > r.today) {
          throw new AppError(
            'VALIDATION_FAILED',
            'Tanggal terkirim tidak sah',
            scope.correlationId,
            { fieldErrors: { deliveredOn: [`Antara ${r.handed} dan ${r.today}`] } },
          );
        }
        return { basis: 'ACTUAL', on: input.deliveredOn };
      },
    },
  );
}

/** `shipment.markFailed`: gagal antar; shipment pengganti boleh dicatat (DEC-R1A-47). */
export function markShipmentFailed(
  call: DomainCall,
  input: ShipmentMutationInput & { reason: string },
): Promise<ShipmentDetail> {
  return transition(
    call,
    { ...input },
    {
      operation: 'shipment.markFailed',
      permission: MARK,
      to: 'FAILED',
      action: 'shipment.failed',
      allowed: (s) => inCourierHands(s) || assumed(s),
      validate: (errors) => checkReason(errors, input.reason),
      reason: String(input.reason).trim(),
    },
  );
}

/** `shipment.markReturned`: hanya mencatat status; stok dan refund di R1b (DEC-R1A-48). */
export function markShipmentReturned(
  call: DomainCall,
  input: ShipmentMutationInput & { reason: string },
): Promise<ShipmentDetail> {
  return transition(
    call,
    { ...input },
    {
      operation: 'shipment.markReturned',
      permission: MARK,
      to: 'RETURN_TO_SENDER',
      action: 'shipment.returned',
      // FAILED hanya bila ia shipment terakhir yang bukan CANCELLED (DEC-R1A-50).
      allowed: (s, all) =>
        inCourierHands(s) ||
        assumed(s) ||
        (s.status === 'FAILED' && all.find((x) => x.status !== 'CANCELLED')?.id === s.id),
      validate: (errors) => checkReason(errors, input.reason),
      reason: String(input.reason).trim(),
    },
  );
}

// ---------------------------------------------------------------------------
// Baca
// ---------------------------------------------------------------------------

/** Tanpa nama, telepon, email, atau alamat customer (`11` §8.3). */
export interface ShipmentView {
  readonly id: string;
  readonly status: string;
  readonly courierCode: string;
  /** Nama tampilan. */
  readonly courier: string;
  readonly trackingNumber: string | null;
  readonly bookedAt: string | null;
  readonly deliveryBasis: string | null;
  readonly deliveredOn: string | null;
  /** Versi untuk `expectedUpdatedAt`. */
  readonly updatedAt: string;
}

const view = (s: ShipmentRow): ShipmentView => ({
  id: s.id,
  status: s.status,
  courierCode: s.courierCode,
  courier: courierLabel(s.courierCode, s.courierName),
  trackingNumber: s.trackingNumber,
  bookedAt: iso(s.bookedAt),
  deliveryBasis: s.deliveryBasis,
  deliveredOn: s.deliveredOn,
  updatedAt: iso(s.updatedAt) as string,
});

export interface ShipmentListItem {
  readonly fulfillmentId: string;
  readonly fulfillmentNumber: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly warehouseId: string;
  readonly warehouseCode: string;
  readonly warehouseName: string;
  readonly handedOverAt: string;
  /** Shipment berlaku; `null` = belum pernah dicatat resi. */
  readonly shipment: ShipmentView | null;
}

export interface ShipmentDetail extends ShipmentView {
  readonly statusReason: string | null;
  readonly fulfillmentId: string;
  readonly fulfillmentNumber: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly orderStatus: string;
  readonly warehouseId: string;
  readonly warehouseCode: string;
  readonly warehouseName: string;
  readonly handedOverAt: string | null;
  /** Shipment berlaku fulfillment ini. */
  readonly isCurrent: boolean;
  readonly lines: readonly {
    readonly skuCode: string;
    readonly productName: string;
    readonly skuName: string;
    readonly qty: string;
  }[];
  readonly history: readonly {
    readonly id: string;
    readonly fromStatus: string | null;
    readonly toStatus: string;
    readonly deliveryBasis: string | null;
    readonly deliveredOn: string | null;
    readonly reason: string | null;
    readonly actorType: string;
    readonly occurredAt: string;
  }[];
  readonly others: readonly ShipmentView[];
}

async function detail(
  tx: PoolClient,
  scope: Pick<CompanyScope, 'tenantId' | 'companyId'>,
  shipmentId: string,
): Promise<ShipmentDetail> {
  const ref = (await findShipmentRef(tx, shipmentId)) as { orderId: string; fulfillmentId: string };
  const all = await listFulfillmentShipments(tx, scope, ref.fulfillmentId);
  const s = all.find((x) => x.id === shipmentId) as ShipmentRow;
  const { fulfillments, lines } = await readFulfillments(tx, [ref.fulfillmentId]);
  const f = fulfillments[0] as FulfillmentRow;
  const { rows: o } = await tx.query<{ order_number: string; status: string }>(
    `SELECT order_number, status FROM orders WHERE id = $1`,
    [ref.orderId],
  );
  const { rows: ol } = await tx.query<{
    id: string;
    line_no: number;
    sku_code: string;
    product_name: string;
    sku_name: string;
  }>(`SELECT id, line_no, sku_code, product_name, sku_name FROM order_lines WHERE order_id = $1`, [
    ref.orderId,
  ]);
  const info = new Map(ol.map((r) => [r.id, r]));
  const warehouse = (await warehouseLabels(tx, [f.warehouseId])).get(f.warehouseId);
  const events = await listShipmentEvents(tx, scope, s.id);
  return {
    ...view(s),
    statusReason: s.statusReason,
    fulfillmentId: f.id,
    fulfillmentNumber: f.fulfillmentNumber,
    orderId: f.orderId,
    orderNumber: o[0]?.order_number ?? '',
    orderStatus: o[0]?.status ?? '',
    warehouseId: f.warehouseId,
    warehouseCode: warehouse?.code ?? '',
    warehouseName: warehouse?.name ?? '',
    handedOverAt: iso(f.handedOverAt),
    isCurrent: currentShipment(all)?.id === s.id,
    lines: lines
      .filter((l) => effectiveQty(l) > 0n)
      .map((l) => ({ line: l, i: info.get(l.orderLineId) }))
      .sort((a, b) => (a.i?.line_no ?? 0) - (b.i?.line_no ?? 0))
      .map(({ line, i }) => ({
        skuCode: i?.sku_code ?? '',
        productName: i?.product_name ?? '',
        skuName: i?.sku_name ?? '',
        qty: formatScaled(effectiveQty(line), QTY_SCALE),
      })),
    history: events.map((e) => ({
      id: e.id,
      fromStatus: e.fromStatus,
      toStatus: e.toStatus,
      deliveryBasis: e.deliveryBasis,
      deliveredOn: e.deliveredOn,
      reason: e.reason,
      actorType: e.actorType,
      occurredAt: iso(e.occurredAt) as string,
    })),
    others: all.filter((x) => x.id !== s.id).map(view),
  };
}

async function runScoped<T>(
  call: DomainCall,
  permission: string,
  fn: (tx: PoolClient, scope: CompanyScope, set: WarehouseSet) => Promise<T>,
): Promise<T> {
  const scope = requireCompanyScope(call.ctx);
  try {
    return await withResolvedContext(call.pool, call.ctx, async (tx) =>
      fn(tx, scope, await requireWarehouses(tx, call.ctx, scope, permission)),
    );
  } catch (error) {
    return mapDatabaseError(error, scope.correlationId);
  }
}

/** `shipment.get`. */
export function getShipment(
  call: DomainCall,
  input: { shipmentId?: unknown },
): Promise<ShipmentDetail> {
  return runScoped(call, READ, async (tx, scope, set) => {
    const s = await visibleShipment(tx, scope, set, input.shipmentId);
    return detail(tx, scope, s.id);
  });
}

export interface ShipmentListInput {
  needsTracking?: boolean;
  status?: string;
  warehouseId?: string;
  orderId?: string;
  /** Awalan nomor order. */
  orderNumber?: string;
  cursor?: string;
  limit?: number;
}

/** `shipment.list` — fulfillment `HANDED_OVER` order `FLAT_RATE` + shipment berlakunya. */
export function listShipments(
  call: DomainCall,
  input: ShipmentListInput,
): Promise<{ items: ShipmentListItem[]; nextCursor: string | null }> {
  return runScoped(call, READ, async (tx, scope, set) => {
    const errors = new FieldErrors();
    if (
      input.status !== undefined &&
      !(SHIPMENT_STATUSES as readonly string[]).includes(input.status)
    ) {
      errors.add('status', 'Status pengiriman tidak dikenal');
    }
    if (input.needsTracking !== undefined && typeof input.needsTracking !== 'boolean') {
      errors.add('needsTracking', 'Harus boolean');
    }
    checkUuid(errors, 'warehouseId', input.warehouseId, true);
    checkUuid(errors, 'orderId', input.orderId, true);
    checkUuid(errors, 'cursor', input.cursor, true);
    if (
      input.orderNumber !== undefined &&
      (typeof input.orderNumber !== 'string' || !NUMBER_RE.test(input.orderNumber))
    ) {
      errors.add('orderNumber', 'Huruf besar/angka/-, maks 32');
    }
    if (
      input.limit !== undefined &&
      (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)
    ) {
      errors.add('limit', 'Bilangan bulat 1–100');
    }
    errors.throwIfAny(scope.correlationId);
    let warehouseIds: string[] | null = set === null ? null : [...set];
    if (typeof input.warehouseId === 'string') {
      const w = input.warehouseId.toLowerCase();
      warehouseIds = warehouseIds === null || warehouseIds.includes(w) ? [w] : [];
    }
    let orderIds: string[] | null = null;
    if (input.orderNumber !== undefined) {
      orderIds = await findOrderIdsByNumberPrefix(tx, input.orderNumber, scope.correlationId);
    }
    if (typeof input.orderId === 'string') {
      const id = input.orderId.toLowerCase();
      orderIds = orderIds === null || orderIds.includes(id) ? [id] : [];
    }
    if (warehouseIds?.length === 0 || orderIds?.length === 0) {
      return { items: [], nextCursor: null };
    }
    const page = await pageShippableFulfillments(tx, scope, {
      ...(input.needsTracking === undefined ? {} : { needsTracking: input.needsTracking }),
      ...(input.status === undefined ? {} : { status: input.status as ShipmentStatus }),
      warehouseIds,
      orderIds,
      orderFilter: { sql: orderUsesMethodSql, value: await listFlatRateMethodIds(tx) },
      ...(typeof input.cursor === 'string' ? { cursor: input.cursor } : {}),
      limit: input.limit ?? 50,
    });
    const { rows: numbers } = await tx.query<{ id: string; order_number: string }>(
      `SELECT id, order_number FROM orders WHERE id = ANY($1::uuid[])`,
      [[...new Set(page.rows.map((r) => r.orderId))]],
    );
    const numberOf = new Map(numbers.map((r) => [r.id, r.order_number]));
    const labels = await warehouseLabels(
      tx,
      page.rows.map((r) => r.warehouseId),
    );
    return {
      items: page.rows.map((r) => ({
        fulfillmentId: r.fulfillmentId,
        fulfillmentNumber: r.fulfillmentNumber,
        orderId: r.orderId,
        orderNumber: numberOf.get(r.orderId) ?? '',
        warehouseId: r.warehouseId,
        warehouseCode: labels.get(r.warehouseId)?.code ?? '',
        warehouseName: labels.get(r.warehouseId)?.name ?? '',
        handedOverAt: iso(r.handedOverAt) as string,
        shipment: r.shipment === null ? null : view(r.shipment),
      })),
      nextCursor: page.nextCursor,
    };
  });
}

export interface ShipmentRecipient {
  readonly fulfillmentId: string;
  readonly orderNumber: string;
  readonly recipientName: string;
  readonly phone: string;
  readonly line1: string;
  readonly line2: string | null;
  readonly district: string;
  readonly city: string;
  readonly province: string;
  readonly postalCode: string;
  readonly note: string | null;
}

/**
 * `shipment.recipient` (`11` §8.5, DEC-R1A-49): nama, telepon, dan alamat untuk menyiapkan
 * paket. Bacaan tanpa kunci idempotency — hasilnya tidak pernah disimpan — dan setiap panggilan
 * menulis audit di transaksi yang sama; audit gagal berarti data tidak dikembalikan.
 */
export function getShipmentRecipient(
  call: DomainCall,
  input: { fulfillmentId?: unknown },
): Promise<ShipmentRecipient> {
  return runScoped(call, BOOK, async (tx, scope, set) => {
    // Scope company bukan operator gudang tertentu: butuh hak data customer juga.
    if (set === null && !companyWide(call.ctx, CUSTOMER_READ)) {
      throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
    }
    const ref = await visibleFulfillment(tx, scope, set, input.fulfillmentId);
    const f = (await readFulfillments(tx, [ref.id])).fulfillments[0] as FulfillmentRow;
    const current = currentShipment(await listFulfillmentShipments(tx, scope, ref.id));
    const { rows } = await tx.query<{
      order_number: string;
      address: CheckoutAddress | null;
    }>(`SELECT order_number, snapshot -> 'address' AS address FROM orders WHERE id = $1`, [
      ref.orderId,
    ]);
    const address = rows[0]?.address ?? null;
    if (
      address === null ||
      !RECIPIENT_STATUSES.has(f.status) ||
      current?.status === 'DELIVERED' ||
      current?.status === 'RETURN_TO_SENDER' ||
      (await orderMethodType(tx, ref.orderId)) !== 'FLAT_RATE'
    ) {
      throw fail(
        'INVALID_STATE_TRANSITION',
        'Alamat hanya tersedia selama paket diproses',
        scope.correlationId,
        'RECIPIENT_NOT_AVAILABLE',
      );
    }
    await audit(tx, scope, 'shipment.recipient_viewed', { type: 'fulfillment', id: ref.id }, null, {
      fulfillmentId: ref.id,
      orderId: ref.orderId,
    });
    return {
      fulfillmentId: ref.id,
      orderNumber: rows[0]?.order_number ?? '',
      recipientName: address.recipientName,
      phone: address.phone,
      line1: address.line1,
      line2: address.line2 ?? null,
      district: address.district,
      city: address.city,
      province: address.province,
      postalCode: address.postalCode,
      note: address.note ?? null,
    };
  });
}

/** Isi email satu paket (`11` §8.8): tanpa alamat, telepon, dan alasan. */
export interface ShipmentNotificationContext {
  readonly status: string;
  readonly deliveryBasis: string | null;
  readonly deliveredOn: string | null;
  readonly courier: string;
  readonly trackingNumber: string | null;
  readonly lines: ShipmentDetail['lines'];
}

/** Konteks company (RLS); `null` bila shipment tidak ada. */
export async function getShipmentNotificationContext(
  tx: PoolClient,
  scope: Pick<CompanyScope, 'tenantId' | 'companyId'>,
  shipmentId: string,
): Promise<ShipmentNotificationContext | null> {
  if ((await findShipmentRef(tx, shipmentId)) === null) return null;
  const d = await detail(tx, scope, shipmentId);
  return {
    status: d.status,
    deliveryBasis: d.deliveryBasis,
    deliveredOn: d.deliveredOn,
    courier: d.courier,
    trackingNumber: d.trackingNumber,
    lines: d.lines,
  };
}
