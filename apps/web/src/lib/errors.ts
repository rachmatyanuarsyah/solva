/**
 * Kode error wire sesuai `docs/contracts/r0/03-kontrak-trpc.md` §4.
 *
 * Daftar ini adalah salinan kontrak, bukan karangan: setiap kode di sini punya
 * baris di tabel §4 beserta perilaku klien yang diwajibkan. Menambah kode baru
 * berarti mengubah kontrak lebih dulu.
 */
export const WIRE_ERROR_CODES = [
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'BAD_REQUEST',
  'VALIDATION_FAILED',
  'MODULE_DISABLED',
  'ENTITLEMENT_LIMIT_REACHED',
  'TENANT_SUSPENDED',
  'INTEGRATION_NOT_CONFIGURED',
  'PROVIDER_UNAVAILABLE',
  'IDEMPOTENCY_CONFLICT',
  'INSUFFICIENT_STOCK',
  'PERIOD_CLOSED',
  'ACCOUNT_MAPPING_MISSING',
  'CONTROL_ACCOUNT_LOCKED',
  'INVALID_STATE_TRANSITION',
  'OVER_RECEIPT',
  'REVERSAL_NOT_ALLOWED',
  'CONCURRENCY_RETRY_EXHAUSTED',
  'PRICE_CHANGED',
  'POLICY_REVIEW_REQUIRED',
  'POLICY_APPROVAL_REQUIRED',
  'UNPAID_ORDER_LIMIT_REACHED',
  'QTY_LIMIT_EXCEEDED',
  'OPENING_BALANCE_NOT_ALLOWED',
  'TAX_ACTIVATION_INCOMPLETE',
  'PROOF_REQUIRED',
  'INTERNAL_ERROR',
  'RATE_LIMITED',
] as const;

export type WireErrorCode = (typeof WIRE_ERROR_CODES)[number];

/**
 * Kode yang HANYA ada di klien. Ini bukan kode wire dan tidak boleh dikirim ke
 * server. Dipakai supaya UI bisa membedakan "server menolak" dari "endpoint
 * belum ada" — dua hal yang butuh tampilan berbeda.
 */
export type ClientErrorCode = 'ENDPOINT_UNAVAILABLE' | 'NETWORK_ERROR' | 'MALFORMED_RESPONSE';

export type ErrorCode = WireErrorCode | ClientErrorCode;

const WIRE_CODE_SET: ReadonlySet<string> = new Set<string>(WIRE_ERROR_CODES);

export function isWireErrorCode(value: unknown): value is WireErrorCode {
  return typeof value === 'string' && WIRE_CODE_SET.has(value);
}

/** Bentuk error wire: satu bentuk untuk semua kode (§4). */
export interface AppErrorShape {
  readonly code: ErrorCode;
  readonly message: string;
  readonly correlationId: string;
  readonly details?: Record<string, unknown>;
}

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly correlationId: string;
  readonly details: Record<string, unknown> | undefined;
  /** Dari header `Retry-After`, hanya untuk `RATE_LIMITED`. */
  readonly retryAfterSeconds: number | undefined;

  constructor(shape: AppErrorShape, retryAfterSeconds?: number) {
    super(shape.message);
    this.name = 'ApiError';
    this.code = shape.code;
    this.correlationId = shape.correlationId;
    this.details = shape.details;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError;
}

/**
 * Pesan yang aman ditampilkan. Server sudah mengirim pesan berbahasa Indonesia
 * yang aman (§4), jadi pesan server dipakai apa adanya; hanya kegagalan klien
 * yang perlu teks sendiri.
 */
export function describeError(error: unknown): string {
  if (isApiError(error)) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return 'Terjadi kesalahan yang tidak dikenal.';
}

/** `details.fieldErrors` untuk `VALIDATION_FAILED` (§4). */
export function fieldErrorsOf(error: unknown): Record<string, string[]> {
  if (!isApiError(error) || error.code !== 'VALIDATION_FAILED') {
    return {};
  }
  const raw = error.details?.['fieldErrors'];
  if (typeof raw !== 'object' || raw === null) {
    return {};
  }
  const result: Record<string, string[]> = {};
  for (const [field, messages] of Object.entries(raw as Record<string, unknown>)) {
    if (Array.isArray(messages)) {
      result[field] = messages.filter((item): item is string => typeof item === 'string');
    }
  }
  return result;
}

/** Kode yang berarti "kamu tidak berhak" — layar menampilkan state tanpa izin. */
export function isPermissionError(error: unknown): boolean {
  return isApiError(error) && (error.code === 'FORBIDDEN' || error.code === 'TENANT_SUSPENDED');
}

/** Kode yang berarti "endpoint ini belum ada di server". */
export function isUnavailableError(error: unknown): boolean {
  return isApiError(error) && error.code === 'ENDPOINT_UNAVAILABLE';
}
