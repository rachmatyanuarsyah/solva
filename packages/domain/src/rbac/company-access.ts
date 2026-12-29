/** Izin seorang pengguna per company, dibaca langsung dari assignment (kontrak R1a `16` §3.1, §5.2). */
import type { PoolClient } from 'pg';

export interface CompanyAccess {
  /** Izin dengan scope efektif minimal COMPANY dan keanggotaan ACTIVE di company itu. */
  readonly can: (companyId: string, permission: string) => boolean;
  /** Izin dengan scope efektif TENANT. */
  readonly canTenant: (permission: string) => boolean;
}

/**
 * Scope efektif = yang lebih sempit antara grant dan assignment (R0 `05` §1). Dibaca langsung
 * dari assignment, karena konteks permintaan tidak menyimpan scope assignment-nya.
 *
 * Panggil sebelum `app.company_id` dipasang: RLS menyembunyikan assignment `TENANT` sesudahnya.
 */
export async function loadCompanyAccess(
  tx: PoolClient,
  scope: { readonly tenantId: string; readonly userId: string },
): Promise<CompanyAccess> {
  const { rows } = await tx.query<{
    permission_key: string;
    company_id: string | null;
    tenant_grant: boolean;
  }>(
    `SELECT rp.permission_key, ra.company_id, bool_or(rp.scope = 'TENANT') AS tenant_grant
       FROM role_assignments ra
       JOIN role_permissions rp ON rp.tenant_id = ra.tenant_id AND rp.role_id = ra.role_id
      WHERE ra.tenant_id = $1 AND ra.user_id = $2 AND ra.revoked_at IS NULL
        AND ra.scope_type IN ('TENANT', 'COMPANY') AND rp.scope IN ('TENANT', 'COMPANY')
      GROUP BY rp.permission_key, ra.company_id`,
    [scope.tenantId, scope.userId],
  );
  const { rows: members } = await tx.query<{ company_id: string }>(
    `SELECT company_id FROM company_memberships
      WHERE tenant_id = $1 AND user_id = $2 AND status = 'ACTIVE'`,
    [scope.tenantId, scope.userId],
  );
  const everywhere = new Set<string>();
  const tenant = new Set<string>();
  const byCompany = new Set<string>();
  for (const r of rows) {
    if (r.company_id === null) {
      everywhere.add(r.permission_key);
      if (r.tenant_grant) tenant.add(r.permission_key);
    } else byCompany.add(`${r.company_id}|${r.permission_key}`);
  }
  const member = new Set(members.map((m) => m.company_id));
  return {
    can: (companyId, permission) =>
      member.has(companyId) &&
      (everywhere.has(permission) || byCompany.has(`${companyId}|${permission}`)),
    canTenant: (permission) => tenant.has(permission),
  };
}
