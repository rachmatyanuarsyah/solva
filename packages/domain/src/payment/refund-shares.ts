/**
 * Porsi ongkir refund (S-03) — kontrak R1a `12` §2.4 (S9, DEF-R1A-94).
 *
 * Paling banyak satu refund per order membawa titipan ongkir: refund penutup, atau refund
 * `LINE_CANCELLED` yang membatalkan seluruh order. Refund lain porsinya 0. Porsi disimpan saat
 * refund dibuat; NULL bila titipan `COLLECTED` order belum lengkap atau refund dibuat kode lama,
 * lalu dihitung di sini dengan aturan yang sama saat disetujui.
 */
import type { PoolClient } from 'pg';
import { VALUE_SCALE, parseScaled } from '../inventory/decimal.js';
import { getOrderRefundState, orderShippingCollected } from '../order/payment-ops.js';
import { allocateReceipt } from './allocation.js';
import { CLOSING_REFUND_REASONS } from './refund-reasons.js';

const v4 = (t: string): bigint => parseScaled(t, VALUE_SCALE) ?? 0n;

const CLOSING: ReadonlySet<string> = new Set(CLOSING_REFUND_REASONS);

export interface OrderShippingBasis {
  /** Σ titipan `COLLECTED` (Fulfillment, lewat Order). */
  readonly collected: bigint;
  /** Σ porsi ongkir P-01 semua receipt. */
  readonly allocated: bigint;
  readonly received: bigint;
}

/** Penerimaan order dan porsi ongkirnya, dari dua sumber (payment sudah dikunci pemanggil). */
export async function readShippingBasis(
  tx: PoolClient,
  input: { readonly orderId: string; readonly paymentId: string; readonly shippingAmount: string },
): Promise<OrderShippingBasis> {
  const { rows } = await tx.query<{ amount: string; amount_due: string }>(
    `SELECT r.amount::text, p.amount_due::text FROM payment_receipts r
       JOIN payments p ON p.id = r.payment_id
      WHERE r.payment_id = $1 ORDER BY r.recorded_at, r.id`,
    [input.paymentId],
  );
  let allocated = 0n;
  let received = 0n;
  const previous: bigint[] = [];
  for (const r of rows) {
    const amount = v4(r.amount);
    allocated += allocateReceipt({
      amountDue: v4(r.amount_due),
      shippingAmount: v4(input.shippingAmount),
      previous,
      amount,
    }).shipping;
    received += amount;
    previous.push(amount);
  }
  return { collected: await orderShippingCollected(tx, input.orderId), allocated, received };
}

/**
 * Porsi ongkir refund yang akan dibuat dan membawa titipan order; `null` bila belum dapat
 * ditentukan. Tidak pernah melempar: pembatalan dan job kedaluwarsa tidak boleh gagal.
 */
export async function carriedShippingShare(
  tx: PoolClient,
  input: { readonly orderId: string; readonly paymentId: string; readonly amount: bigint },
): Promise<bigint | null> {
  const order = await getOrderRefundState(tx, input.orderId);
  if (order === null) return null;
  const basis = await readShippingBasis(tx, { ...input, shippingAmount: order.shippingAmount });
  if (basis.collected !== basis.allocated) return null;
  const { rows } = await tx.query<{ s: string }>(
    `SELECT coalesce(sum(shipping_amount), 0)::text AS s FROM refunds
      WHERE order_id = $1 AND status <> 'CANCELLED'`,
    [input.orderId],
  );
  const share = basis.collected - v4((rows[0] as { s: string }).s);
  return share < 0n || share > input.amount ? null : share;
}

export interface RefundShareRow {
  readonly id: string;
  readonly reason: string;
  readonly amount: bigint;
  readonly shipping: bigint | null;
}

/**
 * Porsi semua refund order (urut `created_at`, `id`) dengan NULL diisi menurut `12` §2.4.
 * `rows` memuat setiap refund aktif order.
 */
export function resolveRefundShares(
  rows: readonly RefundShareRow[],
  input: { readonly collected: bigint; readonly allLinesCancelled: boolean },
): Map<string, bigint> {
  const carrier =
    rows.find((r) => CLOSING.has(r.reason)) ??
    (input.allLinesCancelled
      ? rows.filter((r) => r.reason === 'LINE_CANCELLED').at(-1)
      : undefined);
  const others = rows
    .filter((r) => r.id !== carrier?.id)
    .reduce((a, r) => a + (r.shipping ?? 0n), 0n);
  return new Map(
    rows.map((r) => [r.id, r.shipping ?? (r.id === carrier?.id ? input.collected - others : 0n)]),
  );
}
