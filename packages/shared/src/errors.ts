/**
 * Kode error kontrak R0 — `docs/contracts/r0/03-kontrak-trpc.md` §4.
 *
 * Daftar ini adalah sumber kebenaran tunggal untuk kode error di kode aplikasi.
 * Ia memuat 30 kode: 28 dari 10.3 + `INTERNAL_ERROR` + `RATE_LIMITED` (ADR-0033).
 *
 * Aturan yang mengikat:
 *  - `INTERNAL_ERROR` TIDAK PERNAH membawa stack trace di `details` (ADR-0033).
 *  - `details` dilarang memuat nama tabel, SQL, ID tenant lain, payload provider.
 *  - `RATE_LIMITED` wajib membawa `retryAfterSeconds` supaya klien bisa menunggu.
 *  - `UNAUTHORIZED` untuk login gagal SERAGAM: tidak membedakan "email tidak ada"
 *    dari "password salah" (DoR §7, M2).
 */
export const ERROR_CODES = [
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

export type ErrorCode = (typeof ERROR_CODES)[number];

/** Pemetaan kode → HTTP, persis seperti tabel §4 kontrak tRPC. */
export const ERROR_HTTP_STATUS: Readonly<Record<ErrorCode, number>> = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  BAD_REQUEST: 400,
  VALIDATION_FAILED: 422,
  MODULE_DISABLED: 409,
  ENTITLEMENT_LIMIT_REACHED: 409,
  TENANT_SUSPENDED: 403,
  INTEGRATION_NOT_CONFIGURED: 409,
  PROVIDER_UNAVAILABLE: 503,
  IDEMPOTENCY_CONFLICT: 409,
  INSUFFICIENT_STOCK: 409,
  PERIOD_CLOSED: 409,
  ACCOUNT_MAPPING_MISSING: 409,
  CONTROL_ACCOUNT_LOCKED: 409,
  INVALID_STATE_TRANSITION: 409,
  OVER_RECEIPT: 409,
  REVERSAL_NOT_ALLOWED: 409,
  CONCURRENCY_RETRY_EXHAUSTED: 503,
  PRICE_CHANGED: 409,
  POLICY_REVIEW_REQUIRED: 409,
  POLICY_APPROVAL_REQUIRED: 409,
  UNPAID_ORDER_LIMIT_REACHED: 409,
  QTY_LIMIT_EXCEEDED: 409,
  OPENING_BALANCE_NOT_ALLOWED: 409,
  TAX_ACTIVATION_INCOMPLETE: 409,
  PROOF_REQUIRED: 409,
  INTERNAL_ERROR: 500,
  RATE_LIMITED: 429,
};

/** Bentuk error wire — satu bentuk untuk semua kode (§4). */
export interface AppErrorShape {
  readonly code: ErrorCode;
  readonly message: string;
  readonly correlationId: string;
  readonly details?: Record<string, unknown>;
}

/**
 * Error aplikasi. `details` hanya boleh berisi field-level untuk
 * `VALIDATION_FAILED` (`{ fieldErrors: { [path]: string[] } }`) atau penanda
 * aman seperti `reason`/`retryAfterSeconds`.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly correlationId: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    correlationId: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.correlationId = correlationId;
    this.details = details;
  }

  get httpStatus(): number {
    return ERROR_HTTP_STATUS[this.code];
  }

  toShape(): AppErrorShape {
    const shape: {
      code: ErrorCode;
      message: string;
      correlationId: string;
      details?: Record<string, unknown>;
    } = {
      code: this.code,
      message: this.message,
      correlationId: this.correlationId,
    };
    if (this.details !== undefined) {
      shape.details = this.details;
    }
    return shape;
  }
}

/**
 * Login gagal — SERAGAM. Pemanggil tidak boleh membedakan "email tidak ada"
 * dari "password salah": satu pesan, satu kode (DoR §7, M2).
 */
export function unauthorized(
  correlationId: string,
  message = 'Email atau kata sandi salah',
): AppError {
  return new AppError('UNAUTHORIZED', message, correlationId);
}

export function forbidden(correlationId: string, message = 'Tidak berhak'): AppError {
  return new AppError('FORBIDDEN', message, correlationId);
}

/**
 * Rate limit (ADR-0033). `retryAfterSeconds` wajib: tanpa itu klien mencoba
 * lagi segera dan memperparah limit.
 */
export function rateLimited(correlationId: string, retryAfterSeconds: number): AppError {
  return new AppError('RATE_LIMITED', 'Terlalu banyak percobaan, coba lagi nanti', correlationId, {
    retryAfterSeconds,
  });
}

export function validationFailed(
  correlationId: string,
  fieldErrors: Record<string, string[]>,
  message = 'Input tidak lolos validasi',
): AppError {
  return new AppError('VALIDATION_FAILED', message, correlationId, { fieldErrors });
}

/**
 * Catch-all (ADR-0033). Stack trace TIDAK masuk `details` — ia masuk log server.
 */
export function internalError(correlationId: string): AppError {
  return new AppError('INTERNAL_ERROR', 'Terjadi kesalahan', correlationId);
}

export function idempotencyConflict(correlationId: string): AppError {
  return new AppError(
    'IDEMPOTENCY_CONFLICT',
    'Idempotency key yang sama dipakai dengan payload berbeda',
    correlationId,
  );
}

export function conflict(correlationId: string, message: string): AppError {
  return new AppError('CONFLICT', message, correlationId);
}

export function moduleDisabled(correlationId: string, moduleKey: string): AppError {
  return new AppError('MODULE_DISABLED', `Modul ${moduleKey} tidak aktif`, correlationId);
}
