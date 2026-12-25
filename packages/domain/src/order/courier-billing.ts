/**
 * Titipan ongkir di sisi Order — kontrak R1a `13` §1, §6–§7 (S8b; FR-079, FR-080). Order menyediakan
 * kunci order dan meneruskan tagihan, tanda "tidak akan ditagih", dan penutupan ke Fulfillment.
 * Modul ini tidak mengenal bill: Purchasing yang memanggilnya.
 *
 * Urutan lock: `orders` (urut id) → shipment (urut id) → periode → mapping → counter jurnal.
 */
import type { Pool, PoolClient } from 'pg';
import { withTenantContext } from '@solva/db';
import { AppError, uuidv7 } from '@solva/shared';
import type { CompanyScope } from '../catalog/mutation.js';
import { findFulfillmentRef } from '../fulfillment/fulfillments.js';
import {
  closePassThrough,
  openClosures,
  openPassThroughTotal,
  pageOpenPassThrough,
  passThroughBalances,
  recordCourierBillVoided,
  recordCourierBilled,
  reopenClosures,
} from '../fulfillment/pass-through.js';
import type { OpenClosure } from '../fulfillment/pass-through.js';
import {
  handedOverFulfillments,
  insertBillingWaiver,
  insertShipmentCharges,
  mainBillNumbers,
  voidShipmentCharges,
  waivedFulfillments,
} from '../fulfillment/shipment-billing.js';
import type { ChargeKind, HandedOverFulfillment } from '../fulfillment/shipment-billing.js';
import {
  courierLabel,
  findShipmentsByTracking,
  firstCourierShipment,
  readShipments,
  shipmentsByOrder,
} from '../fulfillment/shipments.js';
import type { ShipmentRow, ShipmentStatus } from '../fulfillment/shipments.js';
import { listFlatRateMethodIds } from '../fulfillment/shipping-methods.js';
import { VALUE_SCALE, formatScaled } from '../inventory/decimal.js';
import { SYSTEM_ACTOR_ID } from '../jobs/scheduled.js';
import type { CompanyRef, JobReport } from '../jobs/scheduled.js';
import { appendEvent } from '../outbox/outbox.js';
import { shippingAllocatedByOrder } from '../payment/refund-shares.js';
import { lockOrderSkipLocked } from './lifecycle.js';
import { getOrderNumbers } from './payment-ops.js';
import { BATCH, MAX_PER_RUN, companyDay, runPerCompany } from './shipment-jobs.js';
import type { ShipmentJobOptions } from './shipment-jobs.js';

interface Tenancy {
  readonly tenantId: string;
  readonly companyId: string;
}

const money = (n: bigint): string => formatScaled(n, VALUE_SCALE);
const unique = (ids: readonly string[]): string[] => [...new Set(ids)];

interface OrderHead {
  readonly id: string;
  readonly orderNumber: string;
  readonly status: string;
  readonly shippingMethodId: string;
}

async function readOrders(
  tx: PoolClient,
  scope: Tenancy,
  ids: readonly string[],
  lock: boolean,
): Promise<Map<string, OrderHead>> {
  const { rows } = await tx.query<{
    id: string;
    order_number: string;
    status: string;
    shipping_method_id: string;
  }>(
    `SELECT id, order_number, status, shipping_method_id FROM orders
      WHERE tenant_id = $1 AND company_id = $2 AND id = ANY($3::uuid[])
      ORDER BY id${lock ? ' FOR UPDATE' : ''}`,
    [scope.tenantId, scope.companyId, ids],
  );
  return new Map(
    rows.map((r) => [
      r.id,
      {
        id: r.id,
        orderNumber: r.order_number,
        status: r.status,
        shippingMethodId: r.shipping_method_id,
      },
    ]),
  );
}

// ---------------------------------------------------------------------------
// Shipment untuk tagihan
// ---------------------------------------------------------------------------

export interface BillableShipment {
  readonly shipmentId: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly trackingNumber: string | null;
  readonly courierName: string;
  readonly status: ShipmentStatus;
  /** Bill yang sudah memuat ongkir utamanya; `null` bila belum tertagih. */
  readonly billedIn: string | null;
}

