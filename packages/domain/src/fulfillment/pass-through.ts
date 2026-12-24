/**
 * Titipan ongkir — kontrak R1a `11` §8.7 (FR-079 sebagian). S7b hanya menulis `COLLECTED`;
 * `COURIER_BILLED`/`SURPLUS_CLOSED` di S8 dan `REFUNDED` di S9 bersama jurnalnya (DEF-R1A-94).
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
