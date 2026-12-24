/**
 * Job S7b — kontrak R1a `11` §8.4 (FR-077) dan §8.6 (FR-062), setiap jam (architecture 7.7.4).
 *
 * - `runShipmentAutoDeliverJob`: shipment di tangan kurir ≥ N hari sejak resi dicatat →
 *   `DELIVERED` `ASSUMED`.
 * - `runOrderCompletionJob`: order `FULFILLED` yang semua paketnya terkirim (atau pickup yang
 *   semua barangnya diserahkan) ≥ N hari → `COMPLETED`.
 *
 * Semua hari dihitung di zona waktu company. Satu transaksi per order dengan order dikunci
 * `SKIP LOCKED` dan syarat diperiksa ulang di bawah lock; kandidat ditelusuri dengan kursor
 * sampai habis, sehingga baris yang gagal atau tertahan tidak menghalangi baris berikutnya.
 */
import type { Pool, PoolClient } from 'pg';
import { withTenantContext } from '@solva/db';
import { uuidv7 } from '@solva/shared';
import { lockOrderFulfillments } from '../fulfillment/fulfillments.js';
import {
  changeShipmentStatus,
  listDueShipments,
  listFulfilledDeliveryDates,
  lockOrderShipments,
} from '../fulfillment/shipments.js';
import type { DueShipment } from '../fulfillment/shipments.js';
import { listFlatRateMethodIds } from '../fulfillment/shipping-methods.js';
import { forEachCompany } from '../jobs/scheduled.js';
import type { CompanyRef, JobReport } from '../jobs/scheduled.js';
import { appendEvent } from '../outbox/outbox.js';
import { readShippingParameters } from '../registry/parameters.js';
import { lockOrderSkipLocked } from './lifecycle.js';
import { transitionOrder } from './payment-ops.js';
import { shipmentStatusEvents } from './shipment-flow.js';

const SYSTEM_ACTOR_ID = '00000000-0000-7000-8000-000000000000';
const BATCH = 200;
/**
 * Batas hasil per company per putaran: job berbagi loop dengan relay outbox dan expiry, jadi
 * tumpukan besar dicicil. Yang tertahan atau gagal tidak dihitung, sehingga tidak menghabiskan jatah.
 */
const MAX_PER_RUN = 1000;

export interface ShipmentJobOptions {
  readonly onError?: (company: CompanyRef, error: unknown) => void;
  readonly onOrderError?: (company: CompanyRef, orderId: string, error: unknown) => void;
  /** Ukuran halaman (uji). */
  readonly batch?: number;
  readonly maxPerRun?: number;
}

/** Jalankan per company; `failures` = company gagal + order gagal. */
async function runPerCompany(
  pool: Pool,
  options: ShipmentJobOptions,
  fn: (
    c: CompanyRef,
    attempt: (orderId: string, one: () => Promise<boolean>) => Promise<boolean>,
  ) => Promise<number>,
): Promise<JobReport> {
  let orderFailures = 0;
  const report = await forEachCompany(
    pool,
    (c) =>
      fn(c, async (orderId, one) => {
        try {
          return await one();
        } catch (error) {
          orderFailures += 1;
          options.onOrderError?.(c, orderId, error);
          return false;
        }
      }),
    options.onError,
  );
  return { ...report, failures: report.failures + orderFailures };
}

/** Hari ini di zona waktu company, dan awal hari (`today − days + 1`) sebagai batas waktu. */
async function companyDay(
  tx: PoolClient,
  c: CompanyRef,
  days: number,
): Promise<{ today: string; before: Date }> {
  const { rows } = await tx.query<{ today: string; before: Date }>(
    `SELECT to_char(d.today, 'YYYY-MM-DD') AS today,
            ((d.today - $2::int + 1)::timestamp AT TIME ZONE d.timezone) AS before
       FROM (SELECT timezone, (now() AT TIME ZONE timezone)::date AS today
               FROM companies WHERE id = $1) d`,
    [c.companyId, days],
  );
  return rows[0] as { today: string; before: Date };
}

async function deliverOne(pool: Pool, c: CompanyRef, due: DueShipment): Promise<boolean> {
  return withTenantContext(pool, c, async (tx) => {
    const order = await lockOrderSkipLocked(tx, due.orderId);
    if (order === null) return false; // sedang dikunci; putaran berikutnya
    await lockOrderFulfillments(tx, order.id);
    const s = (await lockOrderShipments(tx, c, order.id)).find((x) => x.id === due.id);
    if (s === undefined || (s.status !== 'BOOKED' && s.status !== 'IN_TRANSIT')) return false;
    const { today } = await companyDay(tx, c, 0);
    const correlationId = uuidv7();
    await changeShipmentStatus(
      tx,
      { ...c, correlationId },
      {
        shipment: s,
        to: 'DELIVERED',
        delivery: { basis: 'ASSUMED', on: today },
        actor: { type: 'SYSTEM' },
      },
    );
    for (const e of shipmentStatusEvents(s, 'DELIVERED', 'ASSUMED')) {
      await appendEvent(tx, {
        eventId: uuidv7(),
        eventName: e.eventName,
        occurredAt: new Date(),
        tenantId: c.tenantId,
        companyId: c.companyId,
        aggregateType: e.aggregateType,
        aggregateId: e.aggregateId,
        correlationId,
        actor: { type: 'SYSTEM', id: SYSTEM_ACTOR_ID },
        payload: e.payload,
      });
    }
    return true;
  });
}

