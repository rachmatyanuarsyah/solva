/**
 * Siklus order untuk S5b — kontrak R1a `10` §1, §6 (expiry, late payment, pembatalan).
 *
 * Dipakai modul Pembayaran di transaksi yang sama (ADR-001): `payment/` tidak menyentuh
 * `orders`, `order_lines`, maupun reservasi secara langsung. Urutan lock: order → payment →
 * reservasi/stok (10 §1).
 */
import type { PoolClient } from 'pg';
import { AppError } from '@solva/shared';
import { lockSkusTrackInventoryUnchanged } from '../catalog/inventory-lock.js';
import {
  allocateReservations,
  listActiveReservationIdsForSource,
  releaseReservations,
  resolveSellableWarehouses,
} from '../inventory/reservations.js';
import { readWarehousePriority } from '../registry/parameters.js';
import type { ReservationScope } from '../inventory/reservations.js';
import type { OrderActor, OrderForPayment } from './payment-ops.js';
import { transitionOrder } from './payment-ops.js';
import { createOrderFulfillmentsInTx } from './fulfillment-flow.js';

const ORDER_COLUMNS = `id, order_number, status, storefront_id, total_amount, shipping_amount, placed_at`;

interface OrderRow {
  id: string;
  order_number: string;
  status: string;
  storefront_id: string;
  total_amount: string;
  shipping_amount: string;
  placed_at: Date | null;
}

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

/** Kunci order tanpa menunggu (`SKIP LOCKED`, job expiry 10 §6.1); `null` bila sedang dikunci. */
export async function lockOrderSkipLocked(
  tx: PoolClient,
  orderId: string,
): Promise<OrderForPayment | null> {
  const { rows } = await tx.query<OrderRow>(
    `SELECT ${ORDER_COLUMNS} FROM orders WHERE id = $1 FOR UPDATE SKIP LOCKED`,
    [orderId],
  );
  return rows[0] === undefined ? null : toOrder(rows[0]);
}

async function orderLineIds(tx: PoolClient, orderId: string): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
    [orderId],
  );
  return rows.map((r) => r.id);
}

/** Lepas reservasi aktif semua line order (dilewati bila kosong, 10 §6.1/§6.3). */
async function releaseOrderReservations(
  tx: PoolClient,
  scope: ReservationScope,
  orderId: string,
  reason: string,
): Promise<number> {
  const lines = await orderLineIds(tx, orderId);
  const ids = await listActiveReservationIdsForSource(tx, {
    sourceType: 'ORDER_LINE',
    sourceIds: lines,
  });
  if (ids.length > 0) await releaseReservations(tx, scope, { reservationIds: ids, reason });
  return ids.length;
}

/** Order `PLACED → EXPIRED` (`PAYMENT_EXPIRED`) + lepas reservasi. Order sudah dikunci. */
export async function expireOrderInTx(
  tx: PoolClient,
  scope: ReservationScope,
  order: OrderForPayment,
): Promise<{ readonly releasedReservations: number }> {
  await transitionOrder(tx, {
    orderId: order.id,
    from: order.status,
    to: 'EXPIRED',
    reason: 'PAYMENT_EXPIRED',
    actor: { type: 'SYSTEM' },
  });
  return {
    releasedReservations: await releaseOrderReservations(tx, scope, order.id, 'ORDER_EXPIRED'),
  };
}

/** Order → `CANCELLED` + lepas reservasi (10 §6.3). Order sudah dikunci; status dicek pemanggil. */
export async function cancelOrderInTx(
  tx: PoolClient,
  scope: ReservationScope,
  input: { readonly order: OrderForPayment; readonly actor: OrderActor; readonly reason: string },
): Promise<void> {
  await releaseOrderReservations(tx, scope, input.order.id, 'ORDER_CANCELLED');
  await transitionOrder(tx, {
    orderId: input.order.id,
    from: input.order.status,
    to: 'CANCELLED',
    reason: input.reason,
    actor: input.actor,
  });
}