async function describe(
  tx: PoolClient,
  scope: Tenancy,
  rows: readonly ShipmentRow[],
): Promise<BillableShipment[]> {
  const numbers = await getOrderNumbers(tx, unique(rows.map((s) => s.orderId)));
  const billed = await mainBillNumbers(
    tx,
    scope,
    rows.map((s) => s.id),
  );
  return rows.map((s) => ({
    shipmentId: s.id,
    orderId: s.orderId,
    orderNumber: numbers.get(s.orderId) ?? '',
    trackingNumber: s.trackingNumber,
    courierName: courierLabel(s.courierCode, s.courierName),
    status: s.status,
    billedIn: billed.get(s.id) ?? null,
  }));
}

/** Shipment kurir per resi (`13` §6 matchShipments); kunci = resi huruf besar. */
export async function matchTracking(
  tx: PoolClient,
  scope: Tenancy,
  trackingKeys: readonly string[],
): Promise<Map<string, BillableShipment[]>> {
  const rows = (await findShipmentsByTracking(tx, scope, unique(trackingKeys))).filter(
    (s) => s.courierCode !== 'SELF',
  );
  const out = new Map<string, BillableShipment[]>();
  for (const s of await describe(tx, scope, rows)) {
    const key = (s.trackingNumber ?? '').toUpperCase();
    out.set(key, [...(out.get(key) ?? []), s]);
  }
  return out;
}

/** Data shipment untuk tampilan bill. */
export async function describeShipments(
  tx: PoolClient,
  scope: Tenancy,
  ids: readonly string[],
): Promise<Map<string, BillableShipment>> {
  const rows = [...(await readShipments(tx, scope, ids)).values()];
  return new Map((await describe(tx, scope, rows)).map((s) => [s.shipmentId, s]));
}

// ---------------------------------------------------------------------------
// Pembagian tagihan (13 §6.1, §7.1)
// ---------------------------------------------------------------------------

export type ChargeProblem =
  | 'SHIPMENT_NOT_FOUND'
  | 'SHIPMENT_NOT_BOOKED'
  | 'SELF_DELIVERY'
  | 'SHIPMENT_ALREADY_BILLED'
  | 'MAIN_CHARGE_REQUIRED';

export interface ChargeLine {
  readonly shipmentId: string;
  readonly kind: ChargeKind;
  /** Skala 4, > 0. */
  readonly amount: bigint;
}

export interface EvaluatedCharge extends ChargeLine {
  readonly shipment: ShipmentRow | null;
  readonly orderNumber: string | null;
  readonly problem: ChargeProblem | null;
  /** Bill yang sudah menagih shipment ini. */
  readonly billedIn: string | null;
  readonly passThrough: bigint;
  readonly seller: bigint;
}

/**
 * Periksa dan bagi baris tagihan menurut urutannya. Dengan `lock`, order dan shipment dikunci dan
 * hasilnya berlaku sampai commit; tanpa `lock` hanya pratinjau. Baris bermasalah tidak dibagi.
 */
export async function evaluateCharges(
  tx: PoolClient,
  scope: Tenancy,
  lines: readonly ChargeLine[],
  lock: boolean,
): Promise<EvaluatedCharge[]> {
  // Order sebuah shipment tidak pernah berubah, jadi aman dibaca sebelum dikunci.
  const refs = await readShipments(tx, scope, unique(lines.map((l) => l.shipmentId)));
  const orderIds = unique([...refs.values()].map((s) => s.orderId));
  const orders = await readOrders(tx, scope, orderIds, lock);
  const shipments = await shipmentsByOrder(tx, scope, orderIds, lock);
  const balances = await passThroughBalances(tx, scope, orderIds);
  const billed = await mainBillNumbers(tx, scope, [...refs.keys()]);
  const mainHere = new Set(lines.filter((l) => l.kind === 'MAIN').map((l) => l.shipmentId));
  const left = new Map([...balances].map(([id, b]) => [id, b.balance]));
  return lines.map((l) => {
    const orderId = refs.get(l.shipmentId)?.orderId;
    const all = orderId === undefined ? [] : (shipments.get(orderId) ?? []);
    const shipment = all.find((s) => s.id === l.shipmentId) ?? null;
    const billedIn = billed.get(l.shipmentId) ?? null;
    const problem: ChargeProblem | null =
      shipment === null
        ? 'SHIPMENT_NOT_FOUND'
        : shipment.courierCode === 'SELF'
          ? 'SELF_DELIVERY'
          : shipment.bookedAt === null
            ? 'SHIPMENT_NOT_BOOKED'
            : l.kind === 'MAIN'
              ? billedIn === null
                ? null
                : 'SHIPMENT_ALREADY_BILLED'
              : billedIn === null && !mainHere.has(l.shipmentId)
                ? 'MAIN_CHARGE_REQUIRED'
                : null;
    let passThrough = 0n;
    if (
      problem === null &&
      shipment !== null &&
      l.kind !== 'RETURN' &&
      firstCourierShipment(all, shipment.fulfillmentId)?.id === shipment.id
    ) {
      const balance = left.get(shipment.orderId) ?? 0n;
      passThrough = l.amount < balance ? l.amount : balance;
      left.set(shipment.orderId, balance - passThrough);
    }
    return {
      ...l,
      shipment,
      orderNumber: orderId === undefined ? null : (orders.get(orderId)?.orderNumber ?? null),
      problem,
      billedIn,
      passThrough,
      seller: problem === null ? l.amount - passThrough : 0n,
    };
  });
}

