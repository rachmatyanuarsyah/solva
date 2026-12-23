/**
 * Tautan email `/pesanan/akses/:token` — kontrak R1a `10` §7.2 (DEC-R1A-31).
 *
 * Token diperiksa API (`order.redeemLink`, hanya sah/tidak). Sah → cookie `solva_order`
 * (Path=/) lalu 303 ke `/pesanan`, sehingga token tidak tinggal di bilah alamat atau
 * riwayat. Tidak sah → 404 yang sama dengan token salah lainnya. Semua respons
 * `Cache-Control: no-store` dan `Referrer-Policy: no-referrer`.
 */
import { data, redirect } from 'react-router';
import { ORDER_COOKIE, ORDER_MAX_AGE, setCookie } from '../lib/cookies';
import type { Route } from './+types/order-access';

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const NO_STORE = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };

export async function loader({ context, params }: Route.LoaderArgs) {
  const token = params.token ?? '';
  if (!TOKEN_RE.test(token)) throw data(null, { status: 404, headers: NO_STORE });
  const res = await context.api.call<{ valid: boolean }>(
    context.host,
    'order.redeemLink',
    { orderToken: token },
    context.forwardedFor === undefined ? {} : { forwardedFor: context.forwardedFor },
  );
  if (res.ok && res.data.valid) {
    const headers = new Headers(NO_STORE);
    headers.append(
      'set-cookie',
      setCookie(ORDER_COOKIE, token, {
        maxAgeSeconds: ORDER_MAX_AGE,
        secure: context.secureCookies,
      }),
    );
    return redirect('/pesanan', { status: 303, headers });
  }
  if (res.ok || res.code === 'NOT_FOUND') throw data(null, { status: 404, headers: NO_STORE });
  if (res.code === 'RATE_LIMITED') throw data(null, { status: 429, headers: NO_STORE });
  if (res.code === 'TENANT_SUSPENDED') throw data(null, { status: 503, headers: NO_STORE });
  throw data(null, { status: 502, headers: NO_STORE });
}

export function headers() {
  return { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
}

export function meta() {
  return [{ title: 'Pesanan Anda' }, { name: 'robots', content: 'noindex' }];
}

export default function OrderAccess() {
  return null;
}
