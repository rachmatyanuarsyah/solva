/**
 * Laporan deposit customer terbuka — kontrak R1a `15` §6.1 (FR-116). Saldo per order dihitung dari
 * dokumen modul pemiliknya, dengan rumus yang sama dengan R-11, sehingga totalnya = saldo GL.
 */
import type { PoolClient } from 'pg';
import { isUuid } from '@solva/shared';
import { raw, text } from '../accounting/csv.js';
import { invoicedDepositByOrder } from '../accounting/invoices.js';
import { exportReport } from '../accounting/report-export.js';
import type { ReportExport } from '../accounting/report-export.js';
import { runQuery } from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import { collectedShippingByOrder } from '../fulfillment/pass-through.js';
import { VALUE_SCALE, formatScaled, parseScaled } from '../inventory/decimal.js';
import { companyToday, pageArgs } from '../inventory/doc-common.js';
import { getOrderHeads } from '../order/payment-ops.js';
import {
  paymentSubledgerTotals,
  pendingRefundGoods,
  receivedByOrder,
} from '../payment/subledger.js';
import { openDepositTotal } from './checks.js';

const READ = 'accounting.read';

/**
 * `PAYMENT` pelunasan customer; `HANDOVER` penyerahan barang; `REFUND` refund yang belum disetujui
 * atau belum dibuat; `ROUNDING` sisa pembulatan < Rp1, tidak perlu tindakan.
 */
export type DepositWait = 'PAYMENT' | 'HANDOVER' | 'REFUND' | 'ROUNDING';

export interface OpenDepositRow {
  readonly orderId: string;
  readonly orderNumber: string;
  /** Tanggal penerimaan pertama dicatat, zona waktu company. */
  readonly receivedOn: string;
  readonly ageDays: number;
  /** Porsi barang; ongkirnya ada di laporan titipan. */
  readonly received: string;
  readonly invoiced: string;
  readonly refunded: string;
  readonly balance: string;
  /** Kosong bila saldonya tidak dapat dijelaskan dari status order. */
  readonly waitingFor: readonly DepositWait[];
  /** Pesanan lama dari saldo awal. */
  readonly opening: boolean;
}

export interface OpenDepositReport {
  readonly items: readonly OpenDepositRow[];
  readonly nextCursor: string | null;
  /** Seluruh laporan, bukan halaman ini. */
  readonly total: string;
}

const v4 = (t: string | undefined): bigint => parseScaled(t ?? '0', VALUE_SCALE) ?? 0n;
const money = (n: bigint): string => formatScaled(n, VALUE_SCALE);
const ONE_RUPIAH = 10n ** BigInt(VALUE_SCALE);
const abs = (n: bigint): bigint => (n < 0n ? -n : n);

interface Balance {
  readonly orderId: string;
  readonly receivedOn: string;
  readonly received: bigint;
  readonly invoiced: bigint;
  readonly refunded: bigint;
  readonly balance: bigint;
}

/** Semua order dengan saldo ≠ 0, penerimaan terlama dulu. */
async function openBalances(tx: PoolClient, scope: CompanyScope): Promise<Balance[]> {
  const collected = await collectedShippingByOrder(tx, scope);
  const invoices = await invoicedDepositByOrder(tx, scope);
  const out: Balance[] = [];
  for (const r of await receivedByOrder(tx, scope)) {
    const received = v4(r.received) - v4(collected.get(r.orderId));
    const invoiced = v4(invoices.get(r.orderId));
    const refunded = v4(r.refundedDeposit);
    const balance = received - invoiced - refunded;
    if (balance !== 0n) out.push({ ...r, received, invoiced, refunded, balance });
  }
  const key = (b: Balance): string => `${b.receivedOn}|${b.orderId}`;
  return out.sort((a, b) => (key(a) < key(b) ? -1 : 1));
}

function waits(status: string, balance: bigint, pendingRefund: string | undefined): DepositWait[] {
  const out: DepositWait[] = [];
  const rest = balance - v4(pendingRefund);
  if (status === 'PLACED') out.push('PAYMENT');
  if (['CONFIRMED', 'IN_FULFILLMENT', 'PARTIALLY_FULFILLED'].includes(status)) out.push('HANDOVER');
  const closed = status === 'CANCELLED' || status === 'EXPIRED';
  if (pendingRefund !== undefined || (closed && rest >= ONE_RUPIAH)) out.push('REFUND');
  const done = closed || status === 'FULFILLED' || status === 'COMPLETED';
  if (done && rest !== 0n && abs(rest) < ONE_RUPIAH) out.push('ROUNDING');
  return out;
}

