/**
 * Klien tRPC minimal untuk Admin SPA.
 *
 * Bentuk wire mengikuti tRPC v10 `httpLink`:
 *   POST /api/trpc/<procedure>
 *   body: { "json": <input> }
 *   sukses: { "result": { "data": { "json": <output> } } }
 *   gagal : { "error": { "json": { "code", "message", "data": { "correlationId", ... } } } }
 *
 * Vite mem-proxy `/api` ke server dan membuang prefiks `/api`
 * (`apps/web/vite.config.ts`), jadi jalur akhirnya `/trpc/<procedure>`.
 *
 * ATURAN: klien ini tidak pernah mengarang data. Bila server belum punya
 * router tRPC (R0-09/R0-10 belum mendarat), respons 404 tanpa bentuk tRPC
 * dipetakan ke `ENDPOINT_UNAVAILABLE` supaya layar bisa menampilkan
 * "belum tersedia" secara jujur.
 */
import { ApiError, isWireErrorCode } from './errors.js';

const TRPC_BASE = '/api/trpc';

let mfaHeldListener: (() => void) | null = null;

/** Dipanggil saat server menahan sesi karena MFA wajib, mis. role baru diberikan (ADR-0049 §5). */
export function onMfaHeld(listener: (() => void) | null): void {
  mfaHeldListener = listener;
}

export interface CallOptions {
  readonly signal?: AbortSignal;
  /**
   * Untuk mutation yang menyentuh uang/stok/jurnal/status dokumen (§1.4).
   * Disisipkan ke input karena kontrak menaruhnya di payload, bukan header.
   */
  readonly idempotencyKey?: string;
}

interface TrpcSuccessBody {
  readonly result?: { readonly data?: { readonly json?: unknown } };
}

interface TrpcErrorBody {
  readonly error?: {
    readonly json?: {
      readonly code?: unknown;
      readonly message?: unknown;
      readonly data?: unknown;
    };
  };
}

function correlationIdFrom(data: unknown): string {
  if (typeof data === 'object' && data !== null) {
    const value = (data as Record<string, unknown>)['correlationId'];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return 'tidak-ada';
}

function retryAfterFrom(response: Response): number | undefined {
  const raw = response.headers.get('retry-after');
  if (raw === null) {
    return undefined;
  }
  const seconds = Number.parseInt(raw, 10);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

function withIdempotencyKey(input: unknown, key: string | undefined): unknown {
  if (key === undefined) {
    return input;
  }
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    return { ...(input as Record<string, unknown>), idempotencyKey: key };
  }
  return { idempotencyKey: key };
}

/**
 * Panggil satu procedure. Melempar `ApiError` untuk semua kegagalan supaya
 * pemanggil hanya punya satu bentuk error untuk ditangani.
 */
export async function callProcedure<TResult>(
  path: string,
  input: unknown = {},
  options: CallOptions = {},
): Promise<TResult> {
  const body = JSON.stringify({ json: withIdempotencyKey(input, options.idempotencyKey) });

  let response: Response;
  try {
    response = await fetch(`${TRPC_BASE}/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      credentials: 'same-origin',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error;
    }
    throw new ApiError({
      code: 'NETWORK_ERROR',
      message: 'Tidak dapat menghubungi server. Periksa koneksi lalu coba lagi.',
      correlationId: 'tidak-ada',
    });
  }

  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = null;
    }
  }

  if (response.ok) {
    const success = parsed as TrpcSuccessBody | null;
    const data = success?.result?.data;
    if (data === undefined || !('json' in data)) {
      throw new ApiError({
        code: 'MALFORMED_RESPONSE',
        message: 'Server membalas dengan bentuk yang tidak dikenal.',
        correlationId: 'tidak-ada',
      });
    }
    return data.json as TResult;
  }

  const failure = parsed as TrpcErrorBody | null;
  const wire = failure?.error?.json;

  if (wire !== undefined && isWireErrorCode(wire.code)) {
    const message =
      typeof wire.message === 'string' && wire.message.length > 0
        ? wire.message
        : 'Permintaan ditolak server.';
    // Server menaruh rincian error (mis. `fieldErrors`) di `data.details`,
    // bersebelahan dengan `correlationId` (apps/server/src/trpc/trpc.ts).
    const data =
      typeof wire.data === 'object' && wire.data !== null
        ? (wire.data as Record<string, unknown>)
        : undefined;
    const inner = data?.['details'];
    const details =
      typeof inner === 'object' && inner !== null ? (inner as Record<string, unknown>) : data;
    const reason = details?.['reason'];
    if (reason === 'MFA_ENROLLMENT_REQUIRED' || reason === 'MFA_VERIFICATION_REQUIRED')
      mfaHeldListener?.();
    throw new ApiError(
      {
        code: wire.code,
        message,
        correlationId: correlationIdFrom(wire.data),
        ...(details === undefined ? {} : { details }),
      },
      retryAfterFrom(response),
    );
  }

  // Tidak ada bentuk error tRPC sama sekali = server ini belum punya router
  // tRPC (R0-09/R0-10 belum mendarat), atau proxy meneruskan ke rute lain.
  // Keduanya berarti "endpoint belum tersedia", bukan "permintaan ditolak".
  // Menyebutnya INTERNAL_ERROR akan menyalahkan server untuk hal yang bukan
  // kesalahannya, dan menyembunyikan fakta bahwa layar belum punya data.
  throw new ApiError({
    code: 'ENDPOINT_UNAVAILABLE',
    message: `Endpoint ${path} belum tersedia di server (HTTP ${String(response.status)}, bukan balasan tRPC).`,
    correlationId: 'tidak-ada',
  });
}
