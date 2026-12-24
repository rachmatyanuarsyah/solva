/**
 * Posting handover (modul Fulfillment) — kontrak R1a `11` §1.1, §5 (S7a, ADR-013).
 *
 * Orkestrator Order mengunci order, fulfillment, dan payment, lalu memanggil `prepareHandover`
 * dan `completeHandover` di transaksi yang sama. Modul ini memanggil Inventory, Costing, dan
 * Accounting (architecture 7.4) dan tidak membaca tabel order atau payment.
 */
import type { PoolClient } from 'pg';
import {
  invoicedGoodsTotal,
  issueSalesInvoice,
  readSalesInvoices,
} from '../accounting/invoices.js';
import type { SalesInvoiceGoodsLine, SalesInvoiceSummary } from '../accounting/invoices.js';
import { resolvePeriod } from '../accounting/periods.js';
import { assertPolicyApproved } from '../accounting/policy.js';
import { fulfillmentCogs, recordCostSnapshots } from '../inventory/cost-snapshots.js';
import { formatScaled, QTY_SCALE, VALUE_SCALE } from '../inventory/decimal.js';
import { companyToday } from '../inventory/doc-common.js';
import { postInventory } from '../inventory/posting.js';
import {
  assertReservationsMatch,
  effectiveQty,
  isOpenFulfillment,
  markHandedOver,
} from './fulfillments.js';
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
  const reservations = [
    ...new Set(own.flatMap((x) => (x.reservationId === null ? [] : [x.reservationId]))),
  ];
  await assertReservationsMatch(tx, scope, { reservationIds: reservations, ...input });
  return {
    fulfillment: f,
    lines: own,
    closesOrder: !input.all.some((o) => o.id !== f.id && isOpenFulfillment(o)),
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

/** Invoice per fulfillment (id fulfillment → ringkasan); belum handover → tidak ada di peta. */
export async function readHandoverInvoices(
  tx: PoolClient,
  fulfillments: readonly FulfillmentRow[],
): Promise<Map<string, SalesInvoiceSummary>> {
  const invoices = await readSalesInvoices(
    tx,
    fulfillments.flatMap((f) => (f.salesInvoiceId === null ? [] : [f.salesInvoiceId])),
  );
  return new Map(
    fulfillments.flatMap((f) => {
      const v = f.salesInvoiceId === null ? undefined : invoices.get(f.salesInvoiceId);
      return v === undefined ? [] : [[f.id, v] as const];
    }),
  );
}

/** COGS satu fulfillment yang sudah diserahkan (Costing). */
export async function readHandoverCogs(tx: PoolClient, fulfillmentId: string): Promise<string> {
  return fulfillmentCogs(tx, fulfillmentId);
}

/** Σ nilai barang order yang sudah di-invoice (skala 4), untuk nilai batal kumulatif (`11` §6). */
export async function handedOverGoodsValue(tx: PoolClient, orderId: string): Promise<bigint> {
  return invoicedGoodsTotal(tx, orderId);
}
