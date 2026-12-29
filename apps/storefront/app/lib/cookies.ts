/**
 * Cookie storefront (kontrak R1a `09` §3.1, §3.3). Token cart/order hanya di cookie
 * `httpOnly` (tidak terbaca JavaScript); dikirim server SSR ke API, bukan oleh browser.
 */
import { CONSENT_COOKIE, decodeConsent, granted } from './consent-cookie.js';

export const CART_COOKIE = 'solva_cart';
export const DEVICE_COOKIE = 'solva_device';
export const ORDER_COOKIE = 'solva_order';

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie');
  if (header === null) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/** Token cart/order dari cookie; bentuk salah → `null`. */
export function readToken(request: Request, name: string): string | null {
  const v = readCookie(request, name);
  return v !== null && TOKEN_RE.test(v) ? v : null;
}

export function readDeviceId(request: Request): string | null {
  const v = readCookie(request, DEVICE_COOKIE);
  return v !== null && UUID_RE.test(v) ? v : null;
}

export function setCookie(
  name: string,
  value: string,
  opts: { maxAgeSeconds: number; secure: boolean; path?: string },
): string {
  return [
    `${name}=${value}`,
    `Path=${opts.path ?? '/'}`,
    `Max-Age=${String(opts.maxAgeSeconds)}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(opts.secure ? ['Secure'] : []),
  ].join('; ');
}

export function clearCookie(name: string, secure: boolean, path = '/'): string {
  return setCookie(name, '', { maxAgeSeconds: 0, secure, path });
}

export const CART_MAX_AGE = 30 * 24 * 3600;
export const DEVICE_MAX_AGE = 365 * 24 * 3600;
export const ORDER_MAX_AGE = 30 * 24 * 3600;
// Semua cookie Path=/: navigasi klien React Router mengambil `/pesanan.data`, yang tidak
// cocok dengan Path=/pesanan (RFC 6265 §5.1.4).

/**
 * Penanda event sekali pakai melewati redirect 303 (kontrak R1a `17` §4.2): `c.<skuId>.<jumlah>` untuk
 * tambah ke keranjang, `o.<nomor>` untuk pesanan. Hanya ditulis bila pengunjung sudah menyetujui.
 */
export const EVENT_COOKIE = 'solva_event';
const CART_EVENT_RE = /^c\.([0-9a-f-]{36})\.([1-9]\d{0,2})$/;
const ORDER_EVENT_RE = /^o\.([A-Za-z0-9-]{1,40})$/;

export function tracksEvents(request: Request): boolean {
  const c = decodeConsent(readCookie(request, CONSENT_COOKIE), Math.floor(Date.now() / 1000));
  return c !== null && !c.pending && granted(c.choice);
}

export function eventCookie(value: string, secure: boolean): string {
  return setCookie(EVENT_COOKIE, value, { maxAgeSeconds: 60, secure });
}

export function readCartEvent(request: Request): { skuId: string; quantity: number } | null {
  const m = CART_EVENT_RE.exec(readCookie(request, EVENT_COOKIE) ?? '');
  return m === null ? null : { skuId: m[1] as string, quantity: Number(m[2]) };
}

export function readOrderEvent(request: Request): string | null {
  return ORDER_EVENT_RE.exec(readCookie(request, EVENT_COOKIE) ?? '')?.[1] ?? null;
}
