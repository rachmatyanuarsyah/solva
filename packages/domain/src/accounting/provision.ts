/**
 * Provisioning akuntansi per company — R1a S6a (kontrak R1a `06` §6).
 *
 * Memanggil `accounting_provision_company` (migration 0012, SECURITY INVOKER): fungsi yang
 * sama dipakai backfill 0012, sehingga company baru dan lama mendapat COA Lampiran B,
 * KAS + BANK-1, mapping wajib R1a, `first_period_start`, dan periode yang identik.
 * Idempotent; dijalankan di transaksi provisioning.
 */
import type { PoolClient } from 'pg';
import { AppError } from '@solva/shared';
import { activePolicyVersion } from './policy.js';

export interface EnsureCompanyAccountingInput {
  readonly tenantId: string;
  readonly companyId: string;
  readonly createdBy: string;
}

export async function ensureCompanyAccounting(
  client: PoolClient,
  input: EnsureCompanyAccountingInput,
): Promise<void> {
  await client.query(`SELECT accounting_provision_company($1, $2, $3)`, [
    input.tenantId,
    input.companyId,
    input.createdBy,
  ]);
}

/**
 * Gerbang tenant kedua (3.1.15.11, roadmap 17.3 [K], DEF-R1A-30): tenant BARU ditolak
 * `POLICY_REVIEW_REQUIRED` bila sudah ada tenant lain dan versi kebijakan aktif belum
 * `ACCOUNTANT_REVIEWED`. Provisioning ulang tenant yang sudah ada (slug sama) tidak terhalang.
 * Wajib dijalankan dengan koneksi provisioning (tabel `tenants` tanpa RLS), di transaksinya.
 */
export async function assertTenantProvisioningAllowed(
  client: PoolClient,
  slug: string,
  correlationId: string,
): Promise<void> {
  // Dua provisioning tenant pertama paralel tidak boleh sama-sama lolos.
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('provisioning.tenant_gate', 0))`,
  );
  const { rows } = await client.query<{ self: boolean; others: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM tenants WHERE slug = $1) AS self,
            EXISTS (SELECT 1 FROM tenants WHERE slug <> $1) AS others`,
    [slug],
  );
  const r = rows[0];
  if (r === undefined || r.self || !r.others) return;
  const version = await activePolicyVersion(client, correlationId);
  if (version.reviewStatus !== 'ACCOUNTANT_REVIEWED') {
    throw new AppError(
      'POLICY_REVIEW_REQUIRED',
      'Kebijakan posting belum direview akuntan; tenant kedua belum dapat dibuat',
      correlationId,
      { policyVersionId: version.id, policyVersionNo: version.versionNo },
    );
  }
}
