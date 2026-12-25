/**
 * Siklus payment S5b — kontrak R1a `10` §2.5, §6 (expiry, late payment, pembatalan).
 *
 * Fungsi `*InTx` dipanggil dengan order SUDAH dikunci (`order/`) lalu payment dikunci di sini
 * (urutan lock 10 §1). Refund dibuat `REQUESTED`; persetujuan dan pembayaran di
 * `refunds.ts` (S9). Jumlah refund baru selalu
 * `amount_received − SUM(refund aktif)` dan dijaga trigger `refunds_within_received`.
 */
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';
import { VALUE_SCALE, formatScaled, parseScaled } from '../inventory/decimal.js';
import { CLOSING_REFUND_REASONS } from './refund-reasons.js';
import { carriedShippingShare } from './refund-shares.js';

export { CLOSING_REFUND_REASONS };
export type ClosingRefundReason = (typeof CLOSING_REFUND_REASONS)[number];

export type PaymentActor =
  { readonly type: 'USER'; readonly id: string } | { readonly type: 'SYSTEM' | 'CUSTOMER' };

export interface LockedPaymentRow {
  readonly id: string;
  readonly orderId: string;
  readonly status: string;
  readonly amountDue: string;
  readonly amountReceived: string;
  readonly deadlineAt: Date;
  readonly expiredAt: Date | null;
  /** Jam database saat payment dikunci (pembanding batas waktu/jendela, bukan jam aplikasi). */
  readonly dbNow: Date;
}

/** Kunci payment order (`FOR UPDATE`); order sudah dikunci pemanggil. */
export async function lockPaymentForOrder(
  tx: PoolClient,
  orderId: string,
): Promise<LockedPaymentRow | null> {
  const { rows } = await tx.query<{
    id: string;
    order_id: string;
    status: string;
    amount_due: string;
    amount_received: string;
    deadline_at: Date;
    expired_at: Date | null;
    db_now: Date;
  }>(
    `SELECT id, order_id, status, amount_due::text, amount_received::text, deadline_at, expired_at,
            now() AS db_now
       FROM payments WHERE order_id = $1 FOR UPDATE`,
    [orderId],
  );
  const r = rows[0];
  return r === undefined
    ? null
    : {
        id: r.id,
        orderId: r.order_id,
        status: r.status,
        amountDue: r.amount_due,
        amountReceived: r.amount_received,
        deadlineAt: r.deadline_at,
        expiredAt: r.expired_at,
        dbNow: r.db_now,
      };
}

/** Jendela late payment masih terbuka (`expired_at + N hari > now`, 3.1.8.3). */
export function lateWindowOpen(expiredAt: Date | null, windowDays: number, now: Date): boolean {
  if (expiredAt === null) return false;
  return expiredAt.getTime() + windowDays * 86_400_000 > now.getTime();
}

/** Payment tertutup = punya refund penutup (10 §2.5). */
export async function paymentClosed(tx: PoolClient, paymentId: string): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT 1 FROM refunds WHERE payment_id = $1 AND reason = ANY($2::text[]) LIMIT 1`,
    [paymentId, [...CLOSING_REFUND_REASONS]],
  );
  return rows.length > 0;
}

/** Penerimaan yang belum direfund (payment terkunci). */
export async function unrefundedAmount(tx: PoolClient, paymentId: string): Promise<bigint> {
  const { rows } = await tx.query<{ received: string; refunded: string }>(
    `SELECT p.amount_received::text AS received,
            coalesce((SELECT sum(r.amount) FROM refunds r
                       WHERE r.payment_id = p.id AND r.status <> 'CANCELLED'), 0)::text
              AS refunded
       FROM payments p WHERE p.id = $1`,
    [paymentId],
  );
  const r = rows[0];
  if (r === undefined) return 0n;
  return (
    (parseScaled(r.received, VALUE_SCALE) ?? 0n) - (parseScaled(r.refunded, VALUE_SCALE) ?? 0n)
  );
}

/**
 * Refund penutup `REQUESTED` sebesar penerimaan yang belum direfund (10 §2.5). `null` bila
 * tidak ada yang perlu direfund (payment tetap dianggap tertutup oleh pemanggil sesuai alur).
 */
export async function createClosingRefund(
  tx: PoolClient,
  input: {
    readonly tenantId: string;
    readonly companyId: string;
    readonly orderId: string;
    readonly paymentId: string;
    readonly reason: ClosingRefundReason;
    readonly actor: PaymentActor;
  },
): Promise<{ readonly refundId: string; readonly amount: string } | null> {
  const amount = await unrefundedAmount(tx, input.paymentId);
  if (amount <= 0n) return null;
  const share = await carriedShippingShare(tx, { ...input, amount });
  const refundId = uuidv7();
  await tx.query(
    `INSERT INTO refunds (id, tenant_id, company_id, order_id, payment_id, amount, reason,
        created_actor_type, created_by_user_id, shipping_amount)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      refundId,
      input.tenantId,
      input.companyId,
      input.orderId,
      input.paymentId,
      formatScaled(amount, VALUE_SCALE),
      input.reason,
      input.actor.type,
      input.actor.type === 'USER' ? input.actor.id : null,
      share === null ? null : formatScaled(share, VALUE_SCALE),
    ],
  );
  return { refundId, amount: formatScaled(amount, VALUE_SCALE) };
}