/** Σ `COLLECTED` = porsi ongkir P-01 untuk setiap order (`13` §6.1 butir 4). */
export async function assertPassThroughComplete(
  tx: PoolClient,
  scope: CompanyScope,
  orderIds: readonly string[],
): Promise<void> {
  const ids = unique(orderIds);
  const balances = await passThroughBalances(tx, scope, ids);
  const allocated = await shippingAllocatedByOrder(tx, scope, ids);
  const bad = ids.filter((id) => (balances.get(id)?.collected ?? 0n) !== (allocated.get(id) ?? 0n));
  if (bad.length > 0) {
    throw new AppError(
      'INTERNAL_ERROR',
      'Titipan ongkir order belum lengkap; jalankan skrip susulan titipan',
      scope.correlationId,
      { reason: 'PASS_THROUGH_MISMATCH', orderIds: bad },
    );
  }
}

/** Catat baris bill yang diposting: `shipment_charges` dan entri `COURIER_BILLED`. */
export async function recordCharges(
  tx: PoolClient,
  scope: Tenancy,
  billNumber: string,
  lines: readonly (EvaluatedCharge & { readonly billLineId: string })[],
): Promise<void> {
  const rows = lines.map((l) => ({
    billLineId: l.billLineId,
    shipmentId: l.shipmentId,
    orderId: (l.shipment as ShipmentRow).orderId,
    kind: l.kind,
    passThrough: money(l.passThrough),
    used: l.passThrough > 0n,
  }));
  await insertShipmentCharges(tx, scope, billNumber, rows);
  await recordCourierBilled(
    tx,
    scope,
    rows.filter((r) => r.used).map((r) => ({ ...r, amount: r.passThrough })),
  );
}

export interface VoidLine {
  readonly billLineId: string;
  readonly orderId: string;
  readonly usedPassThrough: boolean;
}

/** Kunci order bill, lalu penutupan yang harus dibalik: hanya order yang barisnya memakai titipan. */
export async function lockChargesForVoid(
  tx: PoolClient,
  scope: Tenancy,
  lines: readonly VoidLine[],
): Promise<OpenClosure[]> {
  const ids = unique(lines.map((l) => l.orderId));
  await readOrders(tx, scope, ids, true);
  await shipmentsByOrder(tx, scope, ids, true);
  return openClosures(
    tx,
    scope,
    unique(lines.filter((l) => l.usedPassThrough).map((l) => l.orderId)),
  );
}

export async function voidCharges(
  tx: PoolClient,
  scope: CompanyScope,
  lines: readonly VoidLine[],
  closures: readonly OpenClosure[],
  journal: {
    readonly documentDate: string;
    readonly periodId: string;
    readonly description: string;
  },
): Promise<void> {
  const ids = lines.map((l) => l.billLineId);
  await voidShipmentCharges(tx, scope, ids);
  await recordCourierBillVoided(tx, scope, ids);
  await reopenClosures(tx, scope, closures, journal);
}

// ---------------------------------------------------------------------------
// Syarat penutupan dan tanda "tidak akan ditagih" (13 §7.2, §7.3)
// ---------------------------------------------------------------------------

/** Yang ditunggu satu fulfillment `HANDED_OVER` sebelum titipan ordernya ditutup. */
export type BillingWait = 'TRACKING' | 'DELIVERY' | 'BILL';

const inHand = (s: ShipmentRow): boolean => s.status === 'BOOKED' || s.status === 'IN_TRANSIT';

function waitingFor(
  own: readonly ShipmentRow[],
  first: ShipmentRow | null,
  billed: ReadonlyMap<string, string>,
  waived: boolean,
): BillingWait | null {
  if (waived) return null;
  if (first !== null) return billed.has(first.id) ? null : 'BILL';
  // Tersisa "Diantar toko": terkirim = tanpa tagihan (DEC-R1A-66).
  if (own.some((s) => s.status === 'DELIVERED')) return null;
  return own.some(inHand) ? 'DELIVERY' : 'TRACKING';
}

