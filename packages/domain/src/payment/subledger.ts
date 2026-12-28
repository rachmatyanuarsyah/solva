/**
 * Angka subledger Payment untuk rekonsiliasi R-11 — kontrak R1a `15` §3.1. Hanya dari dokumen
 * Payment, tanpa membaca jurnal.
 */
import type { PoolClient } from 'pg';

interface Tenancy {
  readonly tenantId: string;
  readonly companyId: string;
}

export interface PaymentSubledgerTotals {
  /** Σ receipt dan deposit saldo awal yang belum dibalik, termasuk porsi ongkir. */
  readonly received: string;
  /** Σ `refunds.deposit_amount`. */
  readonly refundedDeposit: string;
  /** Σ refund yang sudah punya jurnal P-04 dan belum dibayar. */
  readonly refundPayable: string;
}

export async function paymentSubledgerTotals(
  tx: PoolClient,
  scope: Tenancy,
): Promise<PaymentSubledgerTotals> {
  const { rows } = await tx.query<{ received: string; refunded: string; payable: string }>(
    `SELECT ((SELECT coalesce(sum(amount), 0) FROM payment_receipts
               WHERE tenant_id = $1 AND company_id = $2)
           + (SELECT coalesce(sum(goods_amount + shipping_amount), 0) FROM opening_deposits
               WHERE tenant_id = $1 AND company_id = $2 AND reversed_at IS NULL)
            )::numeric(19, 4)::text AS received,
            r.refunded::text, r.payable::text
       FROM (SELECT coalesce(sum(deposit_amount), 0)::numeric(19, 4) AS refunded,
                    coalesce(sum(amount) FILTER (WHERE approval_journal_id IS NOT NULL
                                                   AND status <> 'PAID'), 0)::numeric(19, 4) AS payable
               FROM refunds WHERE tenant_id = $1 AND company_id = $2) r`,
    [scope.tenantId, scope.companyId],
  );
  const r = rows[0] as { received: string; refunded: string; payable: string };
  return { received: r.received, refundedDeposit: r.refunded, refundPayable: r.payable };
}

export interface OrderReceived {
  readonly orderId: string;
  /** Receipt dan deposit saldo awal yang belum dibalik, termasuk porsi ongkir. */
  readonly received: string;
  readonly refundedDeposit: string;
  /** Tanggal penerimaan pertama dicatat, zona waktu company. */
  readonly receivedOn: string;
}

/** Penerimaan dan refund deposit per order, seluruh company (`15` §6.1). */
export async function receivedByOrder(tx: PoolClient, scope: Tenancy): Promise<OrderReceived[]> {
  const { rows } = await tx.query<{
    order_id: string;
    received: string;
    refunded: string;
    received_on: string;
  }>(
    `SELECT x.order_id, x.received::text, coalesce(r.refunded, 0)::text AS refunded,
            to_char((x.at AT TIME ZONE c.timezone)::date, 'YYYY-MM-DD') AS received_on
       FROM (SELECT order_id, sum(amount) AS received, min(at) AS at
               FROM (SELECT p.order_id, t.amount, t.recorded_at AS at
                       FROM payment_receipts t
                       JOIN payments p ON p.tenant_id = t.tenant_id AND p.company_id = t.company_id
                                      AND p.id = t.payment_id
                      WHERE t.tenant_id = $1 AND t.company_id = $2
                     UNION ALL
                     SELECT order_id, goods_amount + shipping_amount, created_at
                       FROM opening_deposits
                      WHERE tenant_id = $1 AND company_id = $2 AND reversed_at IS NULL) a
              GROUP BY order_id) x
       LEFT JOIN (SELECT order_id, sum(deposit_amount) AS refunded FROM refunds
                   WHERE tenant_id = $1 AND company_id = $2 GROUP BY order_id) r USING (order_id)
       JOIN companies c ON c.id = $2`,
    [scope.tenantId, scope.companyId],
  );
  return rows.map((r) => ({
    orderId: r.order_id,
    received: r.received,
    refundedDeposit: r.refunded,
    receivedOn: r.received_on,
  }));
}

/** Porsi barang refund yang belum disetujui per order: deposit-nya belum berkurang. */
export async function pendingRefundGoods(
  tx: PoolClient,
  scope: Tenancy,
  orderIds: readonly string[],
): Promise<Map<string, string>> {
  const { rows } = await tx.query<{ order_id: string; s: string }>(
    `SELECT order_id, sum(amount - coalesce(shipping_amount, 0))::text AS s FROM refunds
      WHERE tenant_id = $1 AND company_id = $2 AND order_id = ANY($3::uuid[])
        AND approval_journal_id IS NULL AND status <> 'CANCELLED'
      GROUP BY order_id`,
    [scope.tenantId, scope.companyId, orderIds],
  );
  return new Map(rows.map((r) => [r.order_id, r.s]));
}
