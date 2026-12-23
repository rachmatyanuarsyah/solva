/**
 * Nomor order `SO-<tahun>-<urut>` dari sequence dokumen per company dan tahun (3.1.8.5;
 * checkout `09` §4, order manual `10` §7.3). Boleh bercelah (draft dibuang, transaksi gagal).
 */
import type { PoolClient } from 'pg';
import { allocateDocumentNumbers, ensureDocumentSequence } from '../provisioning/sequence.js';

const SYSTEM_ACTOR_ID = '00000000-0000-7000-8000-000000000000';

export async function allocateOrderNumber(
  tx: PoolClient,
  input: { readonly tenantId: string; readonly companyId: string; readonly year: string },
): Promise<string> {
  const prefix = `SO-${input.year}-`;
  await ensureDocumentSequence(tx, {
    tenantId: input.tenantId,
    companyId: input.companyId,
    docType: 'SO',
    periodKey: input.year,
    prefix,
    createdBy: SYSTEM_ACTOR_ID,
  });
  const [numbered] = await allocateDocumentNumbers(tx, {
    tenantId: input.tenantId,
    companyId: input.companyId,
    docType: 'SO',
    periodKey: input.year,
    prefix,
  });
  return (numbered as { formatted: string }).formatted;
}