/**
 * Late payment lunas dalam jendela (10 §6.2): reservasi ulang semua line tracked dengan aturan
 * alokasi berprioritas storefront order (3.1.8.3 butir 1, `11` §3), tanpa kedaluwarsa;
 * `order_lines` tidak diubah (reservasi menjadi sumber kebenaran gudang). Atomik: satu line gagal →
 * `false` dan TIDAK ada reservasi yang tersimpan (savepoint di dalam fungsi ini). "Gagal"
 * = stok kurang atau line tidak lagi dapat direservasi (SKU/gudang berubah).
 * Flag `track_inventory` SKU berubah → `false`.
 * Tanpa gudang sellable → `false` (juga order tanpa line tracked); selain itu order tanpa line
 * tracked → `true` tanpa reservasi.
 */
export async function reReserveOrderInTx(
  tx: PoolClient,
  scope: ReservationScope,
  orderId: string,
): Promise<boolean> {
  const { rows: lines } = await tx.query<{
    id: string;
    sku_id: string;
    qty: string;
    track_inventory: boolean;
  }>(
    `SELECT id, sku_id, qty::text, track_inventory FROM order_lines
      WHERE order_id = $1 ORDER BY line_no`,
    [orderId],
  );
  // Flag stok SKU berubah sejak order ditempatkan (order EXPIRED tidak menahannya): tidak
  // dipulihkan → refund (DEC-R1A-45, `10` §6.2). Berlaku juga untuk order tanpa line tracked.
  const flags = lines.map((l) => ({ skuId: l.sku_id, trackInventory: l.track_inventory }));
  if (!(await lockSkusTrackInventoryUnchanged(tx, flags))) return false;
  const rows = lines.filter((l) => l.track_inventory);
  const { rows: o } = await tx.query<{ storefront_id: string }>(
    `SELECT storefront_id FROM orders WHERE id = $1`,
    [orderId],
  );
  const storefrontId = (o[0] as { storefront_id: string }).storefront_id;
  const priority = await readWarehousePriority(tx, storefrontId);
  const warehouses = await resolveSellableWarehouses(tx, priority.warehouseIds);
  // Tanpa gudang sellable, termasuk order tanpa line tracked: tidak dapat dipulihkan (fulfillment
  // tidak dapat dibuat) → refund (`11` §2.7, `10` §6.2).
  if (warehouses.length === 0) return false;
  if (rows.length === 0) return true;
  await tx.query('SAVEPOINT late_payment_reserve');
  try {
    await allocateReservations(tx, scope, {
      sourceType: 'ORDER_LINE',
      warehouseIds: warehouses,
      expiresAt: null,
      lines: rows.map((r) => ({ sourceId: r.id, skuId: r.sku_id, qty: r.qty })),
    });
    await tx.query('RELEASE SAVEPOINT late_payment_reserve');
    return true;
  } catch (error) {
    await tx.query('ROLLBACK TO SAVEPOINT late_payment_reserve');
    // Stok kurang ATAU line tidak lagi dapat direservasi (SKU diarsipkan/tidak tracked,
    // gudang nonaktif: VALIDATION_FAILED) → tidak dapat dipulihkan, refund (10 §6.2).
    // Galat database (deadlock/lock timeout) diteruskan agar runMutation mengulang.
    if (error instanceof AppError && error.code !== 'CONFLICT') return false;
    throw error;
  }
}

/** Order `EXPIRED → CONFIRMED` (`LATE_PAYMENT`). Order sudah dikunci; reservasi sudah dibuat. */
export async function restoreLateOrderInTx(
  tx: PoolClient,
  input: { readonly order: OrderForPayment; readonly actor: OrderActor },
): Promise<void> {
  await transitionOrder(tx, {
    orderId: input.order.id,
    from: input.order.status,
    to: 'CONFIRMED',
    reason: 'LATE_PAYMENT',
    actor: input.actor,
  });
  await createOrderFulfillmentsInTx(tx, {
    orderId: input.order.id,
    actor: input.actor.type === 'STAFF' ? { type: 'USER', id: input.actor.id } : { type: 'SYSTEM' },
  });
}
