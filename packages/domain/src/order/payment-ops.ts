/**
 * Operasi order untuk modul Pembayaran — kontrak R1a `10` §1 (S5a).
 *
 * `payment/` tidak mengquery `orders` (ADR-001): order dibaca dan transisinya dilakukan
 * lewat fungsi di sini, di transaksi yang sama. Urutan lock semua alur: order → payment.
 */
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import {
  clearReservationExpiry,
  listActiveReservationIdsForSource,
} from '../inventory/reservations.js';
import { effectiveQty, readOrderFulfillments } from '../fulfillment/fulfillments.js';
import {
  recordShippingCollected,
  recordShippingRefunded,
  shippingCollectedTotal,
} from '../fulfillment/pass-through.js';
import { QTY_SCALE, VALUE_SCALE, parseScaled } from '../inventory/decimal.js';
import { createOrderFulfillmentsInTx } from './fulfillment-flow.js';

export interface OrderForPayment {
  readonly id: string;
  readonly orderNumber: string;
  readonly status: string;
  readonly storefrontId: string;
  readonly totalAmount: string;
  readonly shippingAmount: string;
  readonly placedAt: Date | null;
}

interface OrderRow {
  id: string;
  order_number: string;
  status: string;
  storefront_id: string;
  total_amount: string;
  shipping_amount: string;
  placed_at: Date | null;
}

const COLUMNS = `id, order_number, status, storefront_id, total_amount, shipping_amount, placed_at`;

function toOrder(r: OrderRow): OrderForPayment {
  return {
    id: r.id,
    orderNumber: r.order_number,
    status: r.status,
    storefrontId: r.storefront_id,
    totalAmount: r.total_amount,
    shippingAmount: r.shipping_amount,
    placedAt: r.placed_at,
  };
}

/** Baca order (konteks company, RLS); tanpa lock. */
export async function getOrderForPayment(
  tx: PoolClient,
  orderId: string,
): Promise<OrderForPayment | null> {
  const { rows } = await tx.query<OrderRow>(`SELECT ${COLUMNS} FROM orders WHERE id = $1`, [
    orderId,
  ]);
  return rows[0] === undefined ? null : toOrder(rows[0]);
}

/** Kunci order (`FOR UPDATE`) — selalu sebelum payment (10 §1). */
export async function lockOrder(
  tx: PoolClient,
  orderId: string,
  correlationId: string,
): Promise<OrderForPayment> {
  const { rows } = await tx.query<OrderRow>(
    `SELECT ${COLUMNS} FROM orders WHERE id = $1 FOR UPDATE`,
    [orderId],
  );
  if (rows[0] === undefined) {
    throw new AppError('NOT_FOUND', 'Pesanan tidak ditemukan', correlationId);
  }
  return toOrder(rows[0]);
}

/** Nomor order per id (untuk detail duplikat bukti). */
export async function getOrderNumbers(
  tx: PoolClient,
  orderIds: readonly string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (orderIds.length === 0) return out;
  const { rows } = await tx.query<{ id: string; order_number: string }>(
    `SELECT id, order_number FROM orders WHERE id = ANY($1::uuid[])`,
    [orderIds],
  );
  for (const r of rows) out.set(r.id, r.order_number);
  return out;
}

export interface OrderHead {
  readonly orderNumber: string;
  readonly status: string;
  /** Pesanan lama dari saldo awal. */
  readonly opening: boolean;
}

/** Nomor, status, dan asal order untuk laporan modul lain. */
export async function getOrderHeads(
  tx: PoolClient,
  orderIds: readonly string[],
): Promise<Map<string, OrderHead>> {
  const { rows } = await tx.query<{
    id: string;
    order_number: string;
    status: string;
    is_opening: boolean;
  }>(`SELECT id, order_number, status, is_opening FROM orders WHERE id = ANY($1::uuid[])`, [
    orderIds,
  ]);
  return new Map(
    rows.map((r) => [
      r.id,
      { orderNumber: r.order_number, status: r.status, opening: r.is_opening },
    ]),
  );
}

export type OrderActor =
  { readonly type: 'STAFF'; readonly id: string } | { readonly type: 'SYSTEM' | 'CUSTOMER' };

