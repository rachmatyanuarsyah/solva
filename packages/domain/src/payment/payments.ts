/**
 * Payment transfer manual — modul Pembayaran, kontrak R1a `09` §2.7 (DEC-R1A-20).
 *
 * S4a hanya membuat payment `PENDING` dengan mode kode unik `NONE`; bukti, review, expiry,
 * dan `ADD_1_999` di S5.
 */
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';

export interface PaymentSummary {
  readonly id: string;
  readonly method: 'MANUAL_TRANSFER';
  readonly status: string;
  readonly amountDue: string;
  readonly uniqueCodeMode: 'NONE' | 'ADD_1_999';
  readonly uniqueCode: number | null;
  readonly deadlineAt: string;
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
