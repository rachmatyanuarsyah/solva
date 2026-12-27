/**
 * Layanan Order untuk modul Saldo awal — kontrak R1a `14` §4, §6 (S10a, DEC-R1A-78–79).
 *
 * Pesanan lama yang sudah dibayar diketik sebagai draft `is_opening` (`manual.ts`); modul Saldo
 * awal mengunci, menempatkan, dan membatalkannya lewat fungsi di sini. Tidak ada event
 * `order.placed`, `payment.paid`, atau `order.cancelled`, sehingga tidak ada email.
 */
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import { lockSkusTrackInventoryUnchanged } from '../catalog/inventory-lock.js';
import type { CompanyScope, PendingEvent } from '../catalog/mutation.js';
import { cancelOrderFulfillments, lockOrderFulfillments } from '../fulfillment/fulfillments.js';
import { recordOpeningShipping, reverseOpeningShipping } from '../fulfillment/pass-through.js';
import { VALUE_SCALE, formatScaled, parseScaled } from '../inventory/decimal.js';
import { getEstimatedUnitCosts } from '../inventory/estimates.js';
import {
  allocateReservations,
  listActiveReservationIdsForSource,
  releaseReservations,
  resolveSellableWarehouses,
} from '../inventory/reservations.js';
import { lockPaymentForOrder } from '../payment/lifecycle.js';
import type { LockedPaymentRow } from '../payment/lifecycle.js';
import { createOpeningDeposits, hasRefund, reverseOpeningDeposit } from '../payment/opening.js';
import { ceilRupiah } from '../payment/payments.js';
import { readPaymentParameters, readWarehousePriority } from '../registry/parameters.js';
import { getManualOrderStorefront } from '../storefront/sites.js';
import { cancelOrderInTx } from './lifecycle.js';
import { allocateOrderNumber } from './numbers.js';
import { confirmOrderInTx, lockOrder } from './payment-ops.js';
import type { OrderForPayment } from './payment-ops.js';
import { jakartaDate } from './pricing-lines.js';

type Tenancy = Pick<CompanyScope, 'tenantId' | 'companyId'>;

const REASON = 'OPENING_BALANCE';
/** Isi baris order yang disalin apa adanya; harga ketikan tidak pernah dihitung ulang. */
const COPIED_LINE = `line_no, sku_id, product_id, sku_code, product_name, sku_name, track_inventory,
  qty, unit_price, price_source, line_gross_amount, discount_amount, tax_amount, line_net_amount`;
const v4 = (t: string): bigint => parseScaled(t, VALUE_SCALE) ?? 0n;

export interface OpeningOrder {
  readonly id: string;
  readonly orderNumber: string;
  /** Draft saldo awal yang masih dapat dimasukkan ke dokumen. */
  readonly draft: boolean;
  /** Tagihan: total dibulatkan ke atas ke rupiah (DEC-R1A-33). */
  readonly amount: string;
  readonly shipping: string;
  readonly editors: readonly string[];
  readonly lines: readonly {
    readonly skuId: string;
    readonly trackInventory: boolean;
    readonly qty: string;
  }[];
}

/** Order menurut id atau nomor (huruf besar); selain order saldo awal tidak dikembalikan. */
export async function openingOrders(
  tx: PoolClient,
  scope: Tenancy,
  by: { readonly ids?: readonly string[]; readonly numbers?: readonly string[] },
): Promise<OpeningOrder[]> {
  const { rows } = await tx.query<{
    id: string;
    order_number: string;
    draft: boolean;
    total: string;
    shipping: string;
    editors: string[];
    lines: { skuId: string; trackInventory: boolean; qty: string }[] | null;
  }>(
    `SELECT o.id, o.order_number, o.status = 'DRAFT' AS draft, o.total_amount::text AS total,
            o.shipping_amount::text AS shipping, o.opening_editors::text[] AS editors,
            (SELECT jsonb_agg(jsonb_build_object('skuId', l.sku_id, 'trackInventory',
                                                 l.track_inventory, 'qty', l.qty::text))
               FROM order_lines l
              WHERE l.tenant_id = o.tenant_id AND l.company_id = o.company_id
                AND l.order_id = o.id) AS lines
       FROM orders o
      WHERE o.tenant_id = $1 AND o.company_id = $2 AND o.is_opening
        AND (o.id = ANY($3::uuid[]) OR o.order_number = ANY($4::text[]))`,
    [scope.tenantId, scope.companyId, by.ids ?? [], by.numbers ?? []],
  );
  return rows.map((r) => ({
    id: r.id,
    orderNumber: r.order_number,
    draft: r.draft,
    amount: ceilRupiah(r.total),
    shipping: r.shipping,
    editors: r.editors,
    lines: r.lines ?? [],
  }));
}

