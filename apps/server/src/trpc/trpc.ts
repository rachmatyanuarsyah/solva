/**
 * Inisialisasi tRPC + enam jenis procedure — kontrak R0 `03` §2 (ADR-006).
 *
 * Bentuk wire mengikuti klien `apps/web/src/lib/trpc.ts`:
 *   - transformer superjson → body `{ json }`, hasil `{ result: { data: { json } } }`;
 *   - error `{ error: { json: { code, message, data: { correlationId, details? } } } }`
 *     dengan `code` = kode kontrak (`UNAUTHORIZED`, `VALIDATION_FAILED`, …),
 *     BUKAN kode JSON-RPC numerik tRPC.
 *
 * Router tipis (kontrak §1.2): procedure hanya membangun konteks lalu memanggil
 * handler domain. Tenant/company TIDAK pernah dari input (§1.1) — field
 * `tenantId`/`companyId` di input dibuang sebelum handler.
 */
import { randomUUID } from 'node:crypto';
import { TRPCError, initTRPC } from '@trpc/server';
import superjson from 'superjson';
import { AppError, ERROR_HTTP_STATUS, isUuid } from '@solva/shared';
import type { ErrorCode } from '@solva/shared';
import { resolveCustomerSession, resolveStorefrontHost } from '@solva/domain';
import type { CustomerSession, RequestContext, StorefrontSite } from '@solva/domain';
import { resolveRequestContext, type ContextBuilderKind } from './context.js';
import type { ServerContext } from './context.js';

type TrpcCode = TRPCError['code'];

const STATUS_TO_TRPC: Readonly<Record<number, TrpcCode>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  422: 'UNPROCESSABLE_CONTENT',
  429: 'TOO_MANY_REQUESTS',
  500: 'INTERNAL_SERVER_ERROR',
  503: 'SERVICE_UNAVAILABLE',
};

const TRPC_TO_WIRE: Partial<Record<TrpcCode, ErrorCode>> = {
  BAD_REQUEST: 'BAD_REQUEST',
  PARSE_ERROR: 'BAD_REQUEST',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  METHOD_NOT_SUPPORTED: 'BAD_REQUEST',
  CONFLICT: 'CONFLICT',
  UNPROCESSABLE_CONTENT: 'VALIDATION_FAILED',
  TOO_MANY_REQUESTS: 'RATE_LIMITED',
  PAYLOAD_TOO_LARGE: 'BAD_REQUEST',
};

/** AppError → TRPCError dengan status HTTP sesuai tabel kontrak §4. */
export function toTrpcError(error: AppError): TRPCError {
  return new TRPCError({
    code: STATUS_TO_TRPC[ERROR_HTTP_STATUS[error.code]] ?? 'INTERNAL_SERVER_ERROR',
    message: error.message,
    cause: error,
  });
}

function appErrorOf(error: TRPCError): AppError | null {
  return error.cause instanceof AppError ? error.cause : null;
}

const t = initTRPC.context<ServerContext>().create({
  transformer: superjson,
  errorFormatter({ error, ctx }) {
    const app = appErrorOf(error);
    const correlationId = app?.correlationId ?? ctx?.correlationId ?? 'tidak-ada';
    if (app !== null) {
      return {
        code: app.code,
        message: app.message,
        data: {
          correlationId,
          ...(app.details === undefined ? {} : { details: app.details }),
        },
      };
    }
    const wire = TRPC_TO_WIRE[error.code] ?? 'INTERNAL_ERROR';
    return {
      code: wire,
      // Pesan error tak terduga TIDAK diteruskan (kontrak §1.5): bisa memuat
      // SQL, nama constraint, atau isi payload provider.
      message: wire === 'INTERNAL_ERROR' ? 'Terjadi kesalahan' : error.message,
      data: { correlationId },
    };
  },
});

export const router = t.router;

/**
 * Semua procedure lewat middleware ini: AppError dari handler domain diubah ke
 * TRPCError dengan status HTTP yang benar (tanpa ini tRPC menjadikannya 500),
 * dan error tak terduga dicatat dengan correlation id tanpa bocor ke klien.
 */
const errorBoundary = t.middleware(async ({ ctx, next, path }) => {
  const result = await next();
  if (!result.ok) {
    const cause = result.error.cause;
    if (cause instanceof AppError) throw toTrpcError(cause);
    if (result.error.code === 'INTERNAL_SERVER_ERROR') {
      // Pesan/stack error pg dapat memuat nilai baris (mis. email). Default:
      // hanya nama error + kode SQLSTATE. Stack penuh hanya bila LOG_LEVEL=debug.
      const sqlState =
        typeof cause === 'object' && cause !== null && 'code' in cause
          ? String((cause as { code: unknown }).code)
          : '-';
      const detail =
        process.env['LOG_LEVEL'] === 'debug' && cause instanceof Error
          ? `\n${String(cause.stack)}`
          : '';
      process.stderr.write(
        `[${ctx.correlationId}] ${path}: ${cause instanceof Error ? cause.name : 'Error'} sqlstate=${sqlState}${detail}\n`,
      );
    }
  }
  return result;
});

