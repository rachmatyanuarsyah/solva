/**
 * Posting handover (modul Fulfillment) — kontrak R1a `11` §1.1, §5 (S7a, ADR-013).
 *
 * Orkestrator Order mengunci order, fulfillment, dan payment, lalu memanggil `prepareHandover`
 * dan `completeHandover` di transaksi yang sama. Modul ini memanggil Inventory, Costing, dan
 * Accounting (architecture 7.4) dan tidak membaca tabel order atau payment.
 */
import type { PoolClient } from 'pg';
import { AppError } from '@solva/shared';
import { issueSalesInvoice, readSalesInvoice } from '../accounting/invoices.js';
import type { SalesInvoiceGoodsLine } from '../accounting/invoices.js';
import { resolvePeriod } from '../accounting/periods.js';
import { assertPolicyApproved } from '../accounting/policy.js';
import { fulfillmentCogs, recordCostSnapshots } from '../inventory/cost-snapshots.js';
import { formatScaled, parseScaled, QTY_SCALE, VALUE_SCALE } from '../inventory/decimal.js';
import { companyToday } from '../inventory/doc-common.js';
import { postInventory } from '../inventory/posting.js';
import { activeReservationRemaining } from '../inventory/reservations.js';
import { effectiveQty, markHandedOver } from './fulfillments.js';
import type { FulfillmentLineRow, FulfillmentRow, FulfillmentScope } from './fulfillments.js';

/** Baris barang invoice; nilai dan deskripsi dihitung Order (pemilik `order_lines`). */
export type HandoverGoodsLine = SalesInvoiceGoodsLine;

export interface PreparedHandover {
  readonly fulfillment: FulfillmentRow;
  /** Baris dengan qty efektif > 0. */
  readonly lines: readonly FulfillmentLineRow[];
  /** Tidak ada qty order yang masih menunggu setelah handover ini. */
  readonly closesOrder: boolean;
}

const isOpen = (f: FulfillmentRow): boolean =>
  f.status !== 'HANDED_OVER' && f.status !== 'CANCELLED';

/** Invariant R (`11` §2.2) untuk reservasi fulfillment ini, sebelum lock stok apa pun. */
export async function prepareHandover(
  tx: PoolClient,
  scope: FulfillmentScope,
  input: {
    readonly fulfillment: FulfillmentRow;
    /** Semua fulfillment order dan barisnya (sudah dikunci). */
    readonly all: readonly FulfillmentRow[];
    readonly lines: readonly FulfillmentLineRow[];
  },
): Promise<PreparedHandover> {
  const f = input.fulfillment;
  const own = input.lines.filter((x) => x.fulfillmentId === f.id && effectiveQty(x) > 0n);
  const open = new Set(input.all.filter(isOpen).map((x) => x.id));
  const reservations = [
    ...new Set(own.flatMap((x) => (x.reservationId === null ? [] : [x.reservationId]))),
  ];
  const remaining = await activeReservationRemaining(tx, reservations);
  for (const id of reservations) {
    const sum = input.lines
      .filter((x) => x.reservationId === id && open.has(x.fulfillmentId))
      .reduce((a, x) => a + effectiveQty(x), 0n);
    if (sum !== parseScaled(remaining.get(id) ?? '0', QTY_SCALE)) {
      throw new AppError(
        'CONFLICT',
        'Reservasi tidak sesuai qty fulfillment',
        scope.correlationId,
        { reason: 'RESERVATION_MISMATCH' },
      );
    }
  }
  return {
    fulfillment: f,
    lines: own,
    closesOrder: !input.all.some((o) => o.id !== f.id && isOpen(o)),
  };
}

/**
 * Kebijakan + periode → issue stok + P-03 → `cost_snapshots` → invoice + P-02 → status
 * `HANDED_OVER` (`11` §5 butir 3–8). Payment sudah dikunci pemanggil (§1.2).
 */
export async function completeHandover(
  tx: PoolClient,
  scope: FulfillmentScope & { readonly userId: string },
  input: {
    readonly prepared: PreparedHandover;
    readonly orderNumber: string;
    readonly goods: readonly HandoverGoodsLine[];
    readonly shippingAmount: string;
    /** Deposit barang order setelah refund barang (skala 4, `11` §2.6). */
    readonly goodsDeposit: bigint;
  },
): Promise<{
  readonly inventoryPostingId: string | null;
  readonly invoiceId: string;
  readonly invoiceNumber: string;
  readonly cogs: string;
}> {
  const { fulfillment: f, lines, closesOrder } = input.prepared;
  await assertPolicyApproved(tx, scope);
  const period = await resolvePeriod(tx, scope, { mode: 'CURRENT' });
  const today = await companyToday(tx, scope);

  const tracked = lines.filter((x) => x.reservationId !== null);
  const posting =
    tracked.length === 0
      ? null
      : await postInventory(tx, scope, {
          postingType: 'ISSUE',
          sourceType: 'FULFILLMENT',
          sourceId: f.id,
          idempotencyKey: `FUL_HO:${f.id}`,
          documentDate: today,
          occurredAt: new Date().toISOString(),
          lines: tracked.map((x) => ({
            sourceLineId: x.id,
            warehouseId: f.warehouseId,
            skuId: x.skuId,
            movementType: 'ISSUE_OUT',
            quantity: formatScaled(effectiveQty(x), QTY_SCALE),
            consumeReservationId: x.reservationId as string,
          })),
        });
  const cogs =
    posting === null
      ? 0n
      : await recordCostSnapshots(tx, scope, {
          orderId: f.orderId,
          fulfillmentId: f.id,
          // SKU unik per order (keranjang dan order manual), jadi juga per fulfillment.
          lines: tracked.map((x) => ({
            orderLineId: x.orderLineId,
            fulfillmentLineId: x.id,
            posted: posting.lines.find((p) => p.skuId === x.skuId),
          })),
        });

  const invoice = await issueSalesInvoice(tx, scope, {
    orderId: f.orderId,
    orderNumber: input.orderNumber,
    fulfillmentId: f.id,
    invoiceDate: today,
    effectivePeriodId: period.periodId,
    goods: input.goods,
    shippingAmount: input.shippingAmount,
    closingGoodsDeposit: closesOrder ? input.goodsDeposit : null,
  });
  const inventoryPostingId = posting?.postingId ?? null;
  await markHandedOver(tx, scope, {
    fulfillment: f,
    userId: scope.userId,
    inventoryPostingId,
    salesInvoiceId: invoice.invoiceId,
  });
  return {
    inventoryPostingId,
    invoiceId: invoice.invoiceId,
    invoiceNumber: invoice.invoiceNumber,
    cogs: formatScaled(cogs, VALUE_SCALE),
  };
}

/** Nomor dan nilai invoice serta COGS fulfillment; `null` sebelum handover. */
export async function readHandoverValues(
  tx: PoolClient,
  f: FulfillmentRow,
): Promise<{
  readonly invoiceNumber: string;
  readonly invoiceTotal: string;
  readonly cogs: string;
} | null> {
  const invoice = f.salesInvoiceId === null ? null : await readSalesInvoice(tx, f.salesInvoiceId);
  if (invoice === null) return null;
  return {
    invoiceNumber: invoice.invoiceNumber,
    invoiceTotal: invoice.total,
    cogs: await fulfillmentCogs(tx, f.id),
  };
}