/**
 * Nilai refund `LINE_CANCELLED` (`11` §6): `ceil(target) − Σ refund LINE_CANCELLED
 * sebelumnya`, maksimal penerimaan yang belum direfund. `target` = Σ nilai batal kumulatif order
 * (skala 4), termasuk ongkir bila seluruh order batal. Tanpa kunci: dipakai juga pratinjau.
 */
export async function lineCancelRefundAmount(
  tx: PoolClient,
  input: { readonly paymentId: string; readonly target: bigint },
): Promise<bigint> {
  const { rows } = await tx.query<{ prior: string }>(
    `SELECT coalesce(sum(amount), 0)::text AS prior FROM refunds
      WHERE payment_id = $1 AND reason = 'LINE_CANCELLED' AND status <> 'CANCELLED'`,
    [input.paymentId],
  );
  const prior = parseScaled((rows[0] as { prior: string }).prior, VALUE_SCALE) ?? 0n;
  const rupiah = 10n ** BigInt(VALUE_SCALE);
  const wanted = ((input.target + rupiah - 1n) / rupiah) * rupiah - prior;
  const left = await unrefundedAmount(tx, input.paymentId);
  const amount = wanted < left ? wanted : left;
  return amount > 0n ? amount : 0n;
}

/** Tulis refund `LINE_CANCELLED` sebesar `lineCancelRefundAmount`; 0 → `null`. */
export async function createLineCancelRefund(
  tx: PoolClient,
  input: {
    readonly tenantId: string;
    readonly companyId: string;
    readonly orderId: string;
    readonly paymentId: string;
    readonly target: bigint;
    /** Seluruh order batal: refund ini membawa titipan ongkir (`12` §2.4). */
    readonly allCancelled: boolean;
    readonly userId: string;
  },
): Promise<{ readonly refundId: string; readonly amount: string } | null> {
  const amount = await lineCancelRefundAmount(tx, input);
  if (amount === 0n) return null;
  const share = input.allCancelled ? await carriedShippingShare(tx, { ...input, amount }) : 0n;
  const refundId = uuidv7();
  await tx.query(
    `INSERT INTO refunds (id, tenant_id, company_id, order_id, payment_id, amount, reason,
        created_actor_type, created_by_user_id, shipping_amount)
     VALUES ($1, $2, $3, $4, $5, $6, 'LINE_CANCELLED', 'USER', $7, $8)`,
    [
      refundId,
      input.tenantId,
      input.companyId,
      input.orderId,
      input.paymentId,
      formatScaled(amount, VALUE_SCALE),
      input.userId,
      share === null ? null : formatScaled(share, VALUE_SCALE),
    ],
  );
  return { refundId, amount: formatScaled(amount, VALUE_SCALE) };
}