/** Transisi status order + riwayat (penjaga DB `orders_transition`). */
export async function transitionOrder(
  tx: PoolClient,
  input: {
    readonly orderId: string;
    readonly from: string;
    readonly to: string;
    readonly reason: string;
    readonly actor: OrderActor;
  },
): Promise<void> {
  await tx.query(`UPDATE orders SET status = $2, updated_at = now() WHERE id = $1`, [
    input.orderId,
    input.to,
  ]);
  await tx.query(
    `INSERT INTO order_status_history (id, tenant_id, company_id, order_id, from_status, to_status,
        reason, actor_type, actor_id)
     VALUES ($1, nullif(current_setting('app.tenant_id', true), '')::uuid,
             nullif(current_setting('app.company_id', true), '')::uuid, $2, $3, $4, $5, $6, $7)`,
    [
      uuidv7(),
      input.orderId,
      input.from,
      input.to,
      input.reason,
      input.actor.type,
      input.actor.type === 'STAFF' ? input.actor.id : null,
    ],
  );
}

/** Titipan ongkir yang diterima satu receipt (`11` §8.7); Payment tidak memanggil Fulfillment. */
export async function recordOrderShippingCollected(
  tx: PoolClient,
  scope: { readonly tenantId: string; readonly companyId: string },
  input: { readonly orderId: string; readonly receiptId: string; readonly amount: string },
): Promise<void> {
  await recordShippingCollected(tx, scope, input);
}

/** Σ titipan ongkir `COLLECTED` order (skala 4), untuk porsi ongkir refund (`12` §2.4). */
export async function orderShippingCollected(tx: PoolClient, orderId: string): Promise<bigint> {
  return parseScaled(await shippingCollectedTotal(tx, orderId), VALUE_SCALE) ?? 0n;
}

/** Titipan ongkir yang dikembalikan bersama P-04 (`12` §4). */
export async function recordOrderShippingRefunded(
  tx: PoolClient,
  scope: { readonly tenantId: string; readonly companyId: string },
  input: { readonly orderId: string; readonly refundId: string; readonly amount: string },
): Promise<void> {
  await recordShippingRefunded(tx, scope, input);
}

export interface OrderRefundState {
  readonly status: string;
  readonly shippingAmount: string;
  /** `CANCELLED` karena semua qty dibatalkan per line (`11` §6). */
  readonly allLinesCancelled: boolean;
  /** Setiap order line sudah diserahkan atau dibatalkan seluruhnya, atau order `CANCELLED`. */
  readonly goodsClosed: boolean;
}

/** Keadaan order yang menentukan porsi ongkir dan sisa pembulatan refund (`12` §2.4, §4). */
export async function getOrderRefundState(
  tx: PoolClient,
  orderId: string,
): Promise<OrderRefundState | null> {
  const { rows } = await tx.query<{ status: string; shipping: string; all_lines: boolean }>(
    `SELECT o.status, o.shipping_amount::text AS shipping,
            (o.status = 'CANCELLED' AND EXISTS (
              SELECT 1 FROM order_status_history h
               WHERE h.order_id = o.id AND h.to_status = 'CANCELLED'
                 AND h.reason = 'ALL_LINES_CANCELLED')) AS all_lines
       FROM orders o WHERE o.id = $1`,
    [orderId],
  );
  const o = rows[0];
  if (o === undefined) return null;
  return {
    status: o.status,
    shippingAmount: o.shipping,
    allLinesCancelled: o.all_lines,
    goodsClosed: o.status === 'CANCELLED' || (await allLinesDone(tx, orderId)),
  };
}

async function allLinesDone(tx: PoolClient, orderId: string): Promise<boolean> {
  const { rows } = await tx.query<{ id: string; open: string }>(
    `SELECT id, (qty - qty_cancelled)::text AS open FROM order_lines WHERE order_id = $1`,
    [orderId],
  );
  const { fulfillments, lines } = await readOrderFulfillments(tx, orderId);
  const handedOver = new Set(
    fulfillments.filter((f) => f.status === 'HANDED_OVER').map((f) => f.id),
  );
  return rows.every(
    (r) =>
      lines
        .filter((l) => l.orderLineId === r.id && handedOver.has(l.fulfillmentId))
        .reduce((a, l) => a + effectiveQty(l), 0n) === (parseScaled(r.open, QTY_SCALE) ?? 0n),
  );
}

const MAX_ORDER_MATCHES = 500;

