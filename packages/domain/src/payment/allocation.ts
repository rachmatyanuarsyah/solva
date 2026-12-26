/**
 * Alokasi penerimaan order ke barang dan ongkir — kontrak R1a `10` §5, §11 dan `11` §2.6.
 */
import type { PoolClient } from 'pg';
import { VALUE_SCALE, parseScaled } from '../inventory/decimal.js';
import type { LockedPaymentRow } from './lifecycle.js';
import { openingDeposits } from './opening.js';

const RUPIAH = 10n ** BigInt(VALUE_SCALE);

/**
 * Alokasi receipt (3.1.7.5, R1a tanpa PPN; rupiah bulat, 10 §5, §11). Porsi ongkir receipt
 * non-pelunas = floor(teralokasi × ongkir / tagihan) dalam rupiah, minimal kelebihannya atas
 * sisa barang (DEF-R1A-89: tanpa batas itu receipt pelunas yang kecil tidak cukup untuk sisa
 * ongkir); receipt pelunas mengambil sisa ongkir. Total porsi ongkir semua receipt = ongkir
 * tepat, dan total porsi barang = tagihan − ongkir.
 */
export function allocateReceipt(input: {
  amountDue: bigint;
  shippingAmount: bigint;
  previous: readonly bigint[];
  amount: bigint;
}): { goods: bigint; shipping: bigint; excess: bigint; settles: boolean } {
  let received = 0n;
  let shippingSoFar = 0n;
  let goodsSoFar = 0n;
  const portion = (allocated: bigint, settles: boolean): bigint => {
    if (settles) return input.shippingAmount - shippingSoFar;
    if (input.amountDue === 0n) return 0n;
    const raw = (allocated * input.shippingAmount) / input.amountDue;
    const floor = (raw / RUPIAH) * RUPIAH;
    const goodsLeft = input.amountDue - input.shippingAmount - goodsSoFar;
    const min = allocated - goodsLeft;
    return floor > min ? floor : min;
  };
  // Porsi ongkir tidak pernah melebihi jumlah yang dialokasikan atau negatif.
  const capped = (allocated: bigint, settles: boolean): bigint => {
    const v = portion(allocated, settles);
    return v < 0n ? 0n : v > allocated ? allocated : v;
  };
  for (const prev of input.previous) {
    const remaining = input.amountDue - received;
    const allocated = prev < remaining ? prev : remaining > 0n ? remaining : 0n;
    const settles = allocated > 0n && allocated === remaining;
    if (allocated > 0n) {
      const s = capped(allocated, settles);
      shippingSoFar += s;
      goodsSoFar += allocated - s;
    }
    received += prev;
  }
  const remaining = input.amountDue - received;
  const allocated = remaining <= 0n ? 0n : input.amount < remaining ? input.amount : remaining;
  const settles = allocated > 0n && allocated === remaining;
  const shipping = allocated > 0n ? capped(allocated, settles) : 0n;
  return {
    goods: allocated - shipping,
    shipping,
    excess: input.amount - allocated,
    settles,
  };
}

/**
 * Deposit barang order yang belum direfund (skala 4, `11` §2.6): Σ porsi barang P-01 (tanpa
 * ongkir dan tanpa kelebihan bayar) − Σ refund `LINE_CANCELLED`. Kelebihan bayar punya refund
 * `OVERPAYMENT` sendiri dan tidak ikut di kedua sisi. Payment sudah dikunci pemanggil.
 */
export async function goodsDeposit(
  tx: PoolClient,
  input: { readonly payment: LockedPaymentRow; readonly shippingAmount: string },
): Promise<bigint> {
  const v = (t: string): bigint => parseScaled(t, VALUE_SCALE) ?? 0n;
  const { rows: receipts } = await tx.query<{ amount: string }>(
    `SELECT amount::text FROM payment_receipts WHERE payment_id = $1 ORDER BY recorded_at, id`,
    [input.payment.id],
  );
  // Order saldo awal: depositnya menggantikan receipt (`14` §4.3).
  let goods = (await openingDeposits(tx, { paymentIds: [input.payment.id] })).reduce(
    (a, d) => a + d.goods,
    0n,
  );
  const previous: bigint[] = [];
  for (const r of receipts) {
    const amount = v(r.amount);
    goods += allocateReceipt({
      amountDue: v(input.payment.amountDue),
      shippingAmount: v(input.shippingAmount),
      previous,
      amount,
    }).goods;
    previous.push(amount);
  }
  const { rows } = await tx.query<{ refunded: string }>(
    `SELECT coalesce(sum(amount), 0)::text AS refunded FROM refunds
      WHERE payment_id = $1 AND reason = 'LINE_CANCELLED' AND status <> 'CANCELLED'`,
    [input.payment.id],
  );
  return goods - v((rows[0] as { refunded: string }).refunded);
}
