/**
 * Sesi customer di storefront — kontrak R1a `18` §4, §8 (SCR-009).
 *
 * Token sesi hanya ada di cookie `httpOnly` dan dikirim server SSR sebagai header
 * `Authorization`. Sesi yang ditolak API menghapus cookie dan mengarahkan ke halaman masuk;
 * tidak pernah dilanjutkan sebagai tamu (§4 [K]).
 */
import { data, redirect } from 'react-router';
import type { ApiResult, CallOptions } from './api.server';
import type { StorefrontLoadContext } from './context';
import {
  CART_COOKIE,
  CART_NOTICE_COOKIE,
  CUSTOMER_MAX_AGE,
  clearCookie,
  customerCookie,
  readCookie,
  readToken,
  setCookie,
} from './cookies';

/** Halaman tujuan `?lanjut=` yang diterima (§9); selain itu `/akun`. */
const NEXT_PATHS = new Set(['/akun', '/akun/pesanan', '/checkout', '/keranjang']);

export function nextPath(raw: unknown): string {
  return typeof raw === 'string' && NEXT_PATHS.has(raw) ? raw : '/akun';
}

export function sessionToken(context: StorefrontLoadContext, request: Request): string | null {
  return readToken(request, customerCookie(context.secureCookies));
}

/** Opsi panggilan API: alamat klien, user agent, dan sesi bila ada. */
export function callOptions(
  context: StorefrontLoadContext,
  request: Request,
  session: string | null = null,
): CallOptions {
  const userAgent = request.headers.get('user-agent');
  return {
    ...(context.forwardedFor === undefined ? {} : { forwardedFor: context.forwardedFor }),
    ...(userAgent === null ? {} : { userAgent: userAgent.slice(0, 500) }),
    ...(session === null ? {} : { authorization: `Bearer ${session}` }),
  };
}

export function toLogin(context: StorefrontLoadContext, next: string, clear = false): Response {
  const headers = new Headers({ 'cache-control': 'no-store' });
  if (clear) {
    headers.append(
      'set-cookie',
      clearCookie(customerCookie(context.secureCookies), context.secureCookies),
    );
  }
  const query = next === '/akun' ? '' : `?lanjut=${encodeURIComponent(next)}`;
  return redirect(`/akun/masuk${query}`, { status: 303, headers });
}

/** Sesi wajib: tanpa cookie → halaman masuk. */
export function requireSession(
  context: StorefrontLoadContext,
  request: Request,
  next = '/akun',
): string {
  const token = sessionToken(context, request);
  if (token === null) throw toLogin(context, next);
  return token;
}

/** Sesi yang dikirim ditolak API → cookie dihapus, ke halaman masuk. */
export function checkSession(
  context: StorefrontLoadContext,
  result: ApiResult<unknown>,
  next = '/akun',
): void {
  if (!result.ok && result.code === 'UNAUTHORIZED') throw toLogin(context, next, true);
}

/** Galat loader: 503 untuk tenant ditangguhkan, 404 diteruskan, selain itu 502. */
export function unavailable(code: string): never {
  if (code === 'TENANT_SUSPENDED') throw data(null, { status: 503 });
  if (code === 'NOT_FOUND') throw data(null, { status: 404 });
  throw data(null, { status: 502 });
}

/** Panggilan baca yang memerlukan sesi. */
export async function customerQuery<T>(
  context: StorefrontLoadContext,
  request: Request,
  procedure: string,
  next: string,
): Promise<T> {
  const session = requireSession(context, request, next);
  const res = await context.api.call<T>(
    context.host,
    procedure,
    {},
    callOptions(context, request, session),
  );
  checkSession(context, res, next);
  if (!res.ok) unavailable(res.code);
  return res.data;
}

/** Cookie sesudah sesi baru: sesi terpasang, cart tamu (sudah digabung) dilupakan. */
export function signedInHeaders(
  context: StorefrontLoadContext,
  request: Request,
  session: { sessionToken: string; cartDropped: number },
): Headers {
  const secure = context.secureCookies;
  const headers = new Headers({ 'cache-control': 'no-store' });
  headers.append(
    'set-cookie',
    setCookie(customerCookie(secure), session.sessionToken, {
      maxAgeSeconds: CUSTOMER_MAX_AGE,
      secure,
    }),
  );
  if (readCookie(request, CART_COOKIE) !== null) {
    headers.append('set-cookie', clearCookie(CART_COOKIE, secure));
  }
  if (session.cartDropped > 0) {
    headers.append(
      'set-cookie',
      setCookie(CART_NOTICE_COOKIE, String(session.cartDropped), { maxAgeSeconds: 300, secure }),
    );
  }
  return headers;
}

export function readCartNotice(request: Request): number {
  const raw = readCookie(request, CART_NOTICE_COOKIE) ?? '';
  return /^\d{1,2}$/.test(raw) ? Number(raw) : 0;
}

const MESSAGES: Readonly<Record<string, string>> = {
  VALIDATION_FAILED: 'Periksa kembali isian Anda.',
  UNAUTHORIZED: 'Email atau kata sandi salah.',
  RATE_LIMITED: 'Terlalu banyak percobaan. Tunggu beberapa menit lalu coba lagi.',
  CONFLICT: 'Halaman ini sudah usang. Isi kembali formulirnya.',
  PROVIDER_UNAVAILABLE: 'Verifikasi sedang tidak tersedia. Coba lagi sebentar lagi.',
  NOT_FOUND: 'Data tidak ditemukan. Muat ulang halaman.',
};

export interface AccountError {
  readonly message: string;
  readonly fieldErrors: Readonly<Record<string, readonly string[]>>;
}

export function accountError(result: ApiResult<unknown>): AccountError {
  if (result.ok) throw new Error('accountError dipanggil untuk hasil sukses');
  if (result.code === 'TENANT_SUSPENDED') throw data(null, { status: 503 });
  const fieldErrors: Record<string, string[]> = {};
  const raw = result.details?.['fieldErrors'];
  if (typeof raw === 'object' && raw !== null) {
    for (const [key, value] of Object.entries(raw)) {
      if (Array.isArray(value)) {
        fieldErrors[key] = value.filter((x): x is string => typeof x === 'string');
      }
    }
  }
  return {
    message: MESSAGES[result.code] ?? 'Terjadi kesalahan. Silakan coba lagi.',
    fieldErrors,
  };
}

/** Status HTTP halaman form yang gagal: 4xx dari API diteruskan, selain itu 502. */
export function failedStatus(result: ApiResult<unknown>): number {
  if (result.ok) return 200;
  return result.status >= 400 && result.status < 500 ? result.status : 502;
}

/**
 * Site key captcha: dikirim API saat captcha diminta, lalu dibawa form supaya widget tetap
 * tampil pada percobaan berikutnya.
 */
export function captchaSiteKey(result: ApiResult<unknown>, form: FormData): string | null {
  const fromApi = result.ok ? undefined : result.details?.['captchaSiteKey'];
  const value = typeof fromApi === 'string' ? fromApi : form.get('captchaSiteKey');
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value) ? value : null;
}
