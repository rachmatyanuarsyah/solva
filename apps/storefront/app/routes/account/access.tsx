/**
 * Tautan email `/akun/akses/:token` — kontrak R1a `18` §3.2. Token diperiksa (tidak
 * dihabiskan), dipindahkan ke cookie `httpOnly`, lalu 303 ke `/akun/password`. Semua respons
 * `no-store` dan `no-referrer`.
 */
import { data, redirect } from 'react-router';
import { LinkGone } from '../../account-link-gone';
import { callOptions } from '../../lib/account.server';
import { ACCESS_COOKIE, ACCESS_MAX_AGE, setCookie } from '../../lib/cookies';
import type { Route } from './+types/access';

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const NO_STORE = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };

export async function loader({ context, request, params }: Route.LoaderArgs) {
  const token = params.token ?? '';
  if (!TOKEN_RE.test(token)) throw data(null, { status: 404, headers: NO_STORE });
  const res = await context.api.call(
    context.host,
    'account.accessInfo',
    { token },
    callOptions(context, request),
  );
  if (res.ok) {
    const headers = new Headers(NO_STORE);
    headers.append(
      'set-cookie',
      setCookie(ACCESS_COOKIE, token, {
        maxAgeSeconds: ACCESS_MAX_AGE,
        secure: context.secureCookies,
        path: '/akun',
      }),
    );
    return redirect('/akun/password', { status: 303, headers });
  }
  const status =
    res.code === 'NOT_FOUND'
      ? 404
      : res.code === 'RATE_LIMITED'
        ? 429
        : res.code === 'TENANT_SUSPENDED'
          ? 503
          : 502;
  throw data(null, { status, headers: NO_STORE });
}

export function headers() {
  return { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
}

export function meta() {
  return [{ title: 'Akun' }, { name: 'robots', content: 'noindex' }];
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  return <LinkGone error={error} />;
}

export default function AccountAccess() {
  return null;
}
