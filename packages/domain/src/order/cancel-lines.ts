/**
 * Pembatalan per line/qty — kontrak R1a `11` §6 (S7a, FR-059, DEF-R1A-68).
 *
 * `order.cancelLines`: qty yang belum diserahkan dikurangkan dari fulfillment, reservasinya
 * dilepas, dan nilainya direfund (`REQUESTED`, `LINE_CANCELLED`) dalam satu transaksi. Urutan
 * lock `11` §1.2: order → fulfillment → payment → reservasi/stok.
 *
 * Nilai batal kumulatif order diturunkan, tidak disimpan: per line porsi(qty diserahkan + qty
 * batal), dikurangi nilai yang sudah di-invoice (`11` §2.6).
 */
import type { PoolClient } from 'pg';
import { AppError, isUuid } from '@solva/shared';
import { writeAudit } from '../audit/audit.js';
import {
  FieldErrors,
  checkInstant,
  checkUuid,
  runMutation,
  runQuery,
} from '../catalog/mutation.js';
import type { DomainCall, PendingEvent } from '../catalog/mutation.js';
import {
  cancelFulfillmentQty,
  effectiveQty,
  isOpenFulfillment,
  lockOrderFulfillments,
  readOrderFulfillments,
} from '../fulfillment/fulfillments.js';
import type { FulfillmentLineRow, FulfillmentRow } from '../fulfillment/fulfillments.js';
import { handedOverGoodsValue } from '../fulfillment/handover.js';
import { QTY_SCALE, VALUE_SCALE, formatScaled, parseScaled } from '../inventory/decimal.js';
import { resolveSellableWarehouses } from '../inventory/reservations.js';
import {
  createLineCancelRefund,
  lineCancelRefundAmount,
  lockPaymentForOrder,
} from '../payment/lifecycle.js';
import { getPaymentsForOrders } from '../payment/payments.js';
import { readWarehousePriority } from '../registry/parameters.js';
import { assertInvariantQ } from './fulfillment-flow.js';
import { linePortion } from './line-value.js';
import { getOrderForPayment, lockOrder, transitionOrder } from './payment-ops.js';
import type { OrderForPayment } from './payment-ops.js';

const CANCELLABLE = new Set(['CONFIRMED', 'IN_FULFILLMENT', 'PARTIALLY_FULFILLED']);
const MAX_LINES = 100;

export interface CancelOrderLinesInput {
  orderId: string;
  /** `updatedAt` dari `order.get`. */
  expectedUpdatedAt: string;
  lines: { orderLineId: string; qty: string }[];
  reason: string;
  idempotencyKey: string;
}

export interface CancelOrderLinesResult {
  readonly orderId: string;
  readonly orderStatus: string;
  readonly refundId: string | null;
  readonly refundAmount: string | null;
}

interface LineRow {
  readonly id: string;
  readonly qty: bigint;
  readonly qtyCancelled: bigint;
  readonly net: bigint;
}

