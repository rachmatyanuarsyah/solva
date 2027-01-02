/**
 * Unggahan staf: bukti transfer (kontrak R1a `10` §7.3 dan `12` §3, ADR-0048) dan CSV saldo awal
 * (`14` §8).
 *
 * `POST /api/uploads/payment-proof` dengan body byte file mentah (bukan tRPC), header
 * `X-Order-Id` dan `Idempotency-Key`; session lewat cookie, company dari session aktif. Server
 * mewajibkan `Origin` = host admin, yang dipenuhi `fetch` same-origin dari browser.
 */
import { ApiError, isWireErrorCode } from './errors.js';

export interface ProofUploadResult {
  readonly proofId: string;
  readonly paymentStatus: string;
}

export async function uploadPaymentProof(
  orderId: string,
  file: Blob,
  idempotencyKey: string,
): Promise<ProofUploadResult> {
  const r = await postFile(
    '/api/uploads/payment-proof',
    { 'x-order-id': orderId },
    file,
    idempotencyKey,
  );
  if (typeof r['proofId'] !== 'string' || typeof r['paymentStatus'] !== 'string') throw malformed();
  return { proofId: r['proofId'], paymentStatus: r['paymentStatus'] };
}

/** Bukti transfer refund (kontrak R1a `12` §3): header `X-Refund-Id`, aturan lain sama. */
export async function uploadRefundProof(
  refundId: string,
  file: Blob,
  idempotencyKey: string,
): Promise<{ readonly proofId: string }> {
  const r = await postFile(
    '/api/uploads/refund-proof',
    { 'x-refund-id': refundId },
    file,
    idempotencyKey,
  );
  if (typeof r['proofId'] !== 'string') throw malformed();
  return { proofId: r['proofId'] };
}

/** Gambar produk atau konten (kontrak R1a `20` §2.1): header `X-Media-Purpose`. */
async function uploadImage(
  purpose: 'PRODUCT' | 'CONTENT',
  file: Blob,
  idempotencyKey: string,
): Promise<{ readonly mediaAssetId: string }> {
  const r = await postFile(
    '/api/uploads/media',
    { 'x-media-purpose': purpose },
    file,
    idempotencyKey,
  );
  if (typeof r['mediaAssetId'] !== 'string') throw malformed();
  return { mediaAssetId: r['mediaAssetId'] };
}

export const uploadProductImage = (file: Blob, idempotencyKey: string) =>
  uploadImage('PRODUCT', file, idempotencyKey);

export const uploadContentImage = (file: Blob, idempotencyKey: string) =>
  uploadImage('CONTENT', file, idempotencyKey);

/** CSV satu jenis baris saldo awal (kontrak R1a `14` §8): mengganti semua baris jenis itu. */
export async function uploadOpeningLines(
  target: {
    readonly openingBalanceId: string;
    readonly lineType: string;
    readonly expectedUpdatedAt: string;
  },
  file: Blob,
  idempotencyKey: string,
): Promise<{ readonly updatedAt: string; readonly lineCount: number }> {
  const r = await postFile(
    '/api/uploads/opening-balance',
    {
      'x-opening-balance-id': target.openingBalanceId,
      'x-line-type': target.lineType,
      'x-expected-updated-at': target.expectedUpdatedAt,
    },
    file,
    idempotencyKey,
    '1 MB',
  );
  if (typeof r['updatedAt'] !== 'string' || typeof r['lineCount'] !== 'number') throw malformed();
  return { updatedAt: r['updatedAt'], lineCount: r['lineCount'] };
}

function malformed(): ApiError {
  return new ApiError({
    code: 'MALFORMED_RESPONSE',
    message: 'Server membalas dengan bentuk yang tidak dikenal.',
    correlationId: 'tidak-ada',
  });
}

async function postFile(
  path: string,
  headers: Readonly<Record<string, string>>,
  file: Blob,
  idempotencyKey: string,
  maxSize = '5 MB',
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST',
      headers: {
        'content-type': file.type === '' ? 'application/octet-stream' : file.type,
        ...headers,
        'idempotency-key': idempotencyKey,
      },
      body: file,
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError({
      code: 'NETWORK_ERROR',
      message: 'Tidak dapat menghubungi server. Periksa koneksi lalu coba lagi.',
      correlationId: 'tidak-ada',
    });
  }
  let parsed: unknown = null;
  try {
    parsed = (await response.json()) as unknown;
  } catch {
    parsed = null;
  }
  if (response.ok) {
    if (typeof parsed === 'object' && parsed !== null) return parsed as Record<string, unknown>;
    throw malformed();
  }
  const err = (parsed as { error?: Record<string, unknown> } | null)?.error;
  const retry = Number.parseInt(response.headers.get('retry-after') ?? '', 10);
  if (err !== undefined && isWireErrorCode(err['code'])) {
    const details = err['details'];
    throw new ApiError(
      {
        code: err['code'],
        message:
          typeof err['message'] === 'string' && err['message'] !== ''
            ? err['message']
            : 'Permintaan ditolak server.',
        correlationId:
          typeof err['correlationId'] === 'string' ? err['correlationId'] : 'tidak-ada',
        ...(typeof details === 'object' && details !== null
          ? { details: details as Record<string, unknown> }
          : {}),
      },
      Number.isFinite(retry) && retry >= 0 ? retry : undefined,
    );
  }
  if (response.status === 404 || response.status === 405) {
    throw new ApiError({
      code: 'ENDPOINT_UNAVAILABLE',
      message: `Unggahan belum tersedia di server (HTTP ${String(response.status)}).`,
      correlationId: 'tidak-ada',
    });
  }
  throw new ApiError({
    code: response.status === 413 ? 'VALIDATION_FAILED' : 'INTERNAL_ERROR',
    message:
      response.status === 413
        ? `Ukuran file maksimal ${maxSize}.`
        : `Server gagal memproses unggahan (HTTP ${String(response.status)}). Coba lagi.`,
    correlationId: 'tidak-ada',
  });
}