/** Draft saldo awal yang tidak ada di `listed` (peringatan pratinjau). */
export async function unlistedOpeningDrafts(
  tx: PoolClient,
  scope: Tenancy,
  listed: readonly string[],
): Promise<{ readonly count: number; readonly orderNumbers: readonly string[] }> {
  const { rows } = await tx.query<{ order_number: string; n: number }>(
    `SELECT order_number, count(*) OVER ()::int AS n FROM orders
      WHERE tenant_id = $1 AND company_id = $2 AND is_opening AND status = 'DRAFT'
        AND NOT (id = ANY($3::uuid[]))
      ORDER BY order_number LIMIT 200`,
    [scope.tenantId, scope.companyId, listed],
  );
  return { count: rows[0]?.n ?? 0, orderNumbers: rows.map((r) => r.order_number) };
}

/** Gudang yang melayani order manual, urut prioritas (`11` §3); kosong bila belum diatur. */
export async function openingSellableWarehouses(tx: PoolClient): Promise<string[]> {
  const sf = await getManualOrderStorefront(tx);
  if (sf === null) return [];
  const priority = await readWarehousePriority(tx, sf.storefrontId);
  return resolveSellableWarehouses(tx, priority.warehouseIds);
}

export async function lockOpeningOrders(
  tx: PoolClient,
  scope: Tenancy,
  orderIds: readonly string[],
): Promise<void> {
  if (orderIds.length === 0) return;
  await tx.query(
    `SELECT id FROM orders WHERE tenant_id = $1 AND company_id = $2 AND id = ANY($3::uuid[])
      ORDER BY id FOR UPDATE`,
    [scope.tenantId, scope.companyId, orderIds],
  );
}

/** Pasang atau lepas kunci draft (`14` §4.1); order sudah dikunci atau dikunci di sini. */
export async function setOpeningLocked(
  tx: PoolClient,
  scope: Tenancy,
  orderIds: readonly string[],
  locked: boolean,
): Promise<void> {
  await lockOpeningOrders(tx, scope, orderIds);
  await tx.query(
    `UPDATE orders SET opening_locked = $4, updated_at = clock_timestamp()
      WHERE tenant_id = $1 AND company_id = $2 AND id = ANY($3::uuid[]) AND status = 'DRAFT'`,
    [scope.tenantId, scope.companyId, orderIds, locked],
  );
}

export interface OpeningOrderPosting {
  readonly openingBalanceId: string;
  readonly journalEntryId: string;
  readonly policyVersionId: string;
  readonly orderIds: readonly string[];
}

/**
 * Tempatkan dan konfirmasi draft saldo awal setelah stoknya masuk (`14` §4.3): reservasi, riwayat,
 * payment `PAID`, deposit, titipan, dan fulfillment. Order sudah dikunci pemanggil.
 */
