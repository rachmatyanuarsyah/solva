/**
 * Payment transfer manual — modul Pembayaran, kontrak R1a `09` §2.7 (DEC-R1A-20).
 *
 * S4a hanya membuat payment `PENDING` dengan mode kode unik `NONE`; bukti, review, expiry,
 * dan `ADD_1_999` di S5.
 */
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';
import { readPaymentParameters } from '../registry/parameters.js';
import { VALUE_SCALE, formatScaled } from '../inventory/decimal.js';
import { CLOSING_REFUND_SQL } from './lifecycle.js';
import { openingDeposits } from './opening.js';

/** `OPENING_DEPOSIT` = pesanan lama yang sudah dibayar sebelum Solva (`14` §4). */
export type PaymentMethod = 'MANUAL_TRANSFER' | 'OPENING_DEPOSIT';

export interface PaymentSummary {
  readonly id: string;
  readonly method: PaymentMethod;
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

export interface OpeningDepositView {
  readonly goods: string;
  readonly shipping: string;
  readonly recordedAt: string;
}

export async function openingDepositView(
  tx: PoolClient,
  paymentId: string,
): Promise<OpeningDepositView | null> {
  const d = (await openingDeposits(tx, { paymentIds: [paymentId] }))[0];
  return d === undefined
    ? null
    : {
        goods: formatScaled(d.goods, VALUE_SCALE),
        shipping: formatScaled(d.shipping, VALUE_SCALE),
        recordedAt: d.recordedAt.toISOString(),
      };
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
  /** Pengganti receipt untuk pesanan saldo awal; `null` untuk payment lain (`14` §4.3). */
  readonly openingDeposit: OpeningDepositView | null;
  /** Refund (S5: `REQUESTED` saja), 10 §2.5. */
  readonly refunds: readonly {
    readonly id: string;
    readonly amount: string;
    readonly reason: string;
    readonly status: string;
    /** Tanggal transfer refund `PAID`, `YYYY-MM-DD` zona waktu company. */
    readonly transferredOn: string | null;
    readonly createdAt: string;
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
  const { rows: refunds } = await tx.query<{
    id: string;
    amount: string;
    reason: string;
    status: string;
    transferred_on: string | null;
    created_at: Date;
  }>(
    `SELECT id, amount::text, reason, status,
            to_char(transferred_on, 'YYYY-MM-DD') AS transferred_on, created_at FROM refunds
      WHERE payment_id = $1 ORDER BY created_at, id`,
    [paymentId],
  );
  return {
    paymentId,
    amountReceived: pay[0]?.amount_received ?? '0.0000',
    openingDeposit: await openingDepositView(tx, paymentId),
    refunds: refunds.map((r) => ({
      id: r.id,
      amount: r.amount,
      reason: r.reason,
      status: r.status,
      transferredOn: r.transferred_on,
      createdAt: r.created_at.toISOString(),
    })),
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
    method: PaymentMethod;
    status: string;
    amount_due: string;
    unique_code_mode: 'NONE' | 'ADD_1_999';
    unique_code: number | null;
    deadline_at: Date;
  }>(
    `SELECT id, order_id, method, status, amount_due, unique_code_mode, unique_code, deadline_at
       FROM payments WHERE order_id = ANY($1::uuid[])`,
    [orderIds],
  );
  for (const r of rows) {
    out.set(r.order_id, {
      id: r.id,
      method: r.method,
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
  const days = (await readPaymentParameters(tx)).latePaymentWindowDays;
  const { rows } = await tx.query<{ open: boolean }>(
    `SELECT p.expired_at + make_interval(days => $2) > now()
            AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = p.id
                     AND r.reason IN ${CLOSING_REFUND_SQL}) AS open
       FROM payments p WHERE p.id = $1 AND p.status = 'EXPIRED'`,
    [paymentId, days],
  );
  return rows[0]?.open === true;
}

/**
 * Payment `PENDING` dalam jendela pengingat (`10` §7.1): batas waktu belum lewat dan tinggal
 * ≤ `hoursBefore` jam. Konteks company (RLS). Dibatasi 500 per putaran.
 */
export async function listPaymentsDueForReminder(
  tx: PoolClient,
  hoursBefore: number,
): Promise<{ paymentId: string; orderId: string; deadlineAt: Date }[]> {
  const { rows } = await tx.query<{ id: string; order_id: string; deadline_at: Date }>(
    `SELECT id, order_id, deadline_at FROM payments
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND status = 'PENDING' AND deadline_at > now()
        AND deadline_at - make_interval(hours => $1) <= now()
      ORDER BY deadline_at LIMIT 500`,
    [hoursBefore],
  );
  return rows.map((r) => ({ paymentId: r.id, orderId: r.order_id, deadlineAt: r.deadline_at }));
}

/** Ada pembayaran customer yang sudah dicatat (`14` §3.3 butir 1). */
export async function hasPaymentReceipt(
  tx: PoolClient,
  scope: { readonly tenantId: string; readonly companyId: string },
): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT 1 FROM payment_receipts WHERE tenant_id = $1 AND company_id = $2 LIMIT 1`,
    [scope.tenantId, scope.companyId],
  );
  return rows.length > 0;
}

/** Order di balik payment, bukti, refund, dan bukti refund, untuk label audit (`16` §3.2). */
export async function orderIdsOfPaymentDocuments(
  tx: PoolClient,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; order_id: string }>(
    `SELECT id, order_id FROM payments WHERE id = ANY($1::uuid[])
     UNION ALL
     SELECT x.id, p.order_id FROM payment_proofs x JOIN payments p ON p.id = x.payment_id
      WHERE x.id = ANY($1::uuid[])
     UNION ALL
     SELECT id, order_id FROM refunds WHERE id = ANY($1::uuid[])
     UNION ALL
     SELECT x.id, r.order_id FROM refund_proofs x JOIN refunds r ON r.id = x.refund_id
      WHERE x.id = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(rows.map((r) => [r.id, r.order_id]));
}

/** Saat order lunas; `null` bila belum pernah lunas. */
export async function getOrderPaidAt(tx: PoolClient, orderId: string): Promise<Date | null> {
  const { rows } = await tx.query<{ paid_at: Date | null }>(
    `SELECT paid_at FROM payments WHERE order_id = $1`,
    [orderId],
  );
  return rows[0]?.paid_at ?? null;
}
