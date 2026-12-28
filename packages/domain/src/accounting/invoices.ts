/**
 * Sales invoice handover dan jurnal P-02 (Accounting) — kontrak R1a `11` §2.6, §5 butir 7.
 *
 * Append-only; dipanggil orkestrator handover di transaksinya. Accounting tidak membaca tabel
 * order, fulfillment, atau payment: semua data diteruskan sebagai input (architecture 7.4).
 */
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import { VALUE_SCALE, formatScaled, parseScaled } from '../inventory/decimal.js';
import { allocateDocumentNumbers, ensureDocumentSequence } from '../provisioning/sequence.js';
import { lockJournalMappings, postSystemJournal } from './journal.js';
import type { JournalScope, JournalSide, SystemJournalLine } from './journal.js';

/** Purpose mapping P-02; dikunci bersama P-03 sebelum counter jurnal (`11` §1.2 butir 6). */
export const SALES_INVOICE_PURPOSES = [
  'CUSTOMER_DEPOSIT',
  'SALES_REVENUE',
  'ROUNDING_DIFFERENCE',
] as const;

export interface SalesInvoiceGoodsLine {
  readonly orderLineId: string;
  readonly fulfillmentLineId: string;
  readonly skuId: string;
  readonly description: string;
  readonly qty: string;
  readonly unitPrice: string;
  readonly netAmount: string;
}

export interface IssuedSalesInvoice {
  readonly invoiceId: string;
  readonly invoiceNumber: string;
  /** `null` bila tanpa dampak GL. */
  readonly journalEntryId: string | null;
}

const ONE = 10n ** BigInt(VALUE_SCALE);
const v4 = (t: string): bigint => parseScaled(t, VALUE_SCALE) ?? 0n;
const money = (n: bigint): string => formatScaled(n, VALUE_SCALE);
const abs = (n: bigint): bigint => (n < 0n ? -n : n);

