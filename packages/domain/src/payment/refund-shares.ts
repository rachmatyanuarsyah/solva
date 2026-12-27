/**
 * Porsi ongkir refund (S-03) — kontrak R1a `12` §2.4 (S9, DEF-R1A-94).
 *
 * Paling banyak satu refund per order membawa titipan ongkir: refund penutup, atau refund
 * `LINE_CANCELLED` yang membatalkan seluruh order. Refund lain porsinya 0. Porsi disimpan saat
 * refund dibuat; NULL bila titipan `COLLECTED` order belum lengkap atau refund dibuat kode lama,
 * lalu dihitung di sini dengan aturan yang sama saat disetujui.
 */
import type { PoolClient } from 'pg';
import { journalPurposeCredit, journalPurposeCredits } from '../accounting/journal.js';
import { VALUE_SCALE, parseScaled } from '../inventory/decimal.js';
import { orderShippingCollected } from '../order/payment-ops.js';
import { openingDeposits } from './opening.js';
import { CLOSING_REFUND_REASONS } from './refund-reasons.js';

const v4 = (t: string): bigint => parseScaled(t, VALUE_SCALE) ?? 0n;

const CLOSING: ReadonlySet<string> = new Set(CLOSING_REFUND_REASONS);

interface Tenancy {
  readonly tenantId: string;
  readonly companyId: string;
}

export interface OrderShippingBasis {
  /** Σ titipan `COLLECTED` (Fulfillment, lewat Order). */
  readonly collected: bigint;
  /** Σ kredit `SHIPPING_PASS_THROUGH` jurnal P-01 semua receipt, ditambah porsi saldo awal. */
  readonly allocated: bigint;
  readonly received: bigint;
}

/** Penerimaan order dan porsi ongkirnya menurut GL (payment sudah dikunci pemanggil). */
export async function readShippingBasis(
  tx: PoolClient,
  scope: Tenancy,
  input: { readonly orderId: string; readonly paymentId: string },
): Promise<OrderShippingBasis> {
  const { rows } = await tx.query<{ amount: string; journal_entry_id: string }>(
    `SELECT amount::text, journal_entry_id FROM payment_receipts WHERE payment_id = $1`,
    [input.paymentId],
  );
  // Satu jurnal P-16 memuat semua order, jadi porsinya dibaca dari depositnya (`14` §4.3).
  const opening = await openingDeposits(tx, { paymentIds: [input.paymentId] });
  const credited = await journalPurposeCredit(
    tx,
    scope,
    rows.map((r) => r.journal_entry_id),
    'SHIPPING_PASS_THROUGH',
  );
  return {
    collected: await orderShippingCollected(tx, input.orderId),
    // Dari jurnal, bukan dihitung ulang: rumus alokasi receipt pernah berubah (DEF-R1A-89).
    allocated: opening.reduce((a, d) => a + d.shipping, credited),
    received: opening.reduce(
      (a, d) => a + d.goods + d.shipping,
      rows.reduce((a, r) => a + v4(r.amount), 0n),
    ),
  };
}

/** Porsi ongkir penerimaan per order menurut GL; dipakai tagihan kurir (`13` §6.1 butir 4). */
export async function shippingAllocatedByOrder(
  tx: PoolClient,
  scope: Tenancy,
  orderIds: readonly string[],
): Promise<Map<string, bigint>> {
  const { rows } = await tx.query<{ order_id: string; journal_entry_id: string }>(
    `SELECT p.order_id, r.journal_entry_id
       FROM payment_receipts r
       JOIN payments p ON p.tenant_id = r.tenant_id AND p.company_id = r.company_id
                      AND p.id = r.payment_id
      WHERE p.tenant_id = $1 AND p.company_id = $2 AND p.order_id = ANY($3::uuid[])`,
    [scope.tenantId, scope.companyId, orderIds],
  );
  const credits = await journalPurposeCredits(
    tx,
    scope,
    rows.map((r) => r.journal_entry_id),
    'SHIPPING_PASS_THROUGH',
  );
  const out = new Map<string, bigint>();
  for (const r of rows)
    out.set(r.order_id, (out.get(r.order_id) ?? 0n) + (credits.get(r.journal_entry_id) ?? 0n));
  for (const d of await openingDeposits(tx, { orderIds }))
    out.set(d.orderId, (out.get(d.orderId) ?? 0n) + d.shipping);
  return out;
}

/**
 * Porsi ongkir refund yang akan dibuat dan membawa titipan order; `null` bila belum dapat
 * ditentukan. Tidak pernah melempar: pembatalan dan job kedaluwarsa tidak boleh gagal.
 */
export async function carriedShippingShare(
  tx: PoolClient,
  input: Tenancy & {
    readonly orderId: string;
    readonly paymentId: string;
    readonly amount: bigint;
  },
): Promise<bigint | null> {
  const basis = await readShippingBasis(tx, input, input);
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