/** Id order dengan awalan nomor tertentu; terlalu banyak cocok → `VALIDATION_FAILED`. */
export async function findOrderIdsByNumberPrefix(
  tx: PoolClient,
  prefix: string,
  correlationId: string,
): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM orders WHERE order_number LIKE $1 || '%' ORDER BY id LIMIT $2`,
    [prefix, MAX_ORDER_MATCHES + 1],
  );
  if (rows.length > MAX_ORDER_MATCHES) {
    throw new AppError('VALIDATION_FAILED', 'Input tidak lolos validasi', correlationId, {
      fieldErrors: { orderNumber: ['Awalan terlalu umum; ketik nomor order lebih lengkap'] },
    });
  }
  return rows.map((r) => r.id);
}

async function orderLineIds(tx: PoolClient, orderId: string): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
    [orderId],
  );
  return rows.map((r) => r.id);
}

/**
 * Payment lunas → order `CONFIRMED` dan reservasi tidak lagi kedaluwarsa (3.1.8.1,
 * 3.1.12.5). Order harus sudah dikunci pemanggil.
 */
export async function confirmOrderInTx(
  tx: PoolClient,
  input: { readonly order: OrderForPayment; readonly reason: string; readonly actor: OrderActor },
): Promise<void> {
  await transitionOrder(tx, {
    orderId: input.order.id,
    from: input.order.status,
    to: 'CONFIRMED',
    reason: input.reason,
    actor: input.actor,
  });
  const lines = await orderLineIds(tx, input.order.id);
  const active = await listActiveReservationIdsForSource(tx, {
    sourceType: 'ORDER_LINE',
    sourceIds: lines,
  });
  if (active.length > 0) {
    await clearReservationExpiry(tx, { sourceType: 'ORDER_LINE', sourceIds: lines });
  }
  // Fulfillment dibuat dalam transaksi konfirmasi yang sama (`11` §4.2, DEC-R1A-42). Payment
  // sudah dikunci lebih dulu; aman terhadap urutan §1.2 karena baris fulfillment baru (insert)
  // dan diserialisasi oleh kunci order.
  await createOrderFulfillmentsInTx(tx, {
    orderId: input.order.id,
    actor: input.actor.type === 'STAFF' ? { type: 'USER', id: input.actor.id } : { type: 'SYSTEM' },
  });
}

/** Order belum lunas milik storefront (filter antrean review pembayaran). */
export async function listUnpaidOrderIdsForStorefront(
  tx: PoolClient,
  storefrontId: string,
): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM orders WHERE storefront_id = $1 AND status IN ('PLACED', 'EXPIRED')`,
    [storefrontId],
  );
  return rows.map((r) => r.id);
}

export interface OrderSummary {
  readonly id: string;
  readonly orderNumber: string;
  readonly storefrontId: string;
  readonly status: string;
  readonly totalAmount: string;
  readonly placedAt: string | null;
}

export async function getOrderSummaries(
  tx: PoolClient,
  orderIds: readonly string[],
): Promise<Map<string, OrderSummary>> {
  const out = new Map<string, OrderSummary>();
  if (orderIds.length === 0) return out;
  const { rows } = await tx.query<OrderRow>(
    `SELECT ${COLUMNS} FROM orders WHERE id = ANY($1::uuid[])`,
    [orderIds],
  );
  for (const r of rows) {
    out.set(r.id, {
      id: r.id,
      orderNumber: r.order_number,
      storefrontId: r.storefront_id,
      status: r.status,
      totalAmount: r.total_amount,
      placedAt: r.placed_at?.toISOString() ?? null,
    });
  }
  return out;
}

/** Order dari hash token akses guest milik storefront (09 §3.3); `lock` = `FOR UPDATE`. */
export async function findOrderIdByAccessToken(
  tx: PoolClient,
  tokenHash: Buffer,
  storefrontId: string,
  lock = false,
): Promise<string | null> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM orders WHERE access_token_hash = $1 AND storefront_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [tokenHash, storefrontId],
  );
  return rows[0]?.id ?? null;
}

