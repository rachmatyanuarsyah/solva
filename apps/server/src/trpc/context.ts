/**
 * Konteks request server + resolusi konteks 7 langkah (kontrak R0 `03` §2.1, §3).
 *
 * Session dibawa cookie httpOnly `solva_session` (token opaque; database hanya
 * menyimpan hash). Company aktif:
 *   1. header `X-Company-Id` bila dikirim (kontrak §3), selain itu
 *   2. preferensi company di baris session (diisi `context.switchCompany`).
 * Keduanya hanya PREFERENSI: `resolveContext` memverifikasi company milik
 * tenant (langkah 5) dan membership company ACTIVE (langkah 6) setiap request.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool } from 'pg';
import {
  type AnalyticsConfig,
  auditClientHash,
  createSqlContextRepository,
  type CaptchaVerifier,
  type CustomDomainConfig,
  type CheckoutSecrets,
  type ObjectStore,
  resolveContext,
  resolveSession,
  type AuthDeps,
  type RequestContext,
} from '@solva/domain';
import { AppError, isUuid } from '@solva/shared';

export const SESSION_COOKIE = 'solva_session';
const SESSION_TTL_SECONDS = 8 * 60 * 60;

import { clientAddress, type TrustedProxies } from './client-ip.js';

export interface ServerDeps {
  readonly appPool: Pool;
  readonly authDeps: AuthDeps;
  /** `Secure` pada cookie; true di luar development. */
  readonly secureCookies: boolean;
  /** Proxy yang boleh menyetel `X-Forwarded-For` (ADR-0045, ADR-0046). */
  readonly trustedProxies: TrustedProxies;
  /** Kunci HMAC checkout (kontrak R1a 09 §2.0). */
  readonly checkoutSecrets: CheckoutSecrets;
  /** Turnstile (DEC-R1A-28, `10` §10); tanpa ini mode efektif OFF. */
  readonly captcha?: CaptchaVerifier;
  /** Tujuan DNS domain custom dan hostname Turnstile (kontrak R1a `19` §8). */
  readonly customDomain?: CustomDomainConfig;
  /** Object storage privat bukti transfer (kontrak R1a 10 §3). */
  readonly objectStore: ObjectStore;
  /** Lingkungan dan kunci secret tujuan analytics (kontrak R1a `17` §2). */
  readonly analytics: AnalyticsConfig;
  /** Kunci Svix webhook Resend (kontrak R1a 10 §7.1); tanpa ini route webhook 404. */
  readonly resendWebhookKey?: Buffer;
}

export interface ServerContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly correlationId: string;
  readonly deps: ServerDeps;
}

export type ContextBuilderKind = 'tenant' | 'company';

/** Parse header Cookie tanpa dependensi. Nilai di-decode; kunci ganda: yang pertama. */
export function readCookie(req: IncomingMessage, name: string): string | null {
  const header = req.headers.cookie;
  if (header === undefined) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

/** Set cookie session: HttpOnly, SameSite=Lax, Path=/, Secure di luar development. */
export function setSessionCookie(ctx: ServerContext, token: string): void {
  const attributes = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${String(SESSION_TTL_SECONDS)}`,
  ];
  if (ctx.deps.secureCookies) attributes.push('Secure');
  ctx.res.setHeader('set-cookie', attributes.join('; '));
}

export function clearSessionCookie(ctx: ServerContext): void {
  const attributes = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (ctx.deps.secureCookies) attributes.push('Secure');
  ctx.res.setHeader('set-cookie', attributes.join('; '));
}

function headerValue(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name];
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first.trim() === '' ? null : first.trim();
}

/**
 * Langkah 1–7 di SATU transaksi singkat milik koneksi `app_rw`. Konteks hasil
 * diteruskan ke handler, yang membuka transaksinya sendiri dengan SET LOCAL
 * (`withResolvedContext`) — tidak ada konteks yang menempel di koneksi pool.
 */
export async function resolveRequestContext(
  ctx: ServerContext,
  kind: ContextBuilderKind,
  options: { readonly allowMfaPending?: boolean } = {},
): Promise<RequestContext> {
  const token = readCookie(ctx.req, SESSION_COOKIE);
  if (token === null || token === '') {
    throw new AppError('UNAUTHORIZED', 'Silakan masuk terlebih dahulu', ctx.correlationId);
  }

  let requestedCompanyId: string | null = null;
  if (kind === 'company') {
    requestedCompanyId = headerValue(ctx.req, 'x-company-id');
    if (requestedCompanyId !== null && !isUuid(requestedCompanyId)) {
      // Pesan sama dengan company asing (kontrak §5.3): tidak membocorkan apa pun.
      throw new AppError('FORBIDDEN', 'Tidak memiliki akses ke company ini', ctx.correlationId);
    }
    if (requestedCompanyId === null) {
      const session = await resolveSession(ctx.deps.authDeps, token);
      requestedCompanyId = session?.companyId ?? null;
    }
  }

  const client = await ctx.deps.appPool.connect();
  try {
    await client.query('BEGIN');
    const request = await resolveContext(client, createSqlContextRepository(), {
      sessionToken: token,
      builder: kind,
      requestedCompanyId,
      correlationId: ctx.correlationId,
      allowMfaPending: options.allowMfaPending === true,
    });
    await client.query('COMMIT');
    const userAgent = headerValue(ctx.req, 'user-agent');
    const secrets = ctx.deps.checkoutSecrets;
    return {
      ...request,
      client: {
        ipHash: auditClientHash(secrets, 'IP', clientAddress(ctx.req, ctx.deps.trustedProxies)),
        userAgentHash:
          userAgent === null ? null : auditClientHash(secrets, 'USER_AGENT', userAgent),
      },
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
