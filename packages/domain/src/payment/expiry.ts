/**
 * Job expiry pembayaran (setiap menit) — kontrak R1a `10` §6.1 (S5b), architecture 7.7.4.
 *
 * 1. Expiry: order `PLACED` dengan payment `PENDING` lewat `deadline_at` → payment `EXPIRED`
 *    dan order `EXPIRED` (`PAYMENT_EXPIRED`), reservasi dilepas. Satu transaksi per order,
 *    order dikunci `FOR UPDATE SKIP LOCKED` lalu payment; status diperiksa ulang di bawah lock.
 *    Tepat sekali dijamin transisi status; event memakai `event_id` UUIDv5 dari
 *    `order-expire:<order_id>`.
 * 2. Penutupan jendela late payment: payment `EXPIRED` yang jendelanya tutup dan belum
 *    tertutup → bukti `SUBMITTED` ditolak sistem (`PAYMENT_CLOSED`), refund
 *    `LATE_PAYMENT_OUT_OF_WINDOW` sebesar penerimaan yang belum direfund (bila > 0).
 *
 * Payment `UNDER_REVIEW` tidak pernah di-expire (filter status `PENDING`).
 */
import type { Pool, PoolClient } from 'pg';
import { withTenantContext } from '@solva/db';
import { uuidv7 } from '@solva/shared';
import { forEachCompany } from '../jobs/scheduled.js';
import type { CompanyRef, JobReport } from '../jobs/scheduled.js';
import { expireOrderInTx, lockOrderSkipLocked } from '../order/lifecycle.js';
import { appendEvent } from '../outbox/outbox.js';
import { uuidv5 } from '../provisioning/provision.js';
import { VALUE_SCALE, parseScaled } from '../inventory/decimal.js';
import { readPaymentParameters } from '../registry/parameters.js';
import {
  createClosingRefund,
  expirePaymentInTx,
  insertPaymentEvent,
  lateWindowOpen,
  listExpiringPayments,
  listWindowClosingPayments,
  lockPaymentForOrder,
  paymentClosed,
  rejectSubmittedProofsBySystem,
} from './lifecycle.js';

const SYSTEM_ACTOR_ID = '00000000-0000-7000-8000-000000000000';
const BATCH = 200;

async function event(
  tx: PoolClient,
  c: CompanyRef,
  input: {
    readonly eventId?: string;
    readonly eventName: string;
    readonly aggregateType: string;
    readonly aggregateId: string;
    readonly correlationId: string;
    readonly payload: Record<string, unknown>;
  },
): Promise<void> {
  await appendEvent(tx, {
    eventId: input.eventId ?? uuidv7(),
    eventName: input.eventName,
    occurredAt: new Date(),
    tenantId: c.tenantId,
    companyId: c.companyId,
    aggregateType: input.aggregateType,
    aggregateId: input.aggregateId,
    correlationId: input.correlationId,
    actor: { type: 'SYSTEM', id: SYSTEM_ACTOR_ID },
    payload: input.payload,
  });
}

/** Satu order: `true` bila di-expire oleh panggilan ini. */
async function expireOne(pool: Pool, c: CompanyRef, orderId: string): Promise<boolean> {
  return withTenantContext(pool, c, async (tx) => {
    const order = await lockOrderSkipLocked(tx, orderId);
    if (order === null || order.status !== 'PLACED') return false; // dikunci / sudah berubah
    const payment = await lockPaymentForOrder(tx, orderId);
    if (
      payment === null ||
      payment.status !== 'PENDING' ||
      payment.deadlineAt.getTime() >= payment.dbNow.getTime()
    ) {
      return false;
    }
    const cid = uuidv7();
    await expirePaymentInTx(tx, { ...c, paymentId: payment.id });
    const { releasedReservations } = await expireOrderInTx(
      tx,
      { ...c, userId: null, correlationId: cid },
      order,
    );
    await event(tx, c, {
      eventId: uuidv5(`order-expire:${orderId}`),
      eventName: 'order.expired',
      aggregateType: 'order',
      aggregateId: orderId,
      correlationId: cid,
      payload: { orderId, paymentId: payment.id, releasedReservations },
    });
    await event(tx, c, {
      eventId: uuidv5(`payment-expire:${payment.id}`),
      eventName: 'payment.expired',
      aggregateType: 'payment',
      aggregateId: payment.id,
      correlationId: cid,
      payload: {
        paymentId: payment.id,
        orderId,
        partiallyReceived: (parseScaled(payment.amountReceived, VALUE_SCALE) ?? 0n) > 0n,
      },
    });
    return true;
  });
}