/** Filter id order milik storefront (antrean review, 10 §4.2). */
export async function filterOrderIdsByStorefront(
  tx: PoolClient,
  orderIds: readonly string[],
  storefrontId: string,
): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set();
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM orders WHERE id = ANY($1::uuid[]) AND storefront_id = $2`,
    [orderIds, storefrontId],
  );
  return new Set(rows.map((r) => r.id));
}

/** Tanggal (zona company) order ditempatkan, YYYY-MM-DD; batas bawah tanggal transfer. */
export async function orderPlacedDateLocal(
  tx: PoolClient,
  orderId: string,
): Promise<string | null> {
  const { rows } = await tx.query<{ d: string | null }>(
    `SELECT to_char((o.placed_at AT TIME ZONE c.timezone)::date, 'YYYY-MM-DD') AS d
       FROM orders o JOIN companies c ON c.id = o.company_id WHERE o.id = $1`,
    [orderId],
  );
  return rows[0]?.d ?? null;
}

/** Data order untuk email notifikasi (kontrak R1a `10` §7.1). Konteks company (RLS). */
export interface OrderNotificationContext {
  readonly id: string;
  readonly orderNumber: string;
  readonly status: string;
  readonly storefrontId: string;
  readonly customerAccountId: string | null;
  readonly customerName: string;
  readonly totalAmount: string;
  readonly paymentDeadlineAt: Date | null;
  /** SHA-256 token akses (`null` bila dicabut atau belum dipasang); token tidak disimpan. */
  readonly accessTokenHash: Buffer | null;
  /** `STAFF` untuk order manual (`10` §7.3). */
  readonly createdActorType: string;
  /** Pengguna pembuat order manual; `null` untuk checkout customer. */
  readonly createdBy: string | null;
}

export async function getOrderNotificationContext(
  tx: PoolClient,
  orderId: string,
): Promise<OrderNotificationContext | null> {
  const { rows } = await tx.query<{
    id: string;
    order_number: string | null;
    status: string;
    storefront_id: string;
    customer_account_id: string | null;
    full_name: string | null;
    total_amount: string;
    payment_deadline_at: Date | null;
    access_token_hash: Buffer | null;
    created_actor_type: string;
    created_by: string | null;
  }>(
    `SELECT id, order_number, status, storefront_id, customer_account_id,
            snapshot #>> '{customer,fullName}' AS full_name, total_amount, payment_deadline_at,
            access_token_hash, created_actor_type, created_by
       FROM orders WHERE id = $1`,
    [orderId],
  );
  const r = rows[0];
  if (r === undefined || r.order_number === null) return null;
  return {
    id: r.id,
    orderNumber: r.order_number,
    status: r.status,
    storefrontId: r.storefront_id,
    customerAccountId: r.customer_account_id,
    customerName: r.full_name ?? '',
    totalAmount: r.total_amount,
    paymentDeadlineAt: r.payment_deadline_at,
    accessTokenHash: r.access_token_hash,
    createdActorType: r.created_actor_type,
    createdBy: r.created_by,
  };
}

/** Order storefront sebagai event pembelian (kontrak R1a `17` §5.3). Konteks company (RLS). */
export interface OrderPurchaseContext {
  readonly orderNumber: string;
  readonly storefrontId: string;
  readonly email: string | null;
  readonly phone: string | null;
  /** Nilai barang sesudah diskon termasuk PPN, tanpa ongkir dan kode unik. */
  readonly value: string;
  readonly tax: string;
  readonly shipping: string;
  /** Seluruh baris seperti saat dipesan; pembatalan per baris tidak mengurangi. */
  readonly items: readonly {
    readonly skuCode: string;
    readonly name: string;
    readonly unitPrice: string;
    readonly qty: string;
  }[];
}

export async function getOrderPurchaseContext(
  tx: PoolClient,
  orderId: string,
): Promise<OrderPurchaseContext | null> {
  const { rows } = await tx.query<{
    order_number: string;
    storefront_id: string;
    email: string | null;
    phone: string | null;
    value: string;
    tax: string;
    shipping: string;
  }>(
    `SELECT order_number, storefront_id, snapshot #>> '{customer,email}' AS email,
            snapshot #>> '{customer,phone}' AS phone,
            round(subtotal_amount - discount_amount
              + CASE WHEN prices_include_tax THEN 0 ELSE tax_amount END, 2)::text AS value,
            round(tax_amount, 2)::text AS tax, round(shipping_amount, 2)::text AS shipping
       FROM orders WHERE id = $1`,
    [orderId],
  );
  const o = rows[0];
  if (o === undefined) return null;
  // Platform hanya menerima jumlah bulat: qty pecahan menjadi satu item senilai barisnya.
  const { rows: lines } = await tx.query<{
    sku_code: string;
    name: string;
    unit_price: string;
    qty: string;
  }>(
    `SELECT l.sku_code, l.product_name || ' ' || l.sku_name AS name,
            round(a.amount / CASE WHEN l.qty = trunc(l.qty) THEN l.qty ELSE 1 END, 2)::text
              AS unit_price,
            CASE WHEN l.qty = trunc(l.qty) THEN trunc(l.qty) ELSE 1 END::text AS qty
       FROM order_lines l JOIN orders o ON o.id = l.order_id,
            LATERAL (SELECT l.line_gross_amount - l.discount_amount
              + CASE WHEN o.prices_include_tax THEN 0 ELSE l.tax_amount END AS amount) a
      WHERE l.order_id = $1 ORDER BY l.line_no`,
    [orderId],
  );
  return {
    orderNumber: o.order_number,
    storefrontId: o.storefront_id,
    email: o.email,
    phone: o.phone,
    value: o.value,
    tax: o.tax,
    shipping: o.shipping,
    items: lines.map((l) => ({
      skuCode: l.sku_code,
      name: l.name,
      unitPrice: l.unit_price,
      qty: l.qty,
    })),
  };
}
