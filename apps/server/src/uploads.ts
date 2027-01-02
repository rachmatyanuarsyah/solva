/**
 * Route `POST /uploads/payment-proof` — kontrak R1a `10` §4.1 (S5a), ADR-0047.
 *
 * Dipanggil server `apps/storefront` (header `X-Order-Token`, `Idempotency-Key`), body byte
 * file mentah. Urutan: batas laju per IP → host → token (read-only, 404 seragam) → batas laju
 * per order → body streaming ≤ 5 MiB → domain (validasi isi, simpan, transaksi).
 *
 * Varian staf (S5c, `10` §7.3): header `X-Order-Id` + session admin + `X-Company-Id`. Origin
 * wajib sama dengan host request (admin dan API satu origin, deploy/Caddyfile): body mentah tidak
 * dilindungi pemeriksaan `application/json` tRPC. Batas laju `admin.upload.user` per pengguna
 * (ADR-0048); bucket storefront ADR-0047 tidak berlaku.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  OPENING_CSV_MAX_BYTES,
  MEDIA_MAX_BYTES,
  PROOF_MAX_BYTES,
  enforceRateLimit,
  importOpeningLines,
  requireCompanyScope,
  requirePermission,
  resolveStorefrontHost,
  resolveCustomerSession,
  uploadAccountProof,
  uploadGuestProof,
  uploadMedia,
  uploadRefundProof,
  uploadStaffProof,
} from '@solva/domain';
import type { OpeningLineType } from '@solva/domain';
import { AppError } from '@solva/shared';
import { clientAddress } from './trpc/client-ip.js';
import { resolveRequestContext, type ServerDeps } from './trpc/context.js';

export const PROOF_UPLOAD_PATH = '/uploads/payment-proof';
export const REFUND_PROOF_UPLOAD_PATH = '/uploads/refund-proof';
export const OPENING_BALANCE_UPLOAD_PATH = '/uploads/opening-balance';
export const MEDIA_UPLOAD_PATH = '/uploads/media';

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
      reject(tooLarge(cid, limit));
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
        reject(tooLarge(cid, limit));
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

function tooLarge(cid: string, limit: number): AppError {
  const size = limit === PROOF_MAX_BYTES ? '5 MiB' : `${String(limit / 1_000_000)} MB`;
  return new AppError('VALIDATION_FAILED', `Ukuran file maksimal ${size}`, cid, {
    reason: 'FILE_SIZE',
  });
}

/** Origin wajib ada dan sama host-nya dengan `Host` request (CSRF, `10` §7.3). */
export function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (typeof origin !== 'string' || typeof host !== 'string' || host === '') return false;
  try {
    const url = new URL(origin);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') && url.host === host.toLowerCase()
    );
  } catch {
    return false;
  }
}

function sendFailure(
  req: IncomingMessage,
  res: ServerResponse,
  error: unknown,
  msg: string,
  correlationId: string,
): void {
  closeAfterResponse(req, res);
  if (error instanceof AppError) {
    sendError(res, error);
    return;
  }
  process.stderr.write(
    `${JSON.stringify({ level: 'error', msg, correlationId, error: error instanceof Error ? error.message : String(error) })}\n`,
  );
  sendError(res, new AppError('INTERNAL_ERROR', 'Terjadi kesalahan', correlationId));
}

async function handleStaffUpload(
  req: IncomingMessage,
  res: ServerResponse,
  deps: ServerDeps,
  correlationId: string,
): Promise<void> {
  if (!sameOrigin(req)) {
    throw new AppError('FORBIDDEN', 'Origin tidak diizinkan', correlationId);
  }
  const request = await resolveRequestContext({ req, res, correlationId, deps }, 'company');
  const limiter = deps.authDeps.rateLimiter;
  const result = await uploadStaffProof(
    { pool: deps.appPool, ctx: request, store: deps.objectStore },
    {
      orderId: req.headers['x-order-id'],
      idempotencyKey: req.headers['idempotency-key'],
      beforeLookup: (userId) =>
        enforceRateLimit(limiter, 'admin.upload.user', userId, correlationId),
      readBody: () => readLimitedBody(req, PROOF_MAX_BYTES, correlationId),
    },
  );
  sendJson(res, 200, result);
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
    const hasToken = req.headers['x-order-token'] !== undefined;
    const hasOrderId = req.headers['x-order-id'] !== undefined;
    // Customer yang masuk (`18` §8): sesi + nomor order. Header `Authorization` milik admin
    // tidak dipakai di jalur ini, jadi keduanya hanya dihitung bila ada nomor order.
    const hasAccount = req.headers['x-order-number'] !== undefined;
    if ([hasToken, hasOrderId, hasAccount].filter(Boolean).length !== 1) {
      throw new AppError(
        'BAD_REQUEST',
        'Kirim tepat satu dari X-Order-Token, X-Order-Number, atau X-Order-Id',
        correlationId,
      );
    }
    if (hasOrderId) {
      await handleStaffUpload(req, res, deps, correlationId);
      return;
    }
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
    const call = {
      pool: deps.appPool,
      site: resolved.site,
      correlationId,
      store: deps.objectStore,
    };
    const upload = {
      idempotencyKey: req.headers['idempotency-key'],
      beforeBody: (orderId: string) =>
        enforceRateLimit(limiter, 'storefront.upload.order', orderId, correlationId),
      readBody: () => readLimitedBody(req, PROOF_MAX_BYTES, correlationId),
    };
    let result;
    if (hasAccount) {
      const bearer = /^bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
      if (bearer === undefined) {
        throw new AppError('UNAUTHORIZED', 'Silakan masuk kembali', correlationId);
      }
      const session = await resolveCustomerSession(call, bearer);
      result = await uploadAccountProof(call, session, {
        ...upload,
        orderNumber: req.headers['x-order-number'],
      });
    } else {
      result = await uploadGuestProof(call, {
        ...upload,
        orderToken: req.headers['x-order-token'],
      });
    }
    sendJson(res, 200, result);
  } catch (error) {
    sendFailure(req, res, error, 'upload.payment_proof', correlationId);
  }
}

