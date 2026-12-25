/**
 * Iterasi company untuk job terjadwal — kontrak R1a `10` §2.7, §9 (DEC-R1A-29).
 *
 * `scheduled_job_companies()` (SECURITY DEFINER sempit) hanya mengembalikan pasangan ID; setiap
 * company dikerjakan di transaksi berkonteks tenant/company biasa (RLS). Satu company gagal
 * dicatat, lalu job lanjut.
 */
import type { Pool } from 'pg';

/** Aktor baris dan event yang ditulis job. */
export const SYSTEM_ACTOR_ID = '00000000-0000-7000-8000-000000000000';

export interface CompanyRef {
  readonly tenantId: string;
  readonly companyId: string;
}

export async function* scheduledCompanies(pool: Pool, pageSize = 200): AsyncGenerator<CompanyRef> {
  let after: [string | null, string | null] = [null, null];
  for (;;) {
    const { rows } = await pool.query<{ tenant_id: string; company_id: string }>(
      `SELECT tenant_id, company_id FROM scheduled_job_companies($1, $2, $3)`,
      [after[0], after[1], pageSize],
    );
    if (rows.length === 0) return;
    for (const r of rows) yield { tenantId: r.tenant_id, companyId: r.company_id };
    const last = rows[rows.length - 1] as { tenant_id: string; company_id: string };
    after = [last.tenant_id, last.company_id];
    if (rows.length < pageSize) return;
  }
}

export interface JobReport {
  readonly companies: number;
  readonly processed: number;
  readonly failures: number;
}

export async function forEachCompany(
  pool: Pool,
  fn: (company: CompanyRef) => Promise<number>,
  onError?: (company: CompanyRef, error: unknown) => void,
): Promise<JobReport> {
  let companies = 0;
  let processed = 0;
  let failures = 0;
  for await (const c of scheduledCompanies(pool)) {
    companies += 1;
    try {
      processed += await fn(c);
    } catch (error) {
      failures += 1;
      onError?.(c, error);
    }
  }
  return { companies, processed, failures };
}
