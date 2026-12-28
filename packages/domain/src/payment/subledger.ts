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
