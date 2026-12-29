/**
 * Tipe kontrak R0 — salinan `docs/contracts/r0/03-kontrak-trpc.md` §5.
 *
 * Setiap tipe di sini punya baris di tabel kontrak. Tidak ada field tambahan
 * yang "mungkin nanti dipakai": field yang tidak ada di kontrak tidak boleh
 * muncul di UI, karena UI yang menampilkan field karangan akan berbohong
 * tentang apa yang server benar-benar kirim.
 */

/** §5.3 `context.me` */
export interface MeUser {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
}

export interface MeTenant {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly status: 'PROVISIONING' | 'ACTIVE' | 'SUSPENDED' | 'OFFBOARDING' | 'CLOSED';
}

export interface MeCompany {
  readonly id: string;
  readonly legalName: string;
  readonly displayName: string;
  readonly status: 'PROVISIONING' | 'ACTIVE' | 'SUSPENDED' | 'CLOSED';
  readonly timezone: string;
}

export interface ContextMe {
  readonly user: MeUser;
  readonly tenant: MeTenant;
  readonly companies: readonly MeCompany[];
  readonly activeCompanyId: string | null;
  readonly permissions: readonly string[];
  readonly mfaSatisfied: boolean;
  /** Role mewajibkan MFA (ADR-0049). Bila sesi belum memenuhinya, `permissions` kosong. */
  readonly mfaRequired: boolean;
  readonly mfaEnrolled: boolean;
  /** FR-014: tenant hanya punya satu Owner aktif. Peringatan, bukan blokir. */
  readonly singleOwnerWarning: boolean;
}

/** §5.3 `context.switchCompany` */
export interface SwitchCompanyResult {
  readonly companyId: string;
  readonly permissions: readonly string[];
}

/** §5.3 `auth.login` */
export type LoginResult =
  { readonly mfaRequired: true; readonly challengeToken: string } | { readonly mfaRequired: false };

/** §5.3 `auth.mfa.enroll` — recovery code hanya tampil sekali. */
export interface MfaEnrollResult {
  readonly otpauthUri: string;
  readonly recoveryCodes: readonly string[];
}

/** §5.3 `auth.mfa.confirm` — cookie sesi baru dikirim di header. */
export interface MfaConfirmResult {
  readonly confirmed: true;
}

/** §5.3 `auth.mfa.useRecoveryCode` */
export interface RecoveryCodeResult {
  readonly remainingCodes: number;
}

/** §5.3 `auth.session.list` */
export interface SessionSummary {
  readonly id: string;
  readonly audience: 'STAFF' | 'CUSTOMER' | 'PLATFORM';
  readonly issuedAt: string;
  readonly lastSeenAt: string;
  readonly current: boolean;
}

/** §5.3 `rbac.role.list` */
export interface RolePermission {
  readonly key: string;
  readonly scope: ScopeType;
}

export type ScopeType = 'TENANT' | 'COMPANY' | 'BRANCH' | 'WAREHOUSE' | 'OWN_RECORD';

export interface RoleSummary {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly isTemplate: boolean;
  readonly permissions: readonly RolePermission[];
}

/** §5.3 `rbac.assignment.grant` */
export interface AssignmentGrantInput {
  readonly userId: string;
  readonly roleId: string;
  readonly scopeType: ScopeType;
  readonly companyId?: string;
  readonly branchId?: string;
  readonly warehouseId?: string;
}

/** §5.3 `membership.list` — bentuk `members[]` tidak dirinci kontrak. */
export interface MembershipSummary {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string;
  readonly status: 'INVITED' | 'ACTIVE' | 'SUSPENDED';
  readonly companyIds: readonly string[];
  readonly roles: readonly {
    readonly roleId: string;
    readonly roleName: string;
    readonly scopeType: ScopeType;
  }[];
}

/** §5.3 `membership.invite` */
export interface MembershipInviteInput {
  readonly email: string;
  readonly displayName: string;
  readonly companyIds: readonly string[];
  readonly roleId: string;
}

export interface MembershipInviteResult {
  readonly userId: string;
  readonly invitationSent: boolean;
}

/** §5.3 `auth.session.revoke` / `auth.logout` */
export interface OkResult {
  readonly ok: true;
}

/**
 * Daftar procedure yang dipakai layar R0-12. Dipakai untuk laporan
 * "endpoint hilang" dan untuk memastikan tidak ada pemanggilan di luar daftar.
 */
export const R0_12_PROCEDURES = {
  login: 'auth.login',
  mfaVerify: 'auth.mfa.verify',
  mfaEnroll: 'auth.mfa.enroll',
  mfaConfirm: 'auth.mfa.confirm',
  mfaUseRecoveryCode: 'auth.mfa.useRecoveryCode',
  logout: 'auth.logout',
  sessionList: 'auth.session.list',
  sessionRevoke: 'auth.session.revoke',
  contextMe: 'context.me',
  switchCompany: 'context.switchCompany',
  roleList: 'rbac.role.list',
  roleCreate: 'rbac.role.create',
  roleUpdate: 'rbac.role.update',
  assignmentGrant: 'rbac.assignment.grant',
  assignmentRevoke: 'rbac.assignment.revoke',
  membershipList: 'membership.list',
  membershipInvite: 'membership.invite',
} as const;
