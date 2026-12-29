/** Hak atas ekspor — kontrak R1a `16` §5.2 butir 1, §5.3 [K]. Diperiksa saat meminta, menjalankan, dan mengunduh. */
import type { PoolClient } from 'pg';
import { loadCompanyAccess } from '../rbac/company-access.js';
import { EXPORT_DATASETS, EXPORT_DATASET_KEYS } from './registry.js';
import type { ExportDataset } from './registry.js';

export const EXPORT_PERMISSION = 'export.create';

/**
 * Jenis data yang boleh diekspor pengguna ini di company itu; kosong bila akun, keanggotaan tenant,
 * keanggotaan company, atau `export.create` tidak berlaku lagi. `tx` wajib tanpa `app.company_id`.
 */
export async function allowedDatasets(
  tx: PoolClient,
  who: { readonly tenantId: string; readonly companyId: string; readonly userId: string },
): Promise<ReadonlySet<ExportDataset>> {
  const { rowCount } = await tx.query(
    `SELECT 1 FROM users u
       JOIN tenant_memberships m ON m.user_id = u.id AND m.tenant_id = $1 AND m.status = 'ACTIVE'
      WHERE u.id = $2 AND u.status = 'ACTIVE'`,
    [who.tenantId, who.userId],
  );
  if (rowCount !== 1) return new Set();
  const access = await loadCompanyAccess(tx, who);
  if (!access.can(who.companyId, EXPORT_PERMISSION)) return new Set();
  return new Set(
    EXPORT_DATASET_KEYS.filter((d) =>
      EXPORT_DATASETS[d].permissions.every((p) => access.can(who.companyId, p)),
    ),
  );
}