export async function placeOpeningOrders(
  tx: PoolClient,
  scope: CompanyScope,
  input: OpeningOrderPosting,
): Promise<PendingEvent[]> {
  if (input.orderIds.length === 0) return [];
  const own = [scope.tenantId, scope.companyId, input.orderIds];
  const { rows: lines } = await tx.query<{
    id: string;
    sku_id: string;
    track_inventory: boolean;
    qty: string;
  }>(
    `SELECT id, sku_id, track_inventory, qty::text FROM order_lines
      WHERE tenant_id = $1 AND company_id = $2 AND order_id = ANY($3::uuid[])
      ORDER BY order_id, line_no`,
    own,
  );
  const flags = lines.map((l) => ({ skuId: l.sku_id, trackInventory: l.track_inventory }));
  if (!(await lockSkusTrackInventoryUnchanged(tx, flags)))
    throw new AppError('CONFLICT', 'Produk berubah; perbarui draft pesanan', scope.correlationId, {
      reason: 'SKU_CHANGED',
    });
  // Baris draft yang sudah direservasi tidak dapat diubah (0018), jadi reservasi memakai id baru dan
  // baris lama diganti salinannya, seperti `order.place`.
  const next = lines.map((l) => ({ ...l, from: l.id, id: uuidv7() }));
  const tracked = next.filter((l) => l.track_inventory);
  const { firstWarehouse } = await allocateReservations(tx, scope, {
    sourceType: 'ORDER_LINE',
    warehouseIds: await openingSellableWarehouses(tx),
    expiresAt: null,
    lines: tracked.map((l) => ({ sourceId: l.id, skuId: l.sku_id, qty: l.qty })),
  });
  // Baris draft terkunci tidak dapat diganti (0028); order tetap dikunci transaksi ini.
  await setOpeningLocked(tx, scope, input.orderIds, false);
  const costs = await getEstimatedUnitCosts(
    tx,
    tracked.map((l) => ({ warehouseId: firstWarehouse.get(l.id) as string, skuId: l.sku_id })),
  );
  await tx.query(
    `WITH old AS (
       DELETE FROM order_lines
        WHERE tenant_id = $1 AND company_id = $2 AND order_id = ANY($3::uuid[]) RETURNING *
     )
     INSERT INTO order_lines (id, tenant_id, company_id, order_id, ${COPIED_LINE},
         estimated_unit_cost, warehouse_id)
     SELECT r.id, l.tenant_id, l.company_id, l.order_id, ${COPIED_LINE}, r.cost, r."warehouseId"
       FROM jsonb_to_recordset($4::jsonb)
              AS r (id uuid, "from" uuid, "warehouseId" uuid, cost numeric)
       JOIN old l ON l.id = r."from"`,
    [
      ...own,
      JSON.stringify(
        next.map((l) => {
          const warehouseId = firstWarehouse.get(l.id) ?? null;
          return {
            id: l.id,
            from: l.from,
            warehouseId,
            cost: warehouseId === null ? null : (costs.get(`${warehouseId}|${l.sku_id}`) ?? null),
          };
        }),
      ),
    ],
  );

  await setOpeningLocked(tx, scope, input.orderIds, true);

  // Batas waktu wajib terisi; payment sudah `PAID`, jadi tidak ada job yang membacanya (`14` §2).
  const hours = (await readPaymentParameters(tx)).manualTransferDeadlineHours;
  const { rows: orders } = await tx.query<{
    id: string;
    order_number: string;
    storefront_id: string;
    total_amount: string;
    shipping_amount: string;
    placed_at: Date;
    deadline: Date;
  }>(
    `UPDATE orders SET status = 'PLACED', placed_at = now(),
        payment_deadline_at = now() + make_interval(hours => $4),
        snapshot = (snapshot - 'draft') || jsonb_build_object(
          'paymentMethod', 'OPENING_DEPOSIT', 'uniqueCodeMode', 'NONE',
          'paymentDeadlineAt', to_char((now() + make_interval(hours => $4)) AT TIME ZONE 'UTC',
                                       'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'policy', jsonb_build_object('postingPolicyVersionId', $5::uuid)),
        updated_at = now()
      WHERE tenant_id = $1 AND company_id = $2 AND id = ANY($3::uuid[]) AND status = 'DRAFT'
      RETURNING id, order_number, storefront_id, total_amount::text, shipping_amount::text,
                placed_at, payment_deadline_at AS deadline`,
    [...own, hours, input.policyVersionId],
  );
  if (orders.length !== input.orderIds.length)
    throw new AppError('INTERNAL_ERROR', 'Draft saldo awal tidak lengkap', scope.correlationId);
  orders.sort((a, b) => (a.id < b.id ? -1 : 1));
  await tx.query(
    `INSERT INTO order_status_history (id, tenant_id, company_id, order_id, from_status, to_status,
        actor_type, actor_id, reason, occurred_at)
     SELECT x.id, $1, $2, x.order_id, 'DRAFT', 'PLACED', 'STAFF', $3, $4, now()
       FROM unnest($5::uuid[], $6::uuid[]) AS x(id, order_id)`,
    [
      scope.tenantId,
      scope.companyId,
      scope.userId,
      REASON,
      orders.map(() => uuidv7()),
      orders.map((o) => o.id),
    ],
  );
  const deposits = await createOpeningDeposits(tx, scope, {
    openingBalanceId: input.openingBalanceId,
    journalEntryId: input.journalEntryId,
    deadlineAt: (orders[0] as { deadline: Date }).deadline,
    items: orders.map((o) => ({
      orderId: o.id,
      goods: formatScaled(v4(ceilRupiah(o.total_amount)) - v4(o.shipping_amount), VALUE_SCALE),
      shipping: o.shipping_amount,
    })),
  });
  await recordOpeningShipping(
    tx,
    scope,
    orders
      .filter((o) => v4(o.shipping_amount) > 0n)
      .map((o) => ({
        orderId: o.id,
        depositId: deposits.get(o.id) as string,
        amount: o.shipping_amount,
      })),
  );
  for (const o of orders)
    await confirmOrderInTx(tx, {
      order: {
        id: o.id,
        orderNumber: o.order_number,
        status: 'PLACED',
        storefrontId: o.storefront_id,
        totalAmount: o.total_amount,
        shippingAmount: o.shipping_amount,
        placedAt: o.placed_at,
      },
      reason: REASON,
      actor: { type: 'STAFF', id: scope.userId },
    });
  return orders.map((o) => ({
    eventName: 'order.confirmed',
    aggregateType: 'order',
    aggregateId: o.id,
    payload: { orderId: o.id, reason: REASON },
  }));
}

