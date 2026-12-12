/**
 * Klien HTTP tipis untuk Admin SPA.
 *
 * Aturan yang mengikat (agents/frontend.md, docs/contracts/r0/03-kontrak-trpc.md):
 * - Data hanya lewat tRPC/REST yang terdokumentasi. Tidak ada data contoh.
 * - `tenantId`/`companyId` TIDAK pernah dikirim sebagai input; konteks diambil
 *   server dari session (03-kontrak-trpc.md §1.1). Company aktif dikirim lewat
 *   header `X-Company-Id` sesuai §3.
 * - Tidak ada logika uang/stok di klien.
 * - Tidak ada PII maupun token di localStorage/sessionStorage.
 *
 * Bentuk error wire mengikuti `AppErrorShape` (03-kontrak-trpc.md §4):
 *   { code, message, correlationId, details? }
 */

/** Kode error R0 yang dipetakan ke perilaku klien (03-kontrak-trpc.md §4). */
export type ErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'BAD_REQUEST'
  | 'VALIDATION_FAILED'
  | 'MODULE_DISABLED'
  | 'TENANT_SUSPENDED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INVALID_STATE_TRANSITION'
  | 'POLICY_REVIEW_REQUIRED'
  | 'INTERNAL_ERROR'
  | 'RATE_LIMITED';

export interface AppErrorShape {
  readonly code: ErrorCode;
  readonly message: string;
  readonly correlationId: string;
  readonly details?: Record<string, unknown>;
}

/**
 * Hasil pemanggilan API. `unavailable` dipakai ketika endpoint belum ada di
 * server (404) — layar menampilkan "belum tersedia" yang jujur, bukan data
 * palsu. `denied` dipakai untuk 401/403.
 */
export type ApiResult<T> =
  | { readonly kind: 'ok'; readonly data: T }
  | { readonly kind: 'denied'; readonly error: AppErrorShape }
  | { readonly kind: 'unavailable'; readonly error: AppErrorShape }
  | { readonly kind: 'error'; readonly error: AppErrorShape };

/** Nama procedure tRPC R0 yang dipakai layar R0-12 (03-kontrak-trpc.md §5). */
export const PROCEDURES = {
  authLogin: 'auth.login',
  authMfaVerify: 'auth.mfa.verify',
  authMfaUseRecoveryCode: 'auth.mfa.useRecoveryCode',
  authLogout: 'auth.logout',
  contextMe: 'context.me',
  contextSwitchCompany: 'context.switchCompany',
  rbacRoleList: 'rbac.role.list',
  rbacAssignmentGrant: 'rbac.assignment.grant',
  rbacAssignmentRevoke: 'rbac.assignment.revoke',
  membershipList: 'membership.list',
  membershipInvite: 'membership.invite',
} as const;

export type ProcedureName = (typeof PROCEDURES)[keyof typeof PROCEDURES];

const TRPC_ENDPOINT = '/api/trpc';

function correlationId(): string {
  // Hanya untuk korelasi tampilan; server tetap mengirim correlationId sendiri.
  return `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function toAppError(status: number, body: unknown): AppErrorShape {
  if (typeof body === 'object' && body !== null && 'code' in body && 'message' in body) {
    const shape = body as Partial<AppErrorShape>;
    return {
      code: (shape.code ?? 'INTERNAL_ERROR') as ErrorCode,
      message: typeof shape.message === 'string' ? shape.message : 'Terjadi kesalahan.',
      correlationId: typeof shape.correlationId === 'string' ? shape.correlationId : correlationId(),
      ...(shape.details === undefined ? {} : { details: shape.details }),
    };
  }

  if (status === 401) {
    return { code: 'UNAUTHORIZED', message: 'Sesi tidak ada atau sudah berakhir.', correlationId: correlationId() };
  }
  if (status === 403) {
    return { code: 'FORBIDDEN', message: 'Anda tidak berhak mengakses ini.', correlationId: correlationId() };
  }
  if (status === 404) {
    return { code: 'NOT_FOUND', message: 'Endpoint belum tersedia di server.', correlationId: correlationId() };
  }
  return {
    code: 'INTERNAL_ERROR',
    message: 'Terjadi kesalahan saat menghubungi server.',
    correlationId: correlationId(),
  };
}

/**
 * Panggil satu procedure tRPC. `companyId` (bila ada) dikirim sebagai header
 * `X-Company-Id`, bukan sebagai field input.
 */
export async function callProcedure<T>(
  procedure: ProcedureName,
  input: Record<string, unknown> = {},
  companyId?: string,
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (companyId !== undefined && companyId !== '') {
    headers['X-Company-Id'] = companyId;
  }

  let response: Response;
  try {
    response = await fetch(`${TRPC_ENDPOINT}/${procedure}`, {
      method: 'POST',
      headers,
      credentials: 'include',
      body: JSON.stringify(input),
    });
  } catch {
    return {
      kind: 'error',
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Tidak dapat menghubungi server. Periksa koneksi lalu coba lagi.',
        correlationId: correlationId(),
      },
    };
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (response.ok) {
    return { kind: 'ok', data: body as T };
  }

  const error = toAppError(response.status, body);
  if (response.status === 401 || response.status === 403) {
    return { kind: 'denied', error };
  }
  if (response.status === 404) {
    return { kind: 'unavailable', error };
  }
  return { kind: 'error', error };
}