export const publicProcedure = t.procedure.use(errorBoundary);

function contextMiddleware(kind: ContextBuilderKind, allowMfaPending = false) {
  return t.middleware(async ({ ctx, next }) => {
    let request: RequestContext;
    try {
      request = await resolveRequestContext(ctx, kind, { allowMfaPending });
    } catch (error) {
      if (error instanceof AppError) throw toTrpcError(error);
      throw error;
    }
    return next({ ctx: { ...ctx, request } });
  });
}

/**
 * Builder 1 — storefront dari header `Host` (kontrak R0 `03` §2, R1a `08` §3.1).
 * `X-Forwarded-Host` sengaja tidak dibaca (K-S2-7): Host memang dipilih klien, dan
 * resolver hanya melayani domain ACTIVE. Host tak dikenal → NOT_FOUND generik; tenant
 * SUSPENDED/OFFBOARDING → TENANT_SUSPENDED (storefront membalas 503).
 */
export const storefrontProcedure = publicProcedure.use(
  t.middleware(async ({ ctx, next }) => {
    const resolved = await resolveStorefrontHost(ctx.deps.appPool, ctx.req.headers.host);
    if (resolved.kind === 'NOT_FOUND') {
      throw toTrpcError(new AppError('NOT_FOUND', 'Halaman tidak ditemukan', ctx.correlationId));
    }
    if (resolved.kind === 'SUSPENDED') {
      throw toTrpcError(
        new AppError('TENANT_SUSPENDED', 'Toko sedang tidak tersedia', ctx.correlationId),
      );
    }
    const site: StorefrontSite = resolved.site;
    // Sesi customer dibawa header `Authorization: Bearer` (kontrak R1a `18` §8). Yang dikirim
    // tetapi tidak sah SELALU `UNAUTHORIZED`, juga di procedure publik: tidak pernah turun
    // menjadi tamu. Skema lain (mis. Basic di depan staging) bukan sesi customer.
    const token = bearerToken(ctx.req.headers.authorization);
    let customer: CustomerSession | null = null;
    if (token !== null) {
      try {
        customer = await resolveCustomerSession(
          { pool: ctx.deps.appPool, site, correlationId: ctx.correlationId },
          token,
        );
      } catch (error) {
        if (error instanceof AppError) throw toTrpcError(error);
        throw error;
      }
    }
    return next({ ctx: { ...ctx, site, customer } });
  }),
);

function bearerToken(header: string | undefined): string | null {
  const match = header === undefined ? null : /^bearer(?:\s+(.*))?$/i.exec(header.trim());
  return match === null ? null : (match[1] ?? '').trim();
}

/** Builder 2 — storefront dengan sesi customer yang sah (kontrak R0 `03` §2, R1a `18` §8). */
export const customerProcedure = storefrontProcedure.use(
  t.middleware(async ({ ctx, next }) => {
    const { customer } = ctx as ServerContext & { customer: CustomerSession | null };
    if (customer === null) {
      throw toTrpcError(
        new AppError('UNAUTHORIZED', 'Silakan masuk terlebih dahulu', ctx.correlationId),
      );
    }
    return next({ ctx: { ...ctx, customer } });
  }),
);

/** Builder 3 — session STAFF + membership tenant ACTIVE + tenant ACTIVE. */
export const tenantProcedure = publicProcedure.use(contextMiddleware('tenant'));

/** Seperti builder 3, terbuka juga bagi sesi yang belum memenuhi MFA wajib (ADR-0049 §3). */
export const mfaPendingProcedure = publicProcedure.use(contextMiddleware('tenant', true));

/** Builder 4 — tenantProcedure + company terverifikasi (langkah 5 dan 6). */
export const companyProcedure = publicProcedure.use(contextMiddleware('company'));

/**
 * Parser input: objek polos, `tenantId`/`companyId` DIBUANG (bukan ditolak —
 * kontrak §1.1). Validasi bentuk field dilakukan handler domain setelah
 * permission (kontrak §2.1 langkah 9).
 */
export function objectInput<T extends object>(keepCompanyIdAsData = false) {
  return (raw: unknown): T => {
    if (raw === undefined || raw === null) return {} as T;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Input harus berupa objek' });
    }
    const { tenantId: _tenantId, companyId, ...rest } = raw as Record<string, unknown>;
    // Hanya `context.switchCompany` (company tujuan) dan filter `audit.*` (`16` §3.1) yang
    // menerima companyId sebagai DATA; keduanya memverifikasinya di server.
    return (keepCompanyIdAsData ? { ...rest, companyId } : rest) as T;
  };
}

/** Correlation id: header klien bila UUID sah, selain itu dibuat server. */
export function correlationIdFrom(header: string | string[] | undefined): string {
  const value = Array.isArray(header) ? header[0] : header;
  return value !== undefined && isUuid(value) ? value : randomUUID();
}
