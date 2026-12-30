/**
 * Pembatalan order penuh — kontrak R1a `10` §6.3 (S5b, FR-059 sebagian).
 *
 * - `storefront.order.cancel` (customer, token order): order `PLACED` (payment `PENDING` /
 *   `UNDER_REVIEW`, termasuk yang sudah menerima sebagian).
 * - `order.cancel` (admin, permission `order.cancel`): order `PLACED` atau `CONFIRMED` (belum
 *   ada fulfillment sampai S7), alasan 3–500 karakter, audit.
 * Status lain → `INVALID_STATE_TRANSITION` / `ORDER_NOT_CANCELLABLE` (order `EXPIRED` tidak
 * dapat dibatalkan, DEC-R1A-32).
 *
 * Satu transaksi, urutan lock order → payment → reservasi: reservasi dilepas, bukti
 * `SUBMITTED` ditolak (`ORDER_CANCELLED`), payment dibatalkan (`PAID` tetap `PAID`), refund
 * `ORDER_CANCELLED` sebesar penerimaan yang belum direfund, order `CANCELLED`.
 */
import { findAccountOrderId } from './account-orders.js';
import type { CustomerSession } from '../auth/customer-session.js';
import { cancelOrderFulfillments } from '../fulfillment/fulfillments.js';
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import { writeAudit } from '../audit/audit.js';
import { checkUuid, runMutation } from '../catalog/mutation.js';
import type { DomainCall, PendingEvent } from '../catalog/mutation.js';
import { appendEvent } from '../outbox/outbox.js';
import {
  cancelPaymentInTx,
  cancellationOutcome,
  lockPaymentForOrder,
} from '../payment/lifecycle.js';
import type { PaymentActor } from '../payment/lifecycle.js';
import { withStorefrontWriteContext } from '../storefront/sites.js';
import type { StorefrontCall } from '../storefront/storefront.js';
import { cancelOrderInTx } from './lifecycle.js';
import { findOrderIdByAccessToken, lockOrder } from './payment-ops.js';
import type { OrderActor, OrderForPayment } from './payment-ops.js';
import { ORDER_TOKEN_RE, hashOrderToken } from './secrets.js';

const SYSTEM_ACTOR_ID = '00000000-0000-7000-8000-000000000000';

export interface CancelOrderResult {
  readonly orderId: string;
  readonly orderStatus: 'CANCELLED';
  readonly paymentStatus: string | null;
  readonly refundId: string | null;
}

function notCancellable(cid: string): AppError {
  return new AppError('INVALID_STATE_TRANSITION', 'Pesanan tidak dapat dibatalkan', cid, {
    reason: 'ORDER_NOT_CANCELLABLE',
  });
}

/** Efek pembatalan; order sudah dikunci dan statusnya sudah diperiksa. */
async function cancelLocked(
  tx: PoolClient,
  ctx: {
    readonly tenantId: string;
    readonly companyId: string;
    readonly userId: string | null;
    readonly correlationId: string;
  },
  input: {
    readonly order: OrderForPayment;
    readonly orderActor: OrderActor;
    readonly paymentActor: PaymentActor;
    readonly reason: string;
  },
): Promise<{ result: CancelOrderResult; events: PendingEvent[] }> {
  const { order } = input;
  // Urutan lock 11 §1.2: order → fulfillment → payment. Ada handover → tidak dapat dibatalkan
  // penuh (11 §6; gunakan order.cancelLines).
  const fulfilled = await cancelOrderFulfillments(
    tx,
    { tenantId: ctx.tenantId, companyId: ctx.companyId, correlationId: ctx.correlationId },
    {
      orderId: order.id,
      actor: ctx.userId === null ? { type: 'SYSTEM' } : { type: 'USER', id: ctx.userId },
    },
  );
  if (fulfilled === 'HANDED_OVER') throw notCancellable(ctx.correlationId);
  const payment = await lockPaymentForOrder(tx, order.id);
  const pay =
    payment === null
      ? { paymentStatus: null, refundId: null, refundAmount: null }
      : await cancelPaymentInTx(tx, {
          tenantId: ctx.tenantId,
          companyId: ctx.companyId,
          orderId: order.id,
          payment,
          actor: input.paymentActor,
        });
  await cancelOrderInTx(
    tx,
    {
      tenantId: ctx.tenantId,
      companyId: ctx.companyId,
      userId: ctx.userId,
      correlationId: ctx.correlationId,
    },
    { order, actor: input.orderActor, reason: input.reason },
  );
  const events: PendingEvent[] = [
    {
      eventName: 'order.cancelled',
      aggregateType: 'order',
      aggregateId: order.id,
      payload: {
        orderId: order.id,
        fromStatus: order.status,
        reason: input.reason,
        paymentId: payment?.id ?? null,
        refundId: pay.refundId,
      },
    },
  ];
  if (pay.refundId !== null && payment !== null) {
    events.push({
      eventName: 'refund.requested',
      aggregateType: 'refund',
      aggregateId: pay.refundId,
      payload: {
        refundId: pay.refundId,
        orderId: order.id,
        paymentId: payment.id,
        amount: pay.refundAmount,
        reason: 'ORDER_CANCELLED',
      },
    });
  }
  return {
    result: {
      orderId: order.id,
      orderStatus: 'CANCELLED',
      paymentStatus: pay.paymentStatus,
      refundId: pay.refundId,
    },
    events,
  };
}