interface FulfillmentBilling extends HandedOverFulfillment {
  readonly waitingFor: BillingWait | null;
  readonly canWaive: boolean;
}

async function fulfillmentBilling(
  tx: PoolClient,
  scope: Tenancy,
  orderIds: readonly string[],
): Promise<Map<string, FulfillmentBilling[]>> {
  const shipments = await shipmentsByOrder(tx, scope, orderIds, false);
  const billed = await mainBillNumbers(
    tx,
    scope,
    [...shipments.values()].flat().map((s) => s.id),
  );
  const waived = await waivedFulfillments(tx, scope, orderIds);
  const out = new Map<string, FulfillmentBilling[]>();
  for (const f of await handedOverFulfillments(tx, scope, orderIds)) {
    const all = shipments.get(f.orderId) ?? [];
    const own = all.filter((s) => s.fulfillmentId === f.id);
    const wait = waitingFor(own, firstCourierShipment(all, f.id), billed, waived.has(f.id));
    const list = out.get(f.orderId) ?? [];
    list.push({ ...f, waitingFor: wait, canWaive: wait !== null && !own.some(inHand) });
    out.set(f.orderId, list);
  }
  return out;
}

const GOODS_DONE = new Set(['FULFILLED', 'COMPLETED']);

/** Order yang semua syarat penutupannya terpenuhi (selain saldo). */
async function settledOrders(
  tx: PoolClient,
  scope: Tenancy,
  orderIds: readonly string[],
): Promise<Set<string>> {
  const orders = await readOrders(tx, scope, orderIds, false);
  const ids = [...orders.values()].filter((o) => GOODS_DONE.has(o.status)).map((o) => o.id);
  if (ids.length === 0) return new Set();
  const billing = await fulfillmentBilling(tx, scope, ids);
  return new Set(
    ids.filter((id) => {
      const list = billing.get(id) ?? [];
      return list.length > 0 && list.every((f) => f.waitingFor === null);
    }),
  );
}

/** `purchasing.fulfillment.waiveBilling` di sisi Order (`13` §7.2). */
export async function waiveFulfillmentBilling(
  tx: PoolClient,
  scope: CompanyScope,
  input: { readonly fulfillmentId: string; readonly reason: string },
): Promise<{ readonly waiverId: string; readonly orderId: string }> {
  const cid = scope.correlationId;
  const missing = (): AppError => new AppError('NOT_FOUND', 'Fulfillment tidak ditemukan', cid);
  const id = input.fulfillmentId.toLowerCase();
  const ref = await findFulfillmentRef(tx, id);
  if (ref === null) throw missing();
  const order = (await readOrders(tx, scope, [ref.orderId], true)).get(ref.orderId);
  if (order === undefined) throw missing();
  await shipmentsByOrder(tx, scope, [order.id], true);
  if ((await waivedFulfillments(tx, scope, [order.id])).has(id)) {
    throw new AppError('CONFLICT', 'Fulfillment ini sudah ditandai', cid, {
      reason: 'BILLING_ALREADY_WAIVED',
    });
  }
  const flat = (await listFlatRateMethodIds(tx)).includes(order.shippingMethodId);
  const f = (await fulfillmentBilling(tx, scope, [order.id]))
    .get(order.id)
    ?.find((x) => x.id === id);
  if (!flat || f?.canWaive !== true) {
    throw new AppError(
      'INVALID_STATE_TRANSITION',
      'Hanya untuk barang yang sudah diserahkan, belum tertagih, dan tidak sedang dikirim',
      cid,
      { reason: 'BILLING_NOT_WAIVABLE' },
    );
  }
  const waiverId = await insertBillingWaiver(tx, scope, {
    fulfillmentId: id,
    orderId: order.id,
    reason: input.reason,
    userId: scope.userId,
  });
  return { waiverId, orderId: order.id };
}

// ---------------------------------------------------------------------------
// Laporan titipan terbuka (13 §8)
// ---------------------------------------------------------------------------