/**
 * `POST /uploads/refund-proof` — bukti transfer refund oleh staf (kontrak R1a `12` §3): session,
 * `X-Company-Id`, `X-Refund-Id`, `Idempotency-Key`. Origin, batas laju, dan pembacaan body sama
 * dengan varian staf bukti pembayaran (bucket `admin.upload.user` dipakai bersama).
 */
export async function handleRefundProofUpload(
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
    if (!sameOrigin(req)) {
      throw new AppError('FORBIDDEN', 'Origin tidak diizinkan', correlationId);
    }
    const request = await resolveRequestContext({ req, res, correlationId, deps }, 'company');
    const result = await uploadRefundProof(
      { pool: deps.appPool, ctx: request, store: deps.objectStore },
      {
        refundId: req.headers['x-refund-id'],
        idempotencyKey: req.headers['idempotency-key'],
        beforeLookup: (userId) =>
          enforceRateLimit(deps.authDeps.rateLimiter, 'admin.upload.user', userId, correlationId),
        readBody: () => readLimitedBody(req, PROOF_MAX_BYTES, correlationId),
      },
    );
    sendJson(res, 200, result);
  } catch (error) {
    sendFailure(req, res, error, 'upload.refund_proof', correlationId);
  }
}

const header = (req: IncomingMessage, name: string): string => {
  const value = req.headers[name];
  return typeof value === 'string' ? value : '';
};

/**
 * `POST /uploads/opening-balance` — CSV satu jenis baris saldo awal (kontrak R1a `14` §8): session,
 * `X-Company-Id`, `X-Opening-Balance-Id`, `X-Line-Type`, `X-Expected-Updated-At`,
 * `Idempotency-Key`. Izin diperiksa sebelum body dibaca.
 */
export async function handleOpeningBalanceUpload(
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
    if (!sameOrigin(req)) {
      throw new AppError('FORBIDDEN', 'Origin tidak diizinkan', correlationId);
    }
    const request = await resolveRequestContext({ req, res, correlationId, deps }, 'company');
    const { userId } = requireCompanyScope(request);
    requirePermission(request, 'accounting.openingBalance.import');
    enforceRateLimit(deps.authDeps.rateLimiter, 'admin.upload.user', userId, correlationId);
    const body = await readLimitedBody(req, OPENING_CSV_MAX_BYTES, correlationId);
    const result = await importOpeningLines(
      { pool: deps.appPool, ctx: request },
      {
        openingBalanceId: header(req, 'x-opening-balance-id'),
        lineType: header(req, 'x-line-type') as OpeningLineType,
        expectedUpdatedAt: header(req, 'x-expected-updated-at'),
        idempotencyKey: header(req, 'idempotency-key'),
        content: body.toString('utf8'),
      },
    );
    sendJson(res, 200, result);
  } catch (error) {
    sendFailure(req, res, error, 'upload.opening_balance', correlationId);
  }
}

/**
 * `POST /uploads/media` — gambar produk atau konten (kontrak R1a `20` §2.1): session, Origin,
 * `X-Company-Id`, `X-Media-Purpose`, `Idempotency-Key`. Izin diperiksa sebelum body dibaca.
 */
export async function handleMediaUpload(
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
    if (!sameOrigin(req)) {
      throw new AppError('FORBIDDEN', 'Origin tidak diizinkan', correlationId);
    }
    const request = await resolveRequestContext({ req, res, correlationId, deps }, 'company');
    const result = await uploadMedia(
      { pool: deps.appPool, ctx: request, store: deps.objectStore },
      {
        purpose: header(req, 'x-media-purpose'),
        idempotencyKey: req.headers['idempotency-key'],
        beforeRead: (userId) =>
          enforceRateLimit(
            deps.authDeps.rateLimiter,
            'admin.upload.media.user',
            userId,
            correlationId,
          ),
        readBody: () => readLimitedBody(req, MEDIA_MAX_BYTES, correlationId),
      },
    );
    sendJson(res, 200, result);
  } catch (error) {
    sendFailure(req, res, error, 'upload.media', correlationId);
  }
}
