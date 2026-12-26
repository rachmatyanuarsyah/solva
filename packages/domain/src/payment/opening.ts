/**
 * Deposit saldo awal — kontrak R1a `14` §2, §4.3, §6 (S10a). `opening_deposits` menggantikan
 * `payment_receipts` untuk pesanan lama yang sudah dibayar: tidak ada bukti transfer di Solva.
 */
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import type { CompanyScope } from '../catalog/mutation.js';
import { VALUE_SCALE, formatScaled, parseScaled } from '../inventory/decimal.js';
import type { LockedPaymentRow } from './lifecycle.js';
import { insertPaymentEvent } from './lifecycle.js';

const v4 = (t: string): bigint => parseScaled(t, VALUE_SCALE) ?? 0n;

export interface OpeningDepositInput {
  readonly orderId: string;
  readonly goods: string;
  readonly shipping: string;
}

/** Payment `OPENING_DEPOSIT` langsung `PAID` beserta depositnya; `Map` order → id deposit. */
export async function createOpeningDeposits(
  tx: PoolClient,
  scope: CompanyScope,
  input: {
    readonly openingBalanceId: string;
    readonly journalEntryId: string;
    readonly deadlineAt: Date;
    readonly items: readonly OpeningDepositInput[];
  },
): Promise<Map<string, string>> {
  const rows = input.items.map((i) => ({
    ...i,
    amount: formatScaled(v4(i.goods) + v4(i.shipping), VALUE_SCALE),
    paymentId: uuidv7(),
    depositId: uuidv7(),
    eventId: uuidv7(),
  }));
  const json = JSON.stringify(rows);
  const record = `jsonb_to_recordset($3::jsonb) AS r ("orderId" uuid, goods numeric,
    shipping numeric, amount numeric, "paymentId" uuid, "depositId" uuid, "eventId" uuid)`;
  await tx.query(
    `INSERT INTO payments (id, tenant_id, company_id, order_id, method, status, amount_due,
        amount_received, unique_code_mode, unique_code, deadline_at, paid_at)
     SELECT r."paymentId", $1, $2, r."orderId", 'OPENING_DEPOSIT', 'PAID', r.amount, r.amount,
            'NONE', NULL, $4, now()
       FROM ${record}`,
    [scope.tenantId, scope.companyId, json, input.deadlineAt],
  );
  await tx.query(
    `INSERT INTO opening_deposits (id, tenant_id, company_id, opening_balance_id, order_id,
        payment_id, goods_amount, shipping_amount, journal_entry_id, created_by)
     SELECT r."depositId", $1, $2, $4, r."orderId", r."paymentId", r.goods, r.shipping, $5, $6
       FROM ${record}`,
    [
      scope.tenantId,
      scope.companyId,
      json,
      input.openingBalanceId,
      input.journalEntryId,
      scope.userId,
    ],
  );
  await tx.query(
    `INSERT INTO payment_events (id, tenant_id, company_id, payment_id, event_type, from_status,
        to_status, actor_type, actor_id, data)
     SELECT r."eventId", $1, $2, r."paymentId", 'PAID', NULL, 'PAID', 'USER', $4,
            jsonb_build_object('openingBalanceId', $5::uuid)
       FROM ${record}`,
    [scope.tenantId, scope.companyId, json, scope.userId, input.openingBalanceId],
  );
  return new Map(rows.map((r) => [r.orderId, r.depositId]));
}

export interface OpeningDeposit {
  readonly id: string;
  readonly orderId: string;
  readonly paymentId: string;
  readonly goods: bigint;
  readonly shipping: bigint;
  readonly recordedAt: Date;
}

/** Deposit yang belum dibalik, menurut payment atau order. */
export async function openingDeposits(
  tx: PoolClient,
  by: { readonly paymentIds: readonly string[] } | { readonly orderIds: readonly string[] },
): Promise<OpeningDeposit[]> {
  const [column, ids] =
    'paymentIds' in by ? ['payment_id', by.paymentIds] : ['order_id', by.orderIds];
  if (ids.length === 0) return [];
  const { rows } = await tx.query<{
    id: string;
    order_id: string;
    payment_id: string;
    goods: string;
    shipping: string;
    created_at: Date;
  }>(
    `SELECT id, order_id, payment_id, goods_amount::text AS goods, shipping_amount::text AS shipping,
            created_at
       FROM opening_deposits
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND ${column} = ANY($1::uuid[]) AND reversed_at IS NULL`,
    [ids],
  );
  return rows.map((r) => ({
    id: r.id,
    orderId: r.order_id,
    paymentId: r.payment_id,
    goods: v4(r.goods),
    shipping: v4(r.shipping),
    recordedAt: r.created_at,
  }));
}

/** Ada refund untuk payment ini, termasuk yang dibatalkan. */
export async function hasRefund(tx: PoolClient, paymentId: string): Promise<boolean> {
  const { rows } = await tx.query(`SELECT 1 FROM refunds WHERE payment_id = $1 LIMIT 1`, [
    paymentId,
  ]);
  return rows.length > 0;
}

/**
 * Balik deposit dan batalkan payment-nya, tanpa refund: uangnya tidak pernah diterima lewat Solva
 * (`14` §6). Payment sudah dikunci; `journalEntryId` = jurnal yang membaliknya.
 */
export async function reverseOpeningDeposit(
  tx: PoolClient,
  scope: CompanyScope,
  input: { readonly payment: LockedPaymentRow; readonly journalEntryId: string },
): Promise<void> {
  const { payment } = input;
  const done = await tx.query(
    `UPDATE opening_deposits SET reversed_at = now(), reversal_journal_id = $4
      WHERE tenant_id = $1 AND company_id = $2 AND payment_id = $3 AND reversed_at IS NULL`,
    [scope.tenantId, scope.companyId, payment.id, input.journalEntryId],
  );
  if (done.rowCount !== 1)
    throw new AppError('INTERNAL_ERROR', 'Deposit saldo awal tidak ditemukan', scope.correlationId);
  await tx.query(
    `UPDATE payments SET status = 'CANCELLED', amount_received = 0, cancelled_at = now(),
        updated_at = now()
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
    [scope.tenantId, scope.companyId, payment.id],
  );
  await insertPaymentEvent(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    paymentId: payment.id,
    type: 'CANCELLED',
    from: payment.status,
    to: 'CANCELLED',
    actor: { type: 'USER', id: scope.userId },
    data: { openingDepositReversed: true },
  });
}