/** `shipment.auto_deliver` (`11` §8.4). */
export function runShipmentAutoDeliverJob(
  pool: Pool,
  options: ShipmentJobOptions = {},
): Promise<JobReport> {
  const limit = options.batch ?? BATCH;
  const max = options.maxPerRun ?? MAX_PER_RUN;
  return runPerCompany(pool, options, async (c, attempt) => {
    let n = 0;
    let after: DueShipment | null = null;
    for (;;) {
      const page: DueShipment[] = await withTenantContext(pool, c, async (tx) => {
        const { autoDeliverDays } = await readShippingParameters(tx);
        const { before } = await companyDay(tx, c, autoDeliverDays);
        return listDueShipments(tx, c, { before, after, limit });
      });
      for (const due of page) {
        if (await attempt(due.orderId, () => deliverOne(pool, c, due))) n += 1;
        if (n >= max) return n;
      }
      if (page.length < limit) return n;
      after = page.at(-1) as DueShipment;
    }
  });
}

interface FulfilledOrder {
  readonly id: string;
  readonly flat: boolean;
}

async function listFulfilledOrders(
  tx: PoolClient,
  c: CompanyRef,
  after: string | null,
  limit: number,
): Promise<FulfilledOrder[]> {
  const flat = new Set(await listFlatRateMethodIds(tx));
  const { rows } = await tx.query<{ id: string; shipping_method_id: string }>(
    `SELECT id, shipping_method_id FROM orders
      WHERE tenant_id = $1 AND company_id = $2 AND status = 'FULFILLED'
        AND ($3::uuid IS NULL OR id > $3)
      ORDER BY id LIMIT $4`,
    [c.tenantId, c.companyId, after, limit],
  );
  return rows.map((r) => ({ id: r.id, flat: flat.has(r.shipping_method_id) }));
}

/** Order yang hari ini ≥ tanggal dasar + `completionDays` (`11` §8.6). */
async function completableOrders(
  tx: PoolClient,
  c: CompanyRef,
  orders: readonly FulfilledOrder[],
): Promise<Set<string>> {
  const { completionDays } = await readShippingParameters(tx);
  const { today } = await companyDay(tx, c, 0);
  const dates = await listFulfilledDeliveryDates(
    tx,
    c,
    orders.map((o) => o.id),
  );
  const out = new Set<string>();
  for (const o of orders) {
    const d = dates.get(o.id);
    const base = o.flat ? d?.lastDeliveredOn : d?.lastHandedOverOn;
    if (base === undefined || base === null) continue; // ada paket yang belum terkirim
    const due = new Date(Date.parse(`${base}T00:00:00Z`) + completionDays * 86_400_000);
    if (due.toISOString().slice(0, 10) <= today) out.add(o.id);
  }
  return out;
}

async function completeOne(pool: Pool, c: CompanyRef, o: FulfilledOrder): Promise<boolean> {
  return withTenantContext(pool, c, async (tx) => {
    const order = await lockOrderSkipLocked(tx, o.id);
    if (order === null || order.status !== 'FULFILLED') return false;
    // Setiap mutation shipment mengunci order lebih dulu, jadi syarat ini tetap sampai commit.
    if (!(await completableOrders(tx, c, [o])).has(o.id)) return false;
    await transitionOrder(tx, {
      orderId: o.id,
      from: 'FULFILLED',
      to: 'COMPLETED',
      reason: 'AUTO_COMPLETED',
      actor: { type: 'SYSTEM' },
    });
    await appendEvent(tx, {
      eventId: uuidv7(),
      eventName: 'order.completed',
      occurredAt: new Date(),
      tenantId: c.tenantId,
      companyId: c.companyId,
      aggregateType: 'order',
      aggregateId: o.id,
      correlationId: uuidv7(),
      actor: { type: 'SYSTEM', id: SYSTEM_ACTOR_ID },
      payload: { orderId: o.id },
    });
    return true;
  });
}

/** `order.complete` (`11` §8.6). */
export function runOrderCompletionJob(
  pool: Pool,
  options: ShipmentJobOptions = {},
): Promise<JobReport> {
  const limit = options.batch ?? BATCH;
  const max = options.maxPerRun ?? MAX_PER_RUN;
  return runPerCompany(pool, options, async (c, attempt) => {
    let n = 0;
    let after: string | null = null;
    for (;;) {
      const { page, ready }: { page: FulfilledOrder[]; ready: Set<string> } =
        await withTenantContext(pool, c, async (tx) => {
          const orders = await listFulfilledOrders(tx, c, after, limit);
          return { page: orders, ready: await completableOrders(tx, c, orders) };
        });
      for (const o of page) {
        if (ready.has(o.id) && (await attempt(o.id, () => completeOne(pool, c, o)))) n += 1;
        if (n >= max) return n;
      }
      if (page.length < limit) return n;
      after = (page.at(-1) as FulfilledOrder).id;
    }
  });
}
