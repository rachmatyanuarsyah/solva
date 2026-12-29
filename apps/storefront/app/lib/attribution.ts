/**
 * Sumber kunjungan (kontrak R1a `17` §4.3), dipakai browser dan server. Server selalu menyaring ulang.
 *
 * Path `/pesanan…` tidak pernah direkam karena dapat memuat token [K]; nilai UTM yang memuat alamat
 * email atau nomor telepon dibuang.
 */
import type { Choice } from './consent-cookie.js';
import { hasContact } from './contact.js';

export const ATTRIBUTION_COOKIE = 'solva_attr';
export const ATTRIBUTION_MAX_AGE = 90 * 24 * 3600;
const COOKIE_LIMIT = 3800;

export const UTM_KEYS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
] as const;
export const CLICK_KEYS = ['gclid', 'fbclid', 'ttclid'] as const;
type Key = (typeof UTM_KEYS)[number] | (typeof CLICK_KEYS)[number] | 'path' | 'referrer';
export type Attribution = Readonly<Partial<Record<Key, string>>>;

const CLICK_RE = /^[A-Za-z0-9._-]{1,500}$/;
const HOST_RE = /^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const CONTROL_RE = /\p{Cc}/u;

/** Nilai bebas tanpa email atau nomor telepon; `null` bila harus dibuang. */
export function safeText(raw: unknown, max: number): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (v === '' || v.length > max || CONTROL_RE.test(v) || hasContact(v)) {
    return null;
  }
  return v;
}

function safePath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.startsWith('/')) return null;
  const path = raw.split(/[?#]/)[0] as string;
  let decoded = path.toLowerCase();
  // Diulang supaya `%2570esanan` pun terbaca.
  for (let i = 0; i < 3; i += 1) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      return null;
    }
  }
  if (decoded.includes('pesanan') || decoded.includes('/akun/akses')) return null;
  if (safeText(decoded, 300) === null) return null;
  return path.length <= 300 ? path : null;
}

/** Saring masukan yang tidak tepercaya; kunci asing dan nilai rusak dibuang. */
export function sanitizeAttribution(raw: unknown): Attribution {
  if (typeof raw !== 'object' || raw === null) return {};
  const r = raw as Record<string, unknown>;
  const out: Partial<Record<Key, string>> = {};
  const put = (k: Key, v: string | null): void => {
    if (v !== null) out[k] = v;
  };
  for (const k of UTM_KEYS) put(k, safeText(r[k], 150));
  for (const k of CLICK_KEYS) {
    const v = r[k];
    // Click ID bukan angka semata; angka panjang saja mungkin nomor telepon.
    put(
      k,
      typeof v === 'string' && CLICK_RE.test(v) && !/^\d+$/.test(v) && !hasContact(v) ? v : null,
    );
  }
  put('path', safePath(r['path']));
  const host = r['referrer'];
  put('referrer', typeof host === 'string' && HOST_RE.test(host) ? host : null);
  return out;
}

/** Hanya yang boleh disimpan menurut pilihan: click ID memerlukan Pemasaran. */
export function restrictAttribution(a: Attribution, choice: Choice): Attribution {
  if (!choice.analytics && !choice.marketing) return {};
  if (choice.marketing) return a;
  return Object.fromEntries(
    Object.entries(a).filter(([k]) => !(CLICK_KEYS as readonly string[]).includes(k)),
  );
}

export interface Landing {
  readonly attribution: Attribution;
  /** Bukan kunjungan langsung: mengganti sumber yang lama. */
  readonly touch: boolean;
}

/** Baca kunjungan dari alamat halaman dan perujuk; hanya host perujuk yang dipakai. */
export function readLanding(href: string, referrer: string): Landing {
  const url = new URL(href);
  let host: string | null = null;
  try {
    host = referrer === '' ? null : new URL(referrer).hostname.toLowerCase();
  } catch {
    host = null;
  }
  if (host === url.hostname) host = null;
  const attribution = sanitizeAttribution({
    ...Object.fromEntries([...UTM_KEYS, ...CLICK_KEYS].map((k) => [k, url.searchParams.get(k)])),
    path: url.pathname,
    referrer: host,
  });
  return {
    attribution,
    touch: Object.keys(attribution).some((k) => k !== 'path'),
  };
}

export const isTouch = (a: Attribution): boolean => Object.keys(a).some((k) => k !== 'path');

export function encodeAttribution(a: Attribution): string | null {
  const drop: Key[] = ['ttclid', 'fbclid', 'gclid', 'path', 'utm_term', 'utm_content'];
  let left = a;
  for (;;) {
    if (Object.keys(left).length === 0) return null;
    const bytes = new TextEncoder().encode(JSON.stringify(left));
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    const value = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    if (value.length <= COOKIE_LIMIT) return value;
    const key = drop.shift();
    if (key === undefined) return null;
    left = Object.fromEntries(Object.entries(left).filter(([k]) => k !== key));
  }
}

export function decodeAttribution(raw: string | null): Attribution {
  if (raw === null || raw.length > COOKIE_LIMIT || !/^[A-Za-z0-9_-]+$/.test(raw)) return {};
  try {
    const bin = atob(raw.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return sanitizeAttribution(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return {};
  }
}