export interface LockedOpeningOrder {
  readonly order: OrderForPayment;
  readonly payment: LockedPaymentRow;
}

const NOT_CANCELLABLE = {
  ORDER_STATUS: 'sudah diproses atau dibatalkan',
  FULFILLMENT_STARTED: 'pengirimannya sudah dikerjakan',
  HAS_REFUND: 'sudah punya refund',
} as const;

/**
 * Kunci order, fulfillment, lalu payment (masing-masing urut id) dan pastikan semuanya masih dapat
 * dibatalkan tanpa refund: `CONFIRMED`, fulfillment belum dikerjakan, tanpa refund (`14` §6).
 */
export async function lockUnworkedOpeningOrders(
  tx: PoolClient,
  scope: CompanyScope,
  orderIds: readonly string[],
): Promise<LockedOpeningOrder[]> {
  const cid = scope.correlationId;
  const ids = [...orderIds].sort();
  const orders: OrderForPayment[] = [];
  for (const id of ids) orders.push(await lockOrder(tx, id, cid));
  const reject = (o: OrderForPayment, reason: keyof typeof NOT_CANCELLABLE): AppError =>
    new AppError(
      'REVERSAL_NOT_ALLOWED',
      `Pesanan ${o.orderNumber} ${NOT_CANCELLABLE[reason]}`,
      cid,
      { reason, orderNumber: o.orderNumber },
    );
  for (const o of orders) {
    const { fulfillments } = await lockOrderFulfillments(tx, o.id);
    if (o.status !== 'CONFIRMED') throw reject(o, 'ORDER_STATUS');
    if (fulfillments.some((f) => f.status !== 'PENDING' && f.status !== 'CANCELLED'))
      throw reject(o, 'FULFILLMENT_STARTED');
  }
  const out: LockedOpeningOrder[] = [];
  for (const order of orders) {
    const payment = await lockPaymentForOrder(tx, order.id);
    if (payment === null || (await hasRefund(tx, payment.id))) throw reject(order, 'HAS_REFUND');
    out.push({ order, payment });
  }
  return out;
}

/** Lepas fulfillment dan reservasi, lalu order → `CANCELLED`; tanpa refund dan event. */
export async function cancelOpeningOrders(
  tx: PoolClient,
  scope: CompanyScope,
  locked: readonly LockedOpeningOrder[],
  reason: 'OPENING_BALANCE_REVERSED' | 'OPENING_DEPOSIT_VOIDED',
): Promise<void> {
  for (const { order } of locked)
    await cancelOrderFulfillments(tx, scope, {
      orderId: order.id,
      actor: { type: 'USER', id: scope.userId },
    });
  // Semua reservasi sekali jalan; `cancelOrderInTx` lalu tidak menemukan yang tersisa.
  const { rows: lines } = await tx.query<{ id: string }>(
    `SELECT id FROM order_lines WHERE tenant_id = $1 AND company_id = $2 AND order_id = ANY($3::uuid[])`,
    [scope.tenantId, scope.companyId, locked.map((l) => l.order.id)],
  );
  const reservationIds = await listActiveReservationIdsForSource(tx, {
    sourceType: 'ORDER_LINE',
    sourceIds: lines.map((l) => l.id),
  });
  if (reservationIds.length > 0)
    await releaseReservations(tx, scope, { reservationIds, reason: 'ORDER_CANCELLED' });
  for (const { order } of locked) {
    await cancelOrderInTx(tx, scope, {
      order,
      actor: { type: 'STAFF', id: scope.userId },
      reason,
    });
  }
}