/** Bukti `SUBMITTED` → `REJECTED` oleh sistem (`ORDER_CANCELLED` / `PAYMENT_CLOSED`). */
export async function rejectSubmittedProofsBySystem(
  tx: PoolClient,
  paymentId: string,
  reason: 'ORDER_CANCELLED' | 'PAYMENT_CLOSED',
): Promise<number> {
  const res = await tx.query(
    `UPDATE payment_proofs SET status = 'REJECTED', reject_reason = $2, reviewed_at = now(),
        updated_at = now()
      WHERE payment_id = $1 AND status = 'SUBMITTED'`,
    [paymentId, reason],
  );
  return res.rowCount ?? 0;
}

export async function insertPaymentEvent(
  tx: PoolClient,
  input: {
    readonly tenantId: string;
    readonly companyId: string;
    readonly paymentId: string;
    readonly type: string;
    readonly from: string | null;
    readonly to: string | null;
    readonly actor: PaymentActor;
    readonly data?: Readonly<Record<string, unknown>>;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO payment_events (id, tenant_id, company_id, payment_id, event_type,
        from_status, to_status, actor_type, actor_id, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      uuidv7(),
      input.tenantId,
      input.companyId,
      input.paymentId,
      input.type,
      input.from,
      input.to,
      input.actor.type,
      input.actor.type === 'USER' ? input.actor.id : null,
      JSON.stringify(input.data ?? {}),
    ],
  );
}

/** Payment `PENDING → EXPIRED` (`expired_at`), payment sudah dikunci dan dicek pemanggil. */
export async function expirePaymentInTx(
  tx: PoolClient,
  input: { readonly tenantId: string; readonly companyId: string; readonly paymentId: string },
): Promise<void> {
  await tx.query(
    `UPDATE payments SET status = 'EXPIRED', expired_at = now(), updated_at = now() WHERE id = $1`,
    [input.paymentId],
  );
  await insertPaymentEvent(tx, {
    ...input,
    type: 'EXPIRED',
    from: 'PENDING',
    to: 'EXPIRED',
    actor: { type: 'SYSTEM' },
  });
}

/**
 * Pembatalan order penuh, sisi payment (10 §6.3). Payment sudah dikunci.
 * - bukti `SUBMITTED` → `REJECTED` (`ORDER_CANCELLED`);
 * - `UNDER_REVIEW → PENDING → CANCELLED`; `PENDING → CANCELLED`; `PAID` tetap `PAID`;
 * - refund `ORDER_CANCELLED` sebesar penerimaan yang belum direfund (bila > 0).
 */
export async function cancelPaymentInTx(
  tx: PoolClient,
  input: {
    readonly tenantId: string;
    readonly companyId: string;
    readonly orderId: string;
    readonly payment: LockedPaymentRow;
    readonly actor: PaymentActor;
  },
): Promise<{
  readonly paymentStatus: string;
  readonly refundId: string | null;
  readonly refundAmount: string | null;
}> {
  const { payment } = input;
  const base = { tenantId: input.tenantId, companyId: input.companyId, paymentId: payment.id };
  const rejected = await rejectSubmittedProofsBySystem(tx, payment.id, 'ORDER_CANCELLED');
  let status = payment.status;
  if (status === 'UNDER_REVIEW') {
    await tx.query(
      `UPDATE payments SET status = 'PENDING', under_review_since = NULL, updated_at = now()
        WHERE id = $1`,
      [payment.id],
    );
    // Riwayat mengikuti transisi yang sah (payments_transition): bukti ditolak sistem,
    // UNDER_REVIEW → PENDING, lalu PENDING → CANCELLED.
    await insertPaymentEvent(tx, {
      ...base,
      type: 'PROOF_REJECTED',
      from: 'UNDER_REVIEW',
      to: 'PENDING',
      actor: input.actor,
      data: { reason: 'ORDER_CANCELLED', rejectedProofs: rejected },
    });
    status = 'PENDING';
  } else if (rejected > 0) {
    await insertPaymentEvent(tx, {
      ...base,
      type: 'PROOF_REJECTED',
      from: status,
      to: status,
      actor: input.actor,
      data: { reason: 'ORDER_CANCELLED', rejectedProofs: rejected },
    });
  }
  const refund = await createClosingRefund(tx, {
    tenantId: input.tenantId,
    companyId: input.companyId,
    orderId: input.orderId,
    paymentId: payment.id,
    reason: 'ORDER_CANCELLED',
    actor: input.actor,
  });
  const from = status;
  if (status === 'PENDING') {
    await tx.query(
      `UPDATE payments SET status = 'CANCELLED', cancelled_at = now(), updated_at = now()
        WHERE id = $1`,
      [payment.id],
    );
    status = 'CANCELLED';
  }
  // Event CANCELLED juga untuk payment PAID (status tetap PAID): mencatat pembatalan order
  // dan refund penutupnya di riwayat payment.
  await insertPaymentEvent(tx, {
    ...base,
    type: 'CANCELLED',
    from,
    to: status,
    actor: input.actor,
    data: {
      orderCancelled: true,
      refundId: refund?.refundId ?? null,
      refundAmount: refund?.amount ?? null,
    },
  });
  return {
    paymentStatus: status,
    refundId: refund?.refundId ?? null,
    refundAmount: refund?.amount ?? null,
  };
}