/** Satu payment EXPIRED yang jendelanya tutup: `true` bila ditutup panggilan ini. */
async function closeOne(
  pool: Pool,
  c: CompanyRef,
  orderId: string,
  windowDays: number,
): Promise<boolean> {
  return withTenantContext(pool, c, async (tx) => {
    const order = await lockOrderSkipLocked(tx, orderId);
    if (order === null) return false;
    const payment = await lockPaymentForOrder(tx, orderId);
    if (
      payment === null ||
      payment.status !== 'EXPIRED' ||
      lateWindowOpen(payment.expiredAt, windowDays, payment.dbNow) ||
      (await paymentClosed(tx, payment.id))
    ) {
      return false;
    }
    const cid = uuidv7();
    const rejected = await rejectSubmittedProofsBySystem(tx, payment.id, 'PAYMENT_CLOSED');
    const refund = await createClosingRefund(tx, {
      ...c,
      orderId,
      paymentId: payment.id,
      reason: 'LATE_PAYMENT_OUT_OF_WINDOW',
      actor: { type: 'SYSTEM' },
    });
    if (refund !== null) {
      await insertPaymentEvent(tx, {
        ...c,
        paymentId: payment.id,
        type: 'LATE_PAYMENT_REFUND',
        from: null,
        to: null,
        actor: { type: 'SYSTEM' },
        data: { refundId: refund.refundId, reason: 'LATE_PAYMENT_OUT_OF_WINDOW' },
      });
      await event(tx, c, {
        eventName: 'refund.requested',
        aggregateType: 'refund',
        aggregateId: refund.refundId,
        correlationId: cid,
        payload: {
          refundId: refund.refundId,
          orderId,
          paymentId: payment.id,
          amount: refund.amount,
          reason: 'LATE_PAYMENT_OUT_OF_WINDOW',
        },
      });
    }
    return rejected > 0 || refund !== null;
  });
}

export function runPaymentExpiryJob(
  pool: Pool,
  options: {
    onError?: (company: CompanyRef, e: unknown) => void;
    onOrderError?: (company: CompanyRef, orderId: string, e: unknown) => void;
  } = {},
): Promise<JobReport> {
  return forEachCompany(
    pool,
    async (c) => {
      const { candidates, closing, windowDays } = await withTenantContext(pool, c, async (tx) => {
        const params = await readPaymentParameters(tx);
        return {
          windowDays: params.latePaymentWindowDays,
          candidates: await listExpiringPayments(tx, BATCH),
          closing: await listWindowClosingPayments(tx, params.latePaymentWindowDays, BATCH),
        };
      });
      // Satu order gagal tidak menghentikan order lain di company ini (dicatat, lalu lanjut).
      let n = 0;
      const safely = async (orderId: string, fn: () => Promise<boolean>) => {
        try {
          if (await fn()) n += 1;
        } catch (error) {
          options.onOrderError?.(c, orderId, error);
        }
      };
      for (const p of candidates) await safely(p.orderId, () => expireOne(pool, c, p.orderId));
      for (const p of closing) {
        await safely(p.orderId, () => closeOne(pool, c, p.orderId, windowDays));
      }
      return n;
    },
    options.onError,
  );
}