/** Sisi uangnya, setelah jurnal pembaliknya ada: deposit, payment, dan titipan ongkir. */
export async function reverseOpeningPayments(
  tx: PoolClient,
  scope: CompanyScope,
  locked: readonly LockedOpeningOrder[],
  journalEntryId: string,
): Promise<void> {
  for (const { payment } of locked)
    await reverseOpeningDeposit(tx, scope, { payment, journalEntryId });
  await reverseOpeningShipping(
    tx,
    scope,
    locked.map((l) => l.order.id),
  );
}

/**
 * Salin order menjadi draft saldo awal baru (`14` §6); `Map` order lama → baru. Pengetik harga asal
 * tetap dihitung sebagai pembuat (DEC-R1A-94), ditambah penyalinnya.
 */
export async function copyOpeningOrders(
  tx: PoolClient,
  scope: CompanyScope,
  orderIds: readonly string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const year = jakartaDate(new Date()).slice(0, 4);
  for (const from of orderIds) {
    const id = uuidv7();
    const orderNumber = await allocateOrderNumber(tx, {
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      year,
    });
    await tx.query(
      `INSERT INTO orders (id, tenant_id, company_id, storefront_id, channel_id, order_number,
          customer_account_id, shipping_method_id, status, currency, subtotal_amount,
          discount_amount, tax_amount, prices_include_tax, shipping_amount, unique_code_amount,
          total_amount, snapshot, created_actor_type, created_by, is_opening, opening_editors)
       SELECT $4, tenant_id, company_id, storefront_id, channel_id, $5, customer_account_id,
              shipping_method_id, 'DRAFT', currency, subtotal_amount, discount_amount, tax_amount,
              prices_include_tax, shipping_amount, unique_code_amount, total_amount,
              (snapshot - ARRAY['paymentMethod', 'uniqueCodeMode', 'paymentDeadlineAt', 'policy'])
                || '{"draft": true}', 'STAFF', $6, true,
              array_append(array_remove(opening_editors, $6::uuid), $6::uuid)
         FROM orders WHERE tenant_id = $1 AND company_id = $2 AND id = $3 AND is_opening`,
      [scope.tenantId, scope.companyId, from, id, orderNumber, scope.userId],
    );
    const { rows } = await tx.query<{ id: string }>(
      `SELECT id FROM order_lines WHERE tenant_id = $1 AND company_id = $2 AND order_id = $3
        ORDER BY line_no`,
      [scope.tenantId, scope.companyId, from],
    );
    await tx.query(
      `INSERT INTO order_lines (id, tenant_id, company_id, order_id, ${COPIED_LINE}, warehouse_id)
       SELECT x.id, l.tenant_id, l.company_id, $3, ${COPIED_LINE}, l.warehouse_id
         FROM unnest($4::uuid[], $5::uuid[]) AS x(id, from_id)
         JOIN order_lines l ON l.tenant_id = $1 AND l.company_id = $2 AND l.id = x.from_id`,
      [scope.tenantId, scope.companyId, id, rows.map(() => uuidv7()), rows.map((r) => r.id)],
    );
    out.set(from, id);
  }
  return out;
}

/** Versi order (`updated_at`), untuk membandingkan `expectedUpdatedAt`. */
export async function orderVersion(
  tx: PoolClient,
  scope: Tenancy,
  orderId: string,
): Promise<number> {
  const { rows } = await tx.query<{ updated_at: Date }>(
    `SELECT updated_at FROM orders WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
    [scope.tenantId, scope.companyId, orderId],
  );
  return rows[0]?.updated_at.getTime() ?? 0;
}

/** Order pemilik baris-baris ini. */
export async function ordersOfLines(
  tx: PoolClient,
  scope: Tenancy,
  orderLineIds: readonly string[],
): Promise<Map<string, { readonly orderId: string; readonly orderNumber: string }>> {
  const { rows } = await tx.query<{ line_id: string; order_id: string; n: string }>(
    `SELECT l.id AS line_id, o.id AS order_id, o.order_number AS n FROM order_lines l
       JOIN orders o ON o.tenant_id = l.tenant_id AND o.company_id = l.company_id
                    AND o.id = l.order_id
      WHERE l.tenant_id = $1 AND l.company_id = $2 AND l.id = ANY($3::uuid[])`,
    [scope.tenantId, scope.companyId, orderLineIds],
  );
  return new Map(rows.map((r) => [r.line_id, { orderId: r.order_id, orderNumber: r.n }]));
}
