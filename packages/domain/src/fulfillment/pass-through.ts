/**
 * Titipan ongkir — kontrak R1a `11` §8.7 (FR-079 sebagian). `COLLECTED` ditulis bersama P-01
 * (S7b), `REFUNDED` bersama P-04 (S9, `12` §4); `COURIER_BILLED`/`SURPLUS_CLOSED` di S8.
 */
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';

/** Ongkir yang diterima satu receipt; nilainya sama dengan baris `SHIPPING_PASS_THROUGH` P-01. */
export async function recordShippingCollected(
  tx: PoolClient,
  scope: { readonly tenantId: string; readonly companyId: string },
  input: { readonly orderId: string; readonly receiptId: string; readonly amount: string },
): Promise<void> {
  await tx.query(
    `INSERT INTO shipping_pass_through_entries
        (id, tenant_id, company_id, order_id, entry_type, amount, source_type, source_id)
     VALUES ($1, $2, $3, $4, 'COLLECTED', $5, 'PAYMENT_RECEIPT', $6)`,
    [uuidv7(), scope.tenantId, scope.companyId, input.orderId, input.amount, input.receiptId],
  );
}

/** Porsi ongkir satu refund yang disetujui; nilainya sama dengan baris S-03 di P-04. */
export async function recordShippingRefunded(
  tx: PoolClient,
  scope: { readonly tenantId: string; readonly companyId: string },
  input: { readonly orderId: string; readonly refundId: string; readonly amount: string },
): Promise<void> {
  await tx.query(
    `INSERT INTO shipping_pass_through_entries
        (id, tenant_id, company_id, order_id, entry_type, amount, source_type, source_id)
     VALUES ($1, $2, $3, $4, 'REFUNDED', $5, 'REFUND', $6)`,
    [uuidv7(), scope.tenantId, scope.companyId, input.orderId, input.amount, input.refundId],
  );
}

/** Σ `COLLECTED` satu order. */
export async function shippingCollectedTotal(tx: PoolClient, orderId: string): Promise<string> {
  const { rows } = await tx.query<{ s: string }>(
    `SELECT coalesce(sum(amount), 0)::text AS s FROM shipping_pass_through_entries
      WHERE order_id = $1 AND entry_type = 'COLLECTED'`,
    [orderId],
  );
  return (rows[0] as { s: string }).s;
}
