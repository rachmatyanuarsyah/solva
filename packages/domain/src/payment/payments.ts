/**
 * Payment transfer manual — modul Pembayaran, kontrak R1a `09` §2.7 (DEC-R1A-20).
 *
 * S4a hanya membuat payment `PENDING` dengan mode kode unik `NONE`; bukti, review, expiry,
 * dan `ADD_1_999` di S5.
 */
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';
import { readPaymentParameters } from '../registry/parameters.js';
import { lateWindowOpen } from './lifecycle.js';

export interface PaymentSummary {
  readonly id: string;
  readonly method: 'MANUAL_TRANSFER';
  readonly status: string;
  readonly amountDue: string;
  readonly uniqueCodeMode: 'NONE' | 'ADD_1_999';
  readonly uniqueCode: number | null;
  readonly deadlineAt: string;
}

/**
 * Tagihan transfer = total order dibulatkan ke atas ke rupiah penuh (DEC-R1A-33): mutasi bank
 * dan receipt selalu rupiah bulat. Selisih pecahan masuk deposit customer dan diselesaikan
 * saat invoice (S7, DEF-R1A-74).
 */
export function ceilRupiah(total: string): string {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(total);
  if (m === null) throw new Error(`Nominal tidak sah: ${total}`);
  const whole = BigInt(m[1] as string);
  const frac = (m[2] ?? '').replace(/0+$/, '');
  return `${String(frac === '' ? whole : whole + 1n)}.0000`;
}

export interface PaymentProofSummary {
  readonly paymentId: string;
  readonly amountReceived: string;
  readonly partiallyReceived: boolean;
  readonly proofs: readonly {
    readonly id: string;
    readonly status: string;
    readonly uploadedAt: string;
    readonly rejectReason: string | null;
  }[];
  readonly receipts: readonly {
    readonly id: string;
    readonly amount: string;
    readonly transferDate: string;
    readonly recordedAt: string;
  }[];
}

/** Ringkasan bukti + receipt payment (konteks company, RLS) — untuk order.view/order.get. */
export async function getPaymentProofSummary(
  tx: PoolClient,
  paymentId: string,
): Promise<PaymentProofSummary> {
  const { rows: pay } = await tx.query<{ amount_received: string; partially_received: boolean }>(
    `SELECT amount_received::text, partially_received FROM payments WHERE id = $1`,
    [paymentId],
  );
  const { rows: proofs } = await tx.query<{
    id: string;
    status: string;
    created_at: Date;
    reject_reason: string | null;
  }>(
    `SELECT id, status, created_at, reject_reason FROM payment_proofs
      WHERE payment_id = $1 ORDER BY created_at, id`,
    [paymentId],
  );
  const { rows: receipts } = await tx.query<{
    id: string;
    amount: string;
    transfer_date: string;
    recorded_at: Date;
  }>(
    `SELECT id, amount::text, to_char(transfer_date, 'YYYY-MM-DD') AS transfer_date, recorded_at
       FROM payment_receipts WHERE payment_id = $1 ORDER BY recorded_at, id`,
    [paymentId],
  );
  return {
    paymentId,
    amountReceived: pay[0]?.amount_received ?? '0.0000',
    partiallyReceived: pay[0]?.partially_received ?? false,
    proofs: proofs.map((p) => ({
      id: p.id,
      status: p.status,
      uploadedAt: p.created_at.toISOString(),
      rejectReason: p.reject_reason,
    })),
    receipts: receipts.map((r) => ({
      id: r.id,
      amount: r.amount,
      transferDate: r.transfer_date,
      recordedAt: r.recorded_at.toISOString(),
    })),
  };
}

export async function createPendingManualTransfer(
  tx: PoolClient,
  input: { orderId: string; amountDue: string; deadlineAt: Date },
): Promise<string> {
  const id = uuidv7();
  await tx.query(
    `INSERT INTO payments (id, tenant_id, company_id, order_id, method, status, amount_due,
        unique_code_mode, unique_code, deadline_at)
     VALUES ($1, nullif(current_setting('app.tenant_id', true), '')::uuid,
             nullif(current_setting('app.company_id', true), '')::uuid, $2, 'MANUAL_TRANSFER',
             'PENDING', $3, 'NONE', NULL, $4)`,
    [id, input.orderId, input.amountDue, input.deadlineAt],
  );
  return id;
}

/** Payment per order (konteks company, RLS). */
export async function getPaymentsForOrders(
  tx: PoolClient,
  orderIds: readonly string[],
): Promise<Map<string, PaymentSummary>> {
  const out = new Map<string, PaymentSummary>();
  if (orderIds.length === 0) return out;
  const { rows } = await tx.query<{
    id: string;
    order_id: string;
    status: string;
    amount_due: string;
    unique_code_mode: 'NONE' | 'ADD_1_999';
    unique_code: number | null;
    deadline_at: Date;
  }>(
    `SELECT id, order_id, status, amount_due, unique_code_mode, unique_code, deadline_at
       FROM payments WHERE order_id = ANY($1::uuid[])`,
    [orderIds],
  );
  for (const r of rows) {
    out.set(r.order_id, {
      id: r.id,
      method: 'MANUAL_TRANSFER',
      status: r.status,
      amountDue: r.amount_due,
      uniqueCodeMode: r.unique_code_mode,
      uniqueCode: r.unique_code,
      deadlineAt: r.deadline_at.toISOString(),
    });
  }
  return out;
}

/**
 * Payment `EXPIRED` masih menerima bukti late payment (jendela terbuka, belum tertutup) —
 * untuk tampilan `order.view` (10 §4.1).
 */
export async function latePaymentOpen(tx: PoolClient, paymentId: string): Promise<boolean> {
  const { rows } = await tx.query<{ expired_at: Date | null; closed: boolean }>(
    `SELECT p.expired_at,
            EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = p.id
                     AND r.reason IN ('LATE_PAYMENT_UNRESERVABLE', 'LATE_PAYMENT_OUT_OF_WINDOW',
                                      'ORDER_CANCELLED')) AS closed
       FROM payments p WHERE p.id = $1 AND p.status = 'EXPIRED'`,
    [paymentId],
  );
  const r = rows[0];
  if (r === undefined || r.closed) return false;
  const days = (await readPaymentParameters(tx)).latePaymentWindowDays;
  return lateWindowOpen(r.expired_at, days, new Date());
}