export interface OpenPassThroughRow {
  readonly orderId: string;
  readonly orderNumber: string;
  readonly collectedOn: string;
  readonly collected: string;
  readonly used: string;
  readonly balance: string;
  /**
   * `HANDOVER` barang belum semua diserahkan; `REFUND` order batal menunggu refund; `CLOSING`
   * syarat terpenuhi dan menunggu job; selebihnya dari paket-paketnya.
   */
  readonly waitingFor: readonly (BillingWait | 'HANDOVER' | 'REFUND' | 'CLOSING')[];
  readonly fulfillments: readonly {
    readonly fulfillmentId: string;
    readonly fulfillmentNumber: string;
    readonly waitingFor: BillingWait | null;
    readonly canWaive: boolean;
  }[];
}

export async function openPassThroughRows(
  tx: PoolClient,
  scope: Tenancy,
  input: { readonly after: string | null; readonly limit: number },
): Promise<OpenPassThroughRow[]> {
  const open = await pageOpenPassThrough(tx, scope, input);
  const ids = open.map((o) => o.orderId);
  const orders = await readOrders(tx, scope, ids, false);
  const billing = await fulfillmentBilling(tx, scope, ids);
  return open.map((o) => {
    const order = orders.get(o.orderId);
    const list = billing.get(o.orderId) ?? [];
    const waits = new Set<OpenPassThroughRow['waitingFor'][number]>();
    if (order?.status === 'CANCELLED') waits.add('REFUND');
    else if (!GOODS_DONE.has(order?.status ?? '')) waits.add('HANDOVER');
    for (const f of list) if (f.waitingFor !== null) waits.add(f.waitingFor);
    if (waits.size === 0) waits.add('CLOSING');
    return {
      orderId: o.orderId,
      orderNumber: order?.orderNumber ?? '',
      collectedOn: o.collectedOn,
      collected: o.collected,
      used: o.used,
      balance: o.balance,
      waitingFor: [...waits],
      fulfillments: list.map((f) => ({
        fulfillmentId: f.id,
        fulfillmentNumber: f.number,
        waitingFor: f.waitingFor,
        canWaive: f.canWaive,
      })),
    };
  });
}

export { openPassThroughTotal as orderPassThroughTotal };

// ---------------------------------------------------------------------------
// Job penutupan (13 §7.3)
// ---------------------------------------------------------------------------

async function closeOne(pool: Pool, c: CompanyRef, orderId: string): Promise<boolean> {
  return withTenantContext(pool, c, async (tx) => {
    const order = await lockOrderSkipLocked(tx, orderId);
    if (order === null) return false; // sedang dikunci (bill, void, handover); putaran berikutnya
    await shipmentsByOrder(tx, c, [orderId], true);
    const balance = (await passThroughBalances(tx, c, [orderId])).get(orderId)?.balance ?? 0n;
    if (balance <= 0n || !(await settledOrders(tx, c, [orderId])).has(orderId)) return false;
    const correlationId = uuidv7();
    const { today } = await companyDay(tx, c, 0);
    const amount = money(balance);
    await closePassThrough(
      tx,
      { ...c, correlationId, userId: SYSTEM_ACTOR_ID, actorType: 'SYSTEM' },
      { orderId, orderNumber: order.orderNumber, amount, documentDate: today },
    );
    await appendEvent(tx, {
      eventId: uuidv7(),
      eventName: 'shipping_pass_through.closed',
      occurredAt: new Date(),
      tenantId: c.tenantId,
      companyId: c.companyId,
      aggregateType: 'order',
      aggregateId: orderId,
      correlationId,
      actor: { type: 'SYSTEM', id: SYSTEM_ACTOR_ID },
      payload: { orderId, amount },
    });
    return true;
  });
}

/** `shipping.closePassThrough`: sisa titipan order yang selesai menjadi surplus (P-15). */
export function runPassThroughClosureJob(
  pool: Pool,
  options: ShipmentJobOptions = {},
): Promise<JobReport> {
  const limit = options.batch ?? BATCH;
  const max = options.maxPerRun ?? MAX_PER_RUN;
  return runPerCompany(pool, options, async (c, attempt) => {
    let n = 0;
    let after: string | null = null;
    for (;;) {
      const { page, ready }: { page: string[]; ready: Set<string> } = await withTenantContext(
        pool,
        c,
        async (tx) => {
          const ids = (await pageOpenPassThrough(tx, c, { after, limit })).map((o) => o.orderId);
          return { page: ids, ready: await settledOrders(tx, c, ids) };
        },
      );
      for (const id of page) {
        if (ready.has(id) && (await attempt(id, () => closeOne(pool, c, id)))) n += 1;
        if (n >= max) return n;
      }
      if (page.length < limit) return n;
      after = page.at(-1) as string;
    }
  });
}
