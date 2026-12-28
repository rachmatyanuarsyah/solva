/**
 * Saldo GL per purpose control account — kontrak R1a `15` §3.1 (3.1.15.6).
 */
import type { PoolClient } from 'pg';

interface Tenancy {
  readonly tenantId: string;
  readonly companyId: string;
}

/**
 * Saldo kredit bersih per purpose: baris jurnal `POSTED` ber-purpose itu, ditambah baris tanpa
 * purpose yang diposting selama akunnya dipetakan ke purpose itu. Purpose tanpa baris → 0.
 */
export async function controlCreditBalances(
  tx: PoolClient,
  scope: Tenancy,
  purposes: readonly string[],
): Promise<Map<string, string>> {
  const { rows } = await tx.query<{ purpose: string; balance: string }>(
    `SELECT p.purpose, coalesce(g.balance, 0)::numeric(19, 4)::text AS balance
       FROM unnest($3::text[]) AS p(purpose)
       LEFT JOIN (
         SELECT coalesce(l.posting_purpose_line, m.purpose) AS purpose,
                sum(l.credit - l.debit) AS balance
           FROM journal_lines l
           JOIN journal_entries e ON e.tenant_id = l.tenant_id AND e.company_id = l.company_id
                                 AND e.id = l.journal_entry_id AND e.status = 'POSTED'
           LEFT JOIN account_mappings m
             ON l.posting_purpose_line IS NULL
            AND m.tenant_id = l.tenant_id AND m.company_id = l.company_id
            AND m.account_id = l.account_id AND m.purpose = ANY($3::text[])
            AND e.posted_at >= m.valid_from AND (m.valid_to IS NULL OR e.posted_at < m.valid_to)
          WHERE l.tenant_id = $1 AND l.company_id = $2
            AND (l.posting_purpose_line = ANY($3::text[]) OR m.id IS NOT NULL)
          GROUP BY 1
       ) g USING (purpose)`,
    [scope.tenantId, scope.companyId, purposes],
  );
  return new Map(rows.map((r) => [r.purpose, r.balance]));
}