/** `storefront.order.cancel` — customer dengan token order (batas laju ADR-0047 di router). */
export async function cancelGuestOrder(
  call: StorefrontCall,
  input: { orderToken?: unknown },
): Promise<CancelOrderResult> {
  const cid = call.correlationId;
  const notFound = () => new AppError('NOT_FOUND', 'Pesanan tidak ditemukan', cid);
  const token = input.orderToken;
  if (typeof token !== 'string' || !ORDER_TOKEN_RE.test(token)) throw notFound();
  const tokenHash = hashOrderToken(token);
  return cancelByCustomer(call, async (tx) => {
    const orderId = await findOrderIdByAccessToken(tx, tokenHash, call.site.storefrontId, true);
    if (orderId === null) throw notFound();
    return orderId;
  });
}

/** `storefront.account.order.cancel` (`18` §6.2): sama, dibuktikan sesi dan nomor order. */
export function cancelAccountOrder(
  call: StorefrontCall,
  session: CustomerSession,
  input: { orderNumber?: unknown },
): Promise<CancelOrderResult> {
  return cancelByCustomer(call, (tx) =>
    findAccountOrderId(tx, call, session, input.orderNumber, true),
  );
}

function cancelByCustomer(
  call: StorefrontCall,
  findAndLock: (tx: PoolClient) => Promise<string>,
): Promise<CancelOrderResult> {
  const cid = call.correlationId;
  return withStorefrontWriteContext(call.pool, call.site, cid, async (tx) => {
    // Batas tunggu lock seperti runMutation (04 §5.5): permintaan publik tidak menggantung
    // di belakang posting inventory yang lama.
    await tx.query(`SET LOCAL lock_timeout = '5s'`);
    await tx.query(`SET LOCAL statement_timeout = '30s'`);
    const orderId = await findAndLock(tx);
    const order = await lockOrder(tx, orderId, cid);
    // Ulang setelah respons hilang (api.md 10.4): order yang sudah dibatalkan mengembalikan
    // hasil yang sama, bukan galat. Idempotensi alami lewat status di bawah lock.
    if (order.status === 'CANCELLED') {
      const done = await cancellationOutcome(tx, orderId);
      return { orderId, orderStatus: 'CANCELLED', ...done };
    }
    if (order.status !== 'PLACED') throw notCancellable(cid);
    const { result, events } = await cancelLocked(
      tx,
      {
        tenantId: call.site.tenantId,
        companyId: call.site.companyId,
        userId: null,
        correlationId: cid,
      },
      {
        order,
        orderActor: { type: 'CUSTOMER' },
        paymentActor: { type: 'CUSTOMER' },
        reason: 'CANCELLED_BY_CUSTOMER',
      },
    );
    for (const e of events) {
      await appendEvent(tx, {
        eventId: uuidv7(),
        eventName: e.eventName,
        occurredAt: new Date(),
        tenantId: call.site.tenantId,
        companyId: call.site.companyId,
        aggregateType: e.aggregateType,
        aggregateId: e.aggregateId,
        correlationId: cid,
        actor: { type: 'SYSTEM', id: SYSTEM_ACTOR_ID },
        payload: e.payload,
      });
    }
    return result;
  });
}

/** `order.cancel` — admin (permission `order.cancel`), alasan 3–500, audit. */
export function cancelOrder(
  call: DomainCall,
  input: { orderId: string; reason: string; idempotencyKey: string },
): Promise<CancelOrderResult> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'order.cancel',
      permission: 'order.cancel',
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      validate: (errors) => {
        checkUuid(errors, 'orderId', input.orderId);
        const r = typeof input.reason === 'string' ? input.reason.trim() : '';
        if (r.length < 3 || r.length > 500) errors.add('reason', '3–500 karakter');
      },
    },
    async (tx, scope) => {
      const order = await lockOrder(tx, input.orderId.toLowerCase(), scope.correlationId);
      // IN_FULFILLMENT: hanya bila belum ada fulfillment HANDED_OVER (dicek di cancelLocked).
      if (!['PLACED', 'CONFIRMED', 'IN_FULFILLMENT'].includes(order.status)) {
        throw notCancellable(scope.correlationId);
      }
      const { result, events } = await cancelLocked(tx, scope, {
        order,
        orderActor: { type: 'STAFF', id: scope.userId },
        paymentActor: { type: 'USER', id: scope.userId },
        reason: 'CANCELLED_BY_ADMIN',
      });
      await writeAudit(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorType: 'USER',
        actorId: scope.userId,
        action: 'order.cancelled',
        resourceType: 'order',
        resourceId: order.id,
        before: { status: order.status },
        // Alasan teks bebas tidak disimpan di audit (bisa memuat PII); hanya panjangnya.
        after: {
          status: 'CANCELLED',
          paymentStatus: result.paymentStatus,
          refundId: result.refundId,
          reasonLength: input.reason.trim().length,
        },
        correlationId: scope.correlationId,
      });
      return { result, events };
    },
  );
}