/** Hasil pembatalan yang sudah terjadi (ulang permintaan batal customer, 10 §6.3). */
export async function cancellationOutcome(
  tx: PoolClient,
  orderId: string,
): Promise<{ readonly paymentStatus: string | null; readonly refundId: string | null }> {
  const { rows } = await tx.query<{ status: string; refund_id: string | null }>(
    `SELECT p.status,
            (SELECT r.id FROM refunds r
              WHERE r.payment_id = p.id AND r.reason IN ('ORDER_CANCELLED', 'LINE_CANCELLED')
              ORDER BY r.reason = 'ORDER_CANCELLED' DESC, r.created_at DESC, r.id DESC LIMIT 1)
              AS refund_id
       FROM payments p WHERE p.order_id = $1`,
    [orderId],
  );
  return { paymentStatus: rows[0]?.status ?? null, refundId: rows[0]?.refund_id ?? null };
}

/** Jam database (pembanding batas waktu/jendela dalam transaksi). */
export async function dbNow(tx: PoolClient): Promise<Date> {
  const { rows } = await tx.query<{ now: Date }>(`SELECT now() AS now`);
  return (rows[0] as { now: Date }).now;
}

/** Klausa SQL refund penutup untuk subquery (satu sumber dengan CLOSING_REFUND_REASONS). */
export const CLOSING_REFUND_SQL = `('${CLOSING_REFUND_REASONS.join("', '")}')`;

/** Kandidat expiry: payment `PENDING` lewat batas waktu (indeks `payments_pending_deadline_idx`). */
export async function listExpiringPayments(
  tx: PoolClient,
  limit: number,
): Promise<{ readonly paymentId: string; readonly orderId: string }[]> {
  const { rows } = await tx.query<{ id: string; order_id: string }>(
    `SELECT id, order_id FROM payments
      WHERE status = 'PENDING' AND deadline_at < now()
      ORDER BY deadline_at LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({ paymentId: r.id, orderId: r.order_id }));
}

/**
 * Kandidat penutupan jendela late payment (10 §6.1): payment `EXPIRED` yang jendelanya tutup,
 * belum tertutup, dan (sudah menerima uang ATAU punya bukti `SUBMITTED`). Payment EXPIRED
 * tanpa keduanya tidak butuh tindakan (indeks 0018 menyempitkan dua himpunan ini).
 */
export async function listWindowClosingPayments(
  tx: PoolClient,
  windowDays: number,
  limit: number,
): Promise<{ readonly paymentId: string; readonly orderId: string }[]> {
  const { rows } = await tx.query<{ id: string; order_id: string }>(
    `SELECT p.id, p.order_id FROM payments p
      WHERE p.status = 'EXPIRED'
        AND p.expired_at < now() - make_interval(days => $1)
        AND (
          p.amount_received > 0
          OR EXISTS (SELECT 1 FROM payment_proofs x
                      WHERE x.payment_id = p.id AND x.status = 'SUBMITTED')
        )
        AND NOT EXISTS (SELECT 1 FROM refunds r
                         WHERE r.payment_id = p.id AND r.reason = ANY($2::text[]))
      ORDER BY p.expired_at LIMIT $3`,
    [windowDays, [...CLOSING_REFUND_REASONS], limit],
  );
  return rows.map((r) => ({ paymentId: r.id, orderId: r.order_id }));
}