async function readLines(tx: PoolClient, orderId: string): Promise<LineRow[]> {
  const { rows } = await tx.query<{
    id: string;
    qty: string;
    qty_cancelled: string;
    line_net_amount: string;
  }>(
    `SELECT id, qty::text, qty_cancelled::text, line_net_amount::text
       FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
    [orderId],
  );
  return rows.map((r) => ({
    id: r.id,
    qty: parseScaled(r.qty, QTY_SCALE) ?? 0n,
    qtyCancelled: parseScaled(r.qty_cancelled, QTY_SCALE) ?? 0n,
    net: parseScaled(r.line_net_amount, VALUE_SCALE) ?? 0n,
  }));
}

function assertCancellable(status: string, cid: string): void {
  if (CANCELLABLE.has(status)) return;
  throw new AppError('INVALID_STATE_TRANSITION', 'Pesanan tidak dapat dibatalkan', cid, {
    reason: 'ORDER_NOT_CANCELLABLE',
  });
}

/** Validasi bentuk `lines`; hasil (id → qty skala 6) ditulis ke `cancel`. */
function parseCancelLines(lines: unknown, cancel: Map<string, bigint>, errors: FieldErrors): void {
  cancel.clear();
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > MAX_LINES) {
    errors.add('lines', `1–${String(MAX_LINES)} baris`);
    return;
  }
  for (const [i, raw] of lines.entries()) {
    const l = (raw ?? {}) as { orderLineId?: unknown; qty?: unknown };
    const id = typeof l.orderLineId === 'string' ? l.orderLineId.toLowerCase() : '';
    const qty = typeof l.qty === 'string' ? parseScaled(l.qty, QTY_SCALE) : null;
    if (!isUuid(id) || cancel.has(id)) {
      errors.add(`lines.${String(i)}.orderLineId`, 'UUID unik');
    } else if (qty === null || qty <= 0n) {
      errors.add(`lines.${String(i)}.qty`, 'Desimal > 0, maks 6 digit pecahan');
    } else {
      cancel.set(id, qty);
    }
  }
}

interface CancelPlan {
  readonly orderStatus: string;
  /** Seluruh order batal tanpa handover: ongkir ikut direfund (3.1.8.2). */
  readonly allCancelled: boolean;
  /** Nilai batal kumulatif order setelah pembatalan ini (skala 4), termasuk ongkir. */
  readonly target: bigint;
}

/**
 * Validasi qty dan hitung hasil pembatalan tanpa menulis. Dipakai `order.cancelLines` (di bawah
 * kunci) dan pratinjaunya, supaya nilai keduanya berasal dari rumus yang sama.
 */
async function planCancel(
  tx: PoolClient,
  input: {
    readonly order: OrderForPayment;
    readonly fulfillments: readonly FulfillmentRow[];
    readonly lines: readonly FulfillmentLineRow[];
    readonly cancel: ReadonlyMap<string, bigint>;
    readonly cid: string;
  },
): Promise<CancelPlan> {
  const { order, fulfillments, lines, cancel, cid } = input;
  const orderLines = await readLines(tx, order.id);
  const open = new Set(fulfillments.filter(isOpenFulfillment).map((f) => f.id));
  const handedOver = new Set(
    fulfillments.filter((f) => f.status === 'HANDED_OVER').map((f) => f.id),
  );
  const sumQty = (orderLineId: string, of: ReadonlySet<string>): bigint =>
    lines
      .filter((l) => l.orderLineId === orderLineId && of.has(l.fulfillmentId))
      .reduce((a, l) => a + effectiveQty(l), 0n);
  const errors = new FieldErrors();
  const ids = [...cancel.keys()];
  for (const [i, id] of ids.entries()) {
    if (!orderLines.some((l) => l.id === id))
      errors.add(`lines.${String(i)}.orderLineId`, 'Bukan baris pesanan ini');
  }
  errors.throwIfAny(cid);
  const over = ids.findIndex((id) => (cancel.get(id) as bigint) > sumQty(id, open));
  if (over !== -1) {
    throw new AppError('VALIDATION_FAILED', 'Qty melebihi yang belum diserahkan', cid, {
      reason: 'QTY_ALREADY_HANDED_OVER',
      fieldErrors: { [`lines.${String(over)}.qty`]: ['Melebihi qty yang belum diserahkan'] },
    });
  }
  const totals = orderLines.map((l) => {
    const cancelled = l.qtyCancelled + (cancel.get(l.id) ?? 0n);
    return { line: l, cancelled, done: cancelled + sumQty(l.id, handedOver) };
  });
  const allCancelled = totals.every((t) => t.cancelled === t.line.qty);
  const noneOpen = totals.every((t) => t.done === t.line.qty);
  const goods =
    totals.reduce((a, t) => a + linePortion(t.line.net, t.line.qty, t.done), 0n) -
    (await handedOverGoodsValue(tx, order.id));
  const shipping = allCancelled ? (parseScaled(order.shippingAmount, VALUE_SCALE) ?? 0n) : 0n;
  return {
    orderStatus: allCancelled ? 'CANCELLED' : noneOpen ? 'FULFILLED' : order.status,
    allCancelled,
    target: goods + shipping,
  };
}

export interface CancelOrderLinesPreview {
  readonly orderStatus: string;
  /** `null` bila tidak ada refund. */
  readonly refundAmount: string | null;
  readonly refundsShipping: boolean;
}

/** `order.cancelLinesPreview` — bacaan tanpa kunci (`11` §6); nilai akhir di `cancelLines`. */
export function previewCancelOrderLines(
  call: DomainCall,
  input: { orderId: string; lines: { orderLineId: string; qty: string }[] },
): Promise<CancelOrderLinesPreview> {
  const cancel = new Map<string, bigint>();
  return runQuery(
    call,
    'order.cancel',
    async (tx, scope) => {
      const cid = scope.correlationId;
      const order = await getOrderForPayment(tx, input.orderId.toLowerCase());
      if (order === null) throw new AppError('NOT_FOUND', 'Pesanan tidak ditemukan', cid);
      assertCancellable(order.status, cid);
      const { fulfillments, lines } = await readOrderFulfillments(tx, order.id);
      const plan = await planCancel(tx, { order, fulfillments, lines, cancel, cid });
      const payment = (await getPaymentsForOrders(tx, [order.id])).get(order.id);
      const amount =
        payment === undefined
          ? 0n
          : await lineCancelRefundAmount(tx, { paymentId: payment.id, target: plan.target });
      return {
        orderStatus: plan.orderStatus,
        refundAmount: amount === 0n ? null : formatScaled(amount, VALUE_SCALE),
        refundsShipping:
          plan.allCancelled && (parseScaled(order.shippingAmount, VALUE_SCALE) ?? 0n) > 0n,
      };
    },
    (errors) => {
      checkUuid(errors, 'orderId', input.orderId);
      parseCancelLines(input.lines, cancel, errors);
    },
  );
}

/** `order.cancelLines` — admin (permission `order.cancel`), alasan 3–500, audit. */
export function cancelOrderLines(
  call: DomainCall,
  input: CancelOrderLinesInput,
): Promise<CancelOrderLinesResult> {
  const { idempotencyKey, ...payload } = input;
  const cancel = new Map<string, bigint>();
  return runMutation(
    call,
    {
      operation: 'order.cancelLines',
      permission: 'order.cancel',
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      validate: (errors) => {
        checkUuid(errors, 'orderId', input.orderId);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        const r = typeof input.reason === 'string' ? [...input.reason.trim()] : [];
        if (r.length < 3 || r.length > 500) errors.add('reason', '3–500 karakter');
        parseCancelLines(input.lines, cancel, errors);
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const fscope = {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        userId: scope.userId,
        correlationId: cid,
      };
      const order = await lockOrder(tx, input.orderId.toLowerCase(), cid);
      const { rows: version } = await tx.query<{ updated_at: Date }>(
        `SELECT updated_at FROM orders WHERE id = $1`,
        [order.id],
      );
      if (
        (version[0] as { updated_at: Date }).updated_at.toISOString() !==
        new Date(input.expectedUpdatedAt).toISOString()
      ) {
        throw new AppError('CONFLICT', 'Pesanan sudah diubah; muat ulang', cid, {
          reason: 'STALE_ORDER',
        });
      }
      assertCancellable(order.status, cid);
      const { fulfillments, lines: fLines } = await lockOrderFulfillments(tx, order.id);
      const payment = await lockPaymentForOrder(tx, order.id);

      const plan = await planCancel(tx, { order, fulfillments, lines: fLines, cancel, cid });

      const priority = await readWarehousePriority(tx, order.storefrontId);
      await cancelFulfillmentQty(tx, fscope, {
        orderId: order.id,
        all: fulfillments,
        lines: fLines,
        cancel,
        warehouseOrder: await resolveSellableWarehouses(tx, priority.warehouseIds),
      });
      for (const [id, qty] of cancel) {
        await tx.query(`UPDATE order_lines SET qty_cancelled = qty_cancelled + $2 WHERE id = $1`, [
          id,
          formatScaled(qty, QTY_SCALE),
        ]);
      }

      const { orderStatus, allCancelled } = plan;
      const refund =
        payment === null
          ? null
          : await createLineCancelRefund(tx, {
              tenantId: scope.tenantId,
              companyId: scope.companyId,
              orderId: order.id,
              paymentId: payment.id,
              target: plan.target,
              allCancelled,
              userId: scope.userId,
            });

      if (orderStatus !== order.status) {
        await transitionOrder(tx, {
          orderId: order.id,
          from: order.status,
          to: orderStatus,
          reason: allCancelled ? 'ALL_LINES_CANCELLED' : 'REMAINING_LINES_CANCELLED',
          actor: { type: 'STAFF', id: scope.userId },
        });
      }
      await tx.query(
        `UPDATE orders SET updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond')
          WHERE id = $1`,
        [order.id],
      );
      await assertInvariantQ(tx, order.id, cid);

      const cancelledLines = [...cancel].map(([orderLineId, qty]) => ({
        orderLineId,
        qty: formatScaled(qty, QTY_SCALE),
      }));
      await writeAudit(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorType: 'USER',
        actorId: scope.userId,
        action: 'order.lines_cancelled',
        resourceType: 'order',
        resourceId: order.id,
        before: { status: order.status },
        // Alasan teks bebas tidak disimpan di audit (bisa memuat PII); hanya panjangnya.
        after: {
          status: orderStatus,
          lines: cancelledLines,
          refundId: refund?.refundId ?? null,
          reasonLength: [...input.reason.trim()].length,
        },
        correlationId: cid,
      });

      const event = (eventName: string, extra: Record<string, unknown> = {}): PendingEvent => ({
        eventName,
        aggregateType: 'order',
        aggregateId: order.id,
        payload: { orderId: order.id, ...extra },
      });
      const events: PendingEvent[] = [
        event('order.lines_cancelled', {
          lines: cancelledLines,
          orderStatus,
          refundId: refund?.refundId ?? null,
        }),
      ];
      if (orderStatus === 'CANCELLED') {
        events.push(
          event('order.cancelled', {
            fromStatus: order.status,
            reason: 'ALL_LINES_CANCELLED',
            paymentId: payment?.id ?? null,
            refundId: refund?.refundId ?? null,
          }),
        );
      } else if (orderStatus === 'FULFILLED') {
        events.push(event('order.fulfilled'));
      }
      if (refund !== null && payment !== null) {
        events.push({
          eventName: 'refund.requested',
          aggregateType: 'refund',
          aggregateId: refund.refundId,
          payload: {
            refundId: refund.refundId,
            orderId: order.id,
            paymentId: payment.id,
            amount: refund.amount,
            reason: 'LINE_CANCELLED',
          },
        });
      }
      return {
        result: {
          orderId: order.id,
          orderStatus,
          refundId: refund?.refundId ?? null,
          refundAmount: refund?.amount ?? null,
        },
        events,
      };
    },
  );
}