const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

async function describe(
  tx: PoolClient,
  scope: CompanyScope,
  list: readonly Balance[],
): Promise<OpenDepositRow[]> {
  const ids = list.map((b) => b.orderId);
  const orders = await getOrderHeads(tx, ids);
  const pending = await pendingRefundGoods(tx, scope, ids);
  const today = await companyToday(tx, scope);
  return list.map((b) => {
    const order = orders.get(b.orderId);
    return {
      orderId: b.orderId,
      orderNumber: order?.orderNumber ?? '',
      receivedOn: b.receivedOn,
      ageDays: daysBetween(b.receivedOn, today),
      received: money(b.received),
      invoiced: money(b.invoiced),
      refunded: money(b.refunded),
      balance: money(b.balance),
      waitingFor: waits(order?.status ?? '', b.balance, pending.get(b.orderId)),
      opening: order?.opening ?? false,
    };
  });
}

/** Kursor = tanggal dan order baris terakhir, sehingga baris yang sudah selesai tidak menggesernya. */
const encode = (b: Balance): string =>
  Buffer.from(`${b.receivedOn}|${b.orderId}`).toString('base64url');

function decode(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 100) return null;
  const key = Buffer.from(value, 'base64url').toString('utf8');
  const [date = '', id = '', ...rest] = key.split('|');
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && isUuid(id) && rest.length === 0
    ? `${date}|${id.toLowerCase()}`
    : null;
}

/** `accounting.report.openDeposits`. */
export function openDepositsReport(
  call: DomainCall,
  input: { readonly cursor?: unknown; readonly limit?: unknown } = {},
): Promise<OpenDepositReport> {
  let limit = 50;
  const given = input.cursor !== undefined && input.cursor !== null;
  const after = given ? decode(input.cursor) : '';
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const open = await openBalances(tx, scope);
      const start = open.findIndex((b) => `${b.receivedOn}|${b.orderId}` > (after ?? ''));
      const page = start === -1 ? [] : open.slice(start, start + limit);
      const last = page.at(-1);
      return {
        items: await describe(tx, scope, page),
        nextCursor: last !== undefined && start + limit < open.length ? encode(last) : null,
        total: await openDepositTotal(tx, scope, await paymentSubledgerTotals(tx, scope)),
      };
    },
    (errors) => {
      limit = pageArgs(errors, { limit: input.limit }).limit;
      if (after === null) errors.add('cursor', 'Cursor tidak sah');
    },
    'snapshot',
  );
}

const WAIT_TEXT: Readonly<Record<DepositWait, string>> = {
  PAYMENT: 'pelunasan',
  HANDOVER: 'penyerahan',
  REFUND: 'refund',
  ROUNDING: 'pembulatan',
};

/** `accounting.report.exportOpenDeposits` — tanpa data pribadi customer. */
export const exportOpenDeposits = (call: DomainCall): Promise<ReportExport> =>
  exportReport(call, READ, 'OPEN_DEPOSITS', 'deposit-terbuka', async (tx, scope, limit) => ({
    header: [
      'nomor_order',
      'diterima_pada',
      'umur_hari',
      'diterima',
      'menjadi_penjualan',
      'direfund',
      'saldo',
      'menunggu',
      'saldo_awal',
    ],
    rows: (await describe(tx, scope, (await openBalances(tx, scope)).slice(0, limit))).map((r) => [
      text(r.orderNumber),
      raw(r.receivedOn),
      raw(r.ageDays),
      raw(r.received),
      raw(r.invoiced),
      raw(r.refunded),
      raw(r.balance),
      text(
        r.waitingFor.length === 0
          ? 'tidak cocok dengan status pesanan'
          : r.waitingFor.map((w) => WAIT_TEXT[w]).join(' '),
      ),
      raw(r.opening ? 'ya' : 'tidak'),
    ]),
  }));