export async function issueSalesInvoice(
  tx: PoolClient,
  scope: JournalScope,
  input: {
    readonly orderId: string;
    readonly orderNumber: string;
    readonly fulfillmentId: string;
    /** Tanggal handover, zona waktu company. */
    readonly invoiceDate: string;
    readonly effectivePeriodId: string;
    readonly goods: readonly SalesInvoiceGoodsLine[];
    /** Ongkir order; hanya masuk invoice pertama order. */
    readonly shippingAmount: string;
    /**
     * Deposit barang order setelah refund barang (skala 4) bila invoice ini menutup order;
     * `null` bila masih ada qty yang belum diserahkan.
     */
    readonly closingGoodsDeposit: bigint | null;
  },
): Promise<IssuedSalesInvoice> {
  const cid = scope.correlationId;
  if (input.goods.length === 0) throw new AppError('INTERNAL_ERROR', 'Invoice tanpa baris', cid);
  // Order dikunci pemanggil: invoice order ini tidak bertambah selama transaksi.
  const { rows } = await tx.query<{ n: number; net: string }>(
    `SELECT count(*)::int AS n, coalesce(sum(subtotal_net), 0)::text AS net
       FROM sales_invoices WHERE order_id = $1`,
    [input.orderId],
  );
  const prior = rows[0] as { n: number; net: string };
  const net = input.goods.reduce((a, l) => a + v4(l.netAmount), 0n);
  const shipping = prior.n === 0 ? v4(input.shippingAmount) : 0n;

  // Sisa pembulatan deposit barang saat order ditutup (DEF-R1A-74), bertanda.
  const settlement =
    input.closingGoodsDeposit === null ? 0n : input.closingGoodsDeposit - v4(prior.net) - net;
  if (abs(settlement) >= ONE) {
    throw new AppError('INTERNAL_ERROR', 'Sisa deposit order melebihi pembulatan', cid, {
      // Tanpa nilai selisih: `details` sampai ke klien, termasuk scope gudang.
      reason: 'ROUNDING_EXCEEDED',
    });
  }

  const invoiceId = uuidv7();
  const side = (n: bigint, positive: JournalSide): JournalSide =>
    n >= 0n ? positive : positive === 'DEBIT' ? 'CREDIT' : 'DEBIT';
  const deposit = net + settlement;
  const lines: SystemJournalLine[] = [
    { purpose: 'CUSTOMER_DEPOSIT', side: side(deposit, 'DEBIT'), amount: money(abs(deposit)) },
    { purpose: 'SALES_REVENUE', side: 'CREDIT', amount: money(net) },
    {
      purpose: 'ROUNDING_DIFFERENCE',
      side: side(settlement, 'CREDIT'),
      amount: money(abs(settlement)),
    },
  ];
  await lockJournalMappings(
    tx,
    scope,
    SALES_INVOICE_PURPOSES.map((purpose) => ({ purpose })),
  );
  // Jurnal lebih dulu, lalu nomor invoice: urutan counter sama untuk handover dengan dan tanpa
  // stok (P-03 sudah memegang counter jurnal).
  const journal = await postSystemJournal(tx, scope, {
    sourceType: 'SALES_INVOICE',
    sourceId: invoiceId,
    postingPurpose: 'P-02',
    documentDate: input.invoiceDate,
    effectivePeriodId: input.effectivePeriodId,
    description: `Invoice penjualan ${input.orderNumber}`,
    documentTotal: money(
      lines.filter((l) => l.side === 'DEBIT').reduce((a, l) => a + v4(l.amount), 0n),
    ),
    anchorSide: 'DEBIT',
    lines,
  });
  const journalEntryId = journal.status === 'SKIPPED' ? null : journal.journalEntryId;

  const year = input.invoiceDate.slice(0, 4);
  const sequence = {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    docType: 'INVOICE',
    periodKey: year,
    prefix: `INV-${year}-`,
  };
  await ensureDocumentSequence(tx, { ...sequence, createdBy: scope.userId });
  const [number] = await allocateDocumentNumbers(tx, sequence);
  const invoiceNumber = (number as { formatted: string }).formatted;

  await tx.query(
    `INSERT INTO sales_invoices (id, tenant_id, company_id, invoice_number, order_id,
        fulfillment_id, invoice_date, subtotal_net, tax_amount, shipping_reimbursement,
        rounding_settlement, total, journal_entry_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, 0, $9, $10, $11, $12, $13)`,
    [
      invoiceId,
      scope.tenantId,
      scope.companyId,
      invoiceNumber,
      input.orderId,
      input.fulfillmentId,
      input.invoiceDate,
      money(net),
      money(shipping),
      money(settlement),
      money(net + shipping),
      journalEntryId,
      scope.userId,
    ],
  );
  const insertLine = (
    kind: 'GOODS' | 'SHIPPING_REIMBURSEMENT',
    l: Omit<SalesInvoiceGoodsLine, 'orderLineId' | 'fulfillmentLineId' | 'skuId'> &
      Partial<SalesInvoiceGoodsLine>,
  ) =>
    tx.query(
      `INSERT INTO sales_invoice_lines (id, tenant_id, company_id, sales_invoice_id, order_id,
          fulfillment_id, line_kind, order_line_id, fulfillment_line_id, sku_id, description,
          qty, unit_price, line_net_amount)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [
        uuidv7(),
        scope.tenantId,
        scope.companyId,
        invoiceId,
        input.orderId,
        input.fulfillmentId,
        kind,
        l.orderLineId ?? null,
        l.fulfillmentLineId ?? null,
        l.skuId ?? null,
        l.description,
        l.qty,
        l.unitPrice,
        l.netAmount,
      ],
    );
  for (const l of input.goods) await insertLine('GOODS', l);
  if (shipping > 0n) {
    await insertLine('SHIPPING_REIMBURSEMENT', {
      description: 'Penggantian ongkos kirim',
      qty: '1',
      unitPrice: money(shipping),
      netAmount: money(shipping),
    });
  }
  return { invoiceId, invoiceNumber, journalEntryId };
}

export interface SalesInvoiceSummary {
  readonly invoiceNumber: string;
  readonly total: string;
  /** Penggantian ongkos kirim di dalam `total`. */
  readonly shipping: string;
}

/** Nomor dan nilai invoice per id (konteks company, RLS). */
export async function readSalesInvoices(
  tx: PoolClient,
  invoiceIds: readonly string[],
): Promise<Map<string, SalesInvoiceSummary>> {
  if (invoiceIds.length === 0) return new Map();
  const { rows } = await tx.query<{
    id: string;
    invoice_number: string;
    total: string;
    shipping: string;
  }>(
    `SELECT id, invoice_number, total::text, shipping_reimbursement::text AS shipping
       FROM sales_invoices WHERE id = ANY($1::uuid[])`,
    [invoiceIds],
  );
  return new Map(
    rows.map((r) => [
      r.id,
      { invoiceNumber: r.invoice_number, total: r.total, shipping: r.shipping },
    ]),
  );
}

/** Σ nilai barang yang sudah di-invoice untuk satu order (skala 4). */
export async function invoicedGoodsTotal(tx: PoolClient, orderId: string): Promise<bigint> {
  const { rows } = await tx.query<{ net: string }>(
    `SELECT coalesce(sum(subtotal_net), 0)::text AS net FROM sales_invoices WHERE order_id = $1`,
    [orderId],
  );
  return v4((rows[0] as { net: string }).net);
}

/** Σ debit bersih `CUSTOMER_DEPOSIT` P-02 order (skala 4), termasuk sisa pembulatan penutup. */
export async function invoicedDepositTotal(tx: PoolClient, orderId: string): Promise<bigint> {
  const { rows } = await tx.query<{ s: string }>(
    `SELECT coalesce(sum(subtotal_net + rounding_settlement), 0)::text AS s
       FROM sales_invoices WHERE order_id = $1`,
    [orderId],
  );
  return v4((rows[0] as { s: string }).s);
}

/** Σ deposit yang sudah menjadi penjualan di seluruh company (`15` §3.1). */
export async function invoicedDepositCompanyTotal(
  tx: PoolClient,
  scope: { readonly tenantId: string; readonly companyId: string },
): Promise<string> {
  const { rows } = await tx.query<{ s: string }>(
    `SELECT coalesce(sum(subtotal_net + rounding_settlement), 0)::numeric(19, 4)::text AS s
       FROM sales_invoices WHERE tenant_id = $1 AND company_id = $2`,
    [scope.tenantId, scope.companyId],
  );
  return (rows[0] as { s: string }).s;
}

/** Deposit yang sudah menjadi penjualan per order, seluruh company (`15` §6.1). */
export async function invoicedDepositByOrder(
  tx: PoolClient,
  scope: { readonly tenantId: string; readonly companyId: string },
): Promise<Map<string, string>> {
  const { rows } = await tx.query<{ order_id: string; s: string }>(
    `SELECT order_id, sum(subtotal_net + rounding_settlement)::text AS s
       FROM sales_invoices WHERE tenant_id = $1 AND company_id = $2 GROUP BY order_id`,
    [scope.tenantId, scope.companyId],
  );
  return new Map(rows.map((r) => [r.order_id, r.s]));
}
