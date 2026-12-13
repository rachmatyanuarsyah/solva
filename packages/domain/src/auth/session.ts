/**
 * Sesi — bentuk & aturan yang mengikat (ADR-028).
 *
 * Modul ini TIDAK merancang ulang sesi. Ia hanya menyatakan ulang tiga CHECK
 * yang sudah ada di migration 0001 sebagai fungsi yang bisa diuji tanpa
 * database, supaya aturan yang sama tidak ditulis dua kali dengan dua arti.
 */
import type { SessionAudience } from './identity.js';

export interface SessionScope {
  readonly audience: SessionAudience;
  readonly tenantId: string | null;
  readonly companyId: string | null;
  readonly storefrontId: string | null;
}

export type SessionScopeViolation =
  | 'PLATFORM_HAS_TENANT_SCOPE'
  | 'CUSTOMER_MISSING_SCOPE'
  | 'STAFF_MISSING_TENANT';

/**
 * Cermin dari tiga CHECK di `sessions`:
 *  - `sessions_platform_scope_ck`
 *  - `sessions_customer_scope_ck`
 *  - `sessions_staff_scope_ck`
 *
 * Mengembalikan daftar pelanggaran (kosong = sah). Database tetap penentu
 * akhir; fungsi ini untuk memberi pesan yang jelas sebelum INSERT.
 */
export function validateSessionScope(scope: SessionScope): SessionScopeViolation[] {
  const violations: SessionScopeViolation[] = [];

  if (
    scope.audience === 'PLATFORM' &&
    (scope.tenantId !== null || scope.companyId !== null || scope.storefrontId !== null)
  ) {
    violations.push('PLATFORM_HAS_TENANT_SCOPE');
  }

  if (
    scope.audience === 'CUSTOMER' &&
    (scope.tenantId === null || scope.companyId === null || scope.storefrontId === null)
  ) {
    violations.push('CUSTOMER_MISSING_SCOPE');
  }

  if (scope.audience === 'STAFF' && scope.tenantId === null) {
    violations.push('STAFF_MISSING_TENANT');
  }

  return violations;
}
