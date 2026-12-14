/**
 * Scope permission — `05-matriks-permission.md` §1.
 *
 * Kisi kekuatan:
 *
 *   TENANT ⊇ COMPANY ⊇ BRANCH ⊇ WAREHOUSE
 *
 * `OWN_RECORD` adalah pembatas ORTOGONAL: ia tidak berada di kisi itu, ia
 * mempersempit scope lain ke record milik aktor. Karena itu ia tidak boleh
 * dibandingkan sebagai "lebih kuat/lebih lemah" terhadap COMPANY — pertanyaan
 * yang benar adalah "apakah pembatas ini terpasang".
 *
 * Kenapa perbandingan ini ada di satu modul:
 * ADR-0032 §2 menetapkan role kustom dibandingkan pada pasangan
 * `(permission_key, scope)`, bukan key saja. Membandingkan key saja meloloskan
 * eskalasi COMPANY → TENANT. Satu implementasi `covers()` dipakai baik oleh
 * pemeriksaan runtime maupun oleh penegakan ADR-0032, supaya keduanya tidak
 * bisa berbeda arti.
 */

export const PERMISSION_SCOPES = [
  'TENANT',
  'COMPANY',
  'BRANCH',
  'WAREHOUSE',
  'OWN_RECORD',
] as const;

export type PermissionScope = (typeof PERMISSION_SCOPES)[number];

/** Peringkat pada kisi. `OWN_RECORD` sengaja TIDAK punya peringkat. */
const LATTICE_RANK: Readonly<Record<Exclude<PermissionScope, 'OWN_RECORD'>, number>> = {
  TENANT: 4,
  COMPANY: 3,
  BRANCH: 2,
  WAREHOUSE: 1,
};

export function isPermissionScope(value: unknown): value is PermissionScope {
  return typeof value === 'string' && (PERMISSION_SCOPES as readonly string[]).includes(value);
}

/**
 * Apakah `granted` mencakup `requested`?
 *
 * - `TENANT` mencakup semua scope di bawahnya.
 * - `OWN_RECORD` hanya mencakup `OWN_RECORD`; ia tidak pernah mencakup
 *   `COMPANY` (itu akan membalik artinya menjadi "semua record").
 * - `COMPANY` TIDAK mencakup `TENANT` — inilah eskalasi yang dicegah ADR-0032.
 */
export function scopeCovers(granted: PermissionScope, requested: PermissionScope): boolean {
  if (granted === 'OWN_RECORD' || requested === 'OWN_RECORD') {
    return granted === requested;
  }
  return LATTICE_RANK[granted] >= LATTICE_RANK[requested];
}

/**
 * Kunci pembanding untuk ADR-0032. Dua grant dianggap sama hanya bila
 * `permission_key` DAN `scope` sama; `covers` dipakai untuk arah "⊆".
 */
export function grantKey(permissionKey: string, scope: PermissionScope): string {
  return `${permissionKey}@${scope}`;
}

export interface PermissionGrant {
  readonly permissionKey: string;
  readonly scope: PermissionScope;
}

/**
 * Apakah himpunan `candidate` seluruhnya tercakup oleh `actor`?
 *
 * Dipakai di dua titik penegakan ADR-0032:
 *  (a) buat/ubah role — kandidat = permission role yang diminta;
 *  (b) tetapkan role   — kandidat = permission role yang akan diberikan.
 *
 * `covers` dipakai, bukan kesamaan: aktor dengan `payment.recordReceipt@TENANT`
 * boleh membuat role dengan `payment.recordReceipt@COMPANY` (lebih sempit),
 * tetapi tidak sebaliknya.
 */
export function grantsAreSubsetOf(
  candidate: readonly PermissionGrant[],
  actor: readonly PermissionGrant[],
): { allowed: boolean; excess: readonly PermissionGrant[] } {
  const excess: PermissionGrant[] = [];
  for (const wanted of candidate) {
    const covered = actor.some(
      (held) =>
        held.permissionKey === wanted.permissionKey && scopeCovers(held.scope, wanted.scope),
    );
    if (!covered) excess.push(wanted);
  }
  return { allowed: excess.length === 0, excess };
}
