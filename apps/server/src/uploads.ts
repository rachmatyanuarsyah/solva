/**
 * Route `POST /uploads/payment-proof` — kontrak R1a `10` §4.1 (S5a), ADR-0047.
 *
 * Dipanggil server `apps/storefront` (header `X-Order-Token`, `Idempotency-Key`), body byte
 * file mentah. Urutan: batas laju per IP → host → token (read-only, 404 seragam) → batas laju
 * per order → body streaming ≤ 5 MiB → domain (validasi isi, simpan, transaksi).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  PROOF_MAX_BYTES,
  enforceRateLimit,
  resolveStorefrontHost,
  uploadGuestProof,
} from '@solva/domain';
import { AppError } from '@solva/shared';
import { clientAddress } from './trpc/client-ip.js';
import type { ServerDeps } from './trpc/context.js';

export const PROOF_UPLOAD_PATH = '/uploads/payment-proof';

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...headers,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendError(res: ServerResponse, error: AppError): void {
  const retry = error.details?.['retryAfterSeconds'];
  sendJson(
    res,
    error.httpStatus,
    {
      error: {
        code: error.code,
        message: error.message,
        correlationId: error.correlationId,
        details: error.details ?? {},
      },
    },
    typeof retry === 'number' ? { 'retry-after': String(retry) } : {},
  );
}

/** Baca body dengan batas; berhenti dan tolak begitu melewati `limit`. */
export function readLimitedBody(req: IncomingMessage, limit: number, cid: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      // Sisa body tidak dibaca: koneksi ditutup setelah respons (lihat closeAfterResponse).
      reject(tooLarge(cid));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        req.pause();
        reject(tooLarge(cid));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', (e) => {
      if (!done) {
        done = true;
        reject(e);
      }
    });
  });
}

/**
 * Body belum habis dibaca (ditolak lebih awal atau melebihi batas): kirim `connection: close`
 * dan hancurkan socket setelah respons terkirim, alih-alih menguras body penyerang.
 */
export function closeAfterResponse(req: IncomingMessage, res: ServerResponse): void {
  if (req.complete) return;
  res.shouldKeepAlive = false;
  if (!res.headersSent) res.setHeader('connection', 'close');
  res.once('finish', () => req.destroy());
  res.once('close', () => req.destroy());
}

function tooLarge(cid: string): AppError {
  return new AppError('VALIDATION_FAILED', 'Ukuran file maksimal 5 MiB', cid, {
    reason: 'FILE_SIZE',
  });
}

export async function handleProofUpload(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
  correlationId: string,
): Promise<void> {
  try {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      throw new AppError('BAD_REQUEST', 'Gunakan POST', correlationId);
    }
    const limiter = deps.authDeps.rateLimiter;
    enforceRateLimit(
      limiter,
      'storefront.upload.ip',
      clientAddress(req, deps.trustedProxies),
      correlationId,
    );
    const resolved = await resolveStorefrontHost(deps.appPool, req.headers.host);
    if (resolved.kind === 'NOT_FOUND') {
      throw new AppError('NOT_FOUND', 'Halaman tidak ditemukan', correlationId);
    }
    if (resolved.kind === 'SUSPENDED') {
      throw new AppError('TENANT_SUSPENDED', 'Toko sedang tidak tersedia', correlationId);
    }
    const result = await uploadGuestProof(
      { pool: deps.appPool, site: resolved.site, correlationId, store: deps.objectStore },
      {
        orderToken: req.headers['x-order-token'],
        idempotencyKey: req.headers['idempotency-key'],
        beforeBody: (orderId) =>
          enforceRateLimit(limiter, 'storefront.upload.order', orderId, correlationId),
        readBody: () => readLimitedBody(req, PROOF_MAX_BYTES, correlationId),
      },
    );
    sendJson(res, 200, result);
  } catch (error) {
    closeAfterResponse(req, res);
    if (error instanceof AppError) {
      sendError(res, error);
      return;
    }
    process.stderr.write(
      `${JSON.stringify({ level: 'error', msg: 'upload.payment_proof', correlationId, error: error instanceof Error ? error.message : String(error) })}\n`,
    );
    sendError(res, new AppError('INTERNAL_ERROR', 'Terjadi kesalahan', correlationId));
  }
}
