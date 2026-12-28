/**
 * Pemeriksaan R-01–R-09 dan R-11 — kontrak R1a `15` §3. Hanya membaca; pemanggil menyediakan
 * transaksi snapshot supaya posting yang sedang berjalan tidak menimbulkan selisih palsu.
 */
import type { PoolClient } from 'pg';
import { controlCreditBalances } from '../accounting/control-totals.js';
import { invoicedDepositCompanyTotal } from '../accounting/invoices.js';
import { collectedShippingTotal, openPassThroughTotal } from '../fulfillment/pass-through.js';
import { VALUE_SCALE, formatScaled, parseScaled } from '../inventory/decimal.js';
import { INVENTORY_CHECK_CODES, countPools, inventoryCheck } from '../inventory/projection.js';
import type { InventoryCheckCode } from '../inventory/projection.js';
import { paymentSubledgerTotals } from '../payment/subledger.js';
import type { PaymentSubledgerTotals } from '../payment/subledger.js';
import { openGrniTotal, openPayablesTotal } from '../purchasing/reports.js';

interface Tenancy {
  readonly tenantId: string;
  readonly companyId: string;
}

export type CheckCode = InventoryCheckCode | 'R-11';
export const CHECK_CODES: readonly CheckCode[] = [...INVENTORY_CHECK_CODES, 'R-11'];

/** Selisih yang disimpan per kode (`15` §3.2); jumlahnya tetap dihitung penuh. */
export const MAX_STORED_PER_CHECK = 200;

export interface Mismatch {
  readonly check: CheckCode;
  readonly warehouseId: string | null;
  readonly skuId: string | null;
  readonly expected: string;
  readonly actual: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface ReconciliationResult {
  readonly checkedPools: number;
  readonly counts: Readonly<Record<string, number>>;
  readonly total: number;
  readonly items: readonly Mismatch[];
}

const v4 = (t: string): bigint => parseScaled(t, VALUE_SCALE) ?? 0n;

type Step = () => Promise<void>;
const noStep: Step = () => Promise.resolve();

/** Seluruh deposit customer terbuka = saldo GL `CUSTOMER_DEPOSIT` (`15` §3.1). */
export async function openDepositTotal(
  tx: PoolClient,
  scope: Tenancy,
  payment: PaymentSubledgerTotals,
  step: Step = noStep,
): Promise<string> {
  await step();
  const collected = await collectedShippingTotal(tx, scope);
  await step();
  const invoiced = await invoicedDepositCompanyTotal(tx, scope);
  return formatScaled(
    v4(payment.received) - v4(collected) - v4(invoiced) - v4(payment.refundedDeposit),
    VALUE_SCALE,
  );
}

/** Subledger per purpose non-persediaan (`15` §3.1), saldo kredit. */
export async function subledgerTotals(
  tx: PoolClient,
  scope: Tenancy,
  step: Step = noStep,
): Promise<ReadonlyMap<string, string>> {
  const total = async (
    read: (tx: PoolClient, scope: Tenancy) => Promise<string>,
  ): Promise<string> => {
    await step();
    return read(tx, scope);
  };
  await step();
  const payment = await paymentSubledgerTotals(tx, scope);
  return new Map([
    ['CUSTOMER_DEPOSIT', await openDepositTotal(tx, scope, payment, step)],
    ['SHIPPING_PASS_THROUGH', await total(openPassThroughTotal)],
    ['REFUND_PAYABLE', payment.refundPayable],
    ['ACCOUNTS_PAYABLE', await total(openPayablesTotal)],
    ['GRNI', await total(openGrniTotal)],
    // Kode unik baru ada di R1b (DEC-R1A-24–32).
    ['UNIQUE_CODE_CLEARING', '0.0000'],
  ]);
}

/** Jalankan semua pemeriksaan. `step` dipanggil sebelum setiap kueri berat (batas waktu run). */
export async function runChecks(
  tx: PoolClient,
  scope: Tenancy,
  step: Step = noStep,
): Promise<ReconciliationResult> {
  const counts: Record<string, number> = {};
  const items: Mismatch[] = [];
  // Setiap kueri membaca seluruh company. Dengan statistik tabel yang tertinggal, planner memilih
  // nested loop yang tumbuh kuadratik; hash dan merge join tetap linear. JIT ikut dimatikan: biaya
  // semu dari larangan itu membuat company kecil pun dikompilasi, ±0,5 detik per kueri.
  await tx.query('SET LOCAL enable_nestloop = off');
  await tx.query('SET LOCAL jit = off');
  for (const check of INVENTORY_CHECK_CODES) {
    await step();
    const r = await inventoryCheck(tx, scope, check, MAX_STORED_PER_CHECK);
    counts[check] = r.count;
    items.push(...r.items);
  }
  const subledger = await subledgerTotals(tx, scope, step);
  await step();
  const gl = await controlCreditBalances(tx, scope, [...subledger.keys()]);
  counts['R-11'] = 0;
  for (const [purpose, expected] of subledger) {
    const actual = gl.get(purpose) ?? '0.0000';
    if (v4(expected) === v4(actual)) continue;
    counts['R-11'] += 1;
    items.push({
      check: 'R-11',
      warehouseId: null,
      skuId: null,
      expected,
      actual,
      detail: { purpose },
    });
  }
  await step();
  return {
    checkedPools: await countPools(tx, scope),
    counts,
    total: Object.values(counts).reduce((a, n) => a + n, 0),
    items,
  };
}
