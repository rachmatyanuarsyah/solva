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
import { recordShippingCollected } from '../fulfillment/pass-through.js';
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
