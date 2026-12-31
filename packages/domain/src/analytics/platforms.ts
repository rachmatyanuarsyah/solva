/**
 * Permintaan dan jawaban API server GA4, Meta, dan TikTok — kontrak R1a `17` §5.1–§5.4 (FR-137).
 *
 * Diperiksa ke dokumentasi 2026-12-29: Measurement Protocol GA4, Conversions API Meta (kode galat
 * Marketing API), dan Events API 2.0 TikTok. Kode galat TikTok berasal dari pembacaan pihak ketiga atas
 * halaman "Return codes" resminya, karena halaman itu tidak dapat dibaca tanpa browser.
 *
 * URL, header, dan badan permintaan memuat token atau data customer: tidak pernah dicatat. Yang keluar
 * dari modul ini hanya kode [K].
 */
import { createHash } from 'node:crypto';
import type { Destination } from './notice.js';

export interface PlatformEndpoints {
  readonly ga4: string;
  readonly meta: string;
  readonly tiktok: string;
}

/** Bukan konfigurasi: hanya uji yang menggantinya. */
export const PLATFORM_ENDPOINTS: PlatformEndpoints = {
  ga4: 'https://www.google-analytics.com',
  meta: 'https://graph.facebook.com/v26.0',
  tiktok: 'https://business-api.tiktok.com/open_api/v1.3',
};

export const PLATFORM_TIMEOUT_MS = 10_000;

export interface PlatformAccount {
  readonly destination: Destination;
  readonly publicId: string;
  readonly secret: string;
  readonly testEventCode: string | null;
}

export interface PurchaseItem {
  readonly id: string;
  readonly name: string;
  readonly price: number;
  readonly quantity: number;
}

export interface PurchaseEvent {
  readonly eventId: string;
  /** Id order, bukan nomor pesanan (`17` §4.2, DEC-R1A-158) [K]. */
  readonly orderId: string;
  readonly at: Date;
  /** Nilai barang sesudah diskon termasuk PPN, tanpa ongkir dan kode unik. */
  readonly value: number;
  readonly tax: number;
  readonly shipping: number;
  readonly items: readonly PurchaseItem[];
}

export interface RefundEvent {
  readonly eventId: string;
  /** Id order, bukan nomor pesanan (`17` §4.2, DEC-R1A-158) [K]. */
  readonly orderId: string;
  readonly at: Date;
  readonly value: number;
}

export interface GaVisitor {
  readonly clientId: string;
  readonly sessionId: string | null;
  /** Persetujuan Pemasaran untuk Google. */
  readonly ads: boolean;
}

export interface AdsVisitor {
  readonly email: string | null;
  /** `+62…`. */
  readonly phone: string | null;
  readonly userAgent: string | null;
  readonly fbclid: string | null;
  readonly fbp: string | null;
  readonly fbc: string | null;
  /** Saat `fbclid` tercatat. */
  readonly clickedAt: Date;
  readonly ttclid: string | null;
  readonly ttp: string | null;
  /** Beranda storefront. */
  readonly pageUrl: string;
}

export interface PlatformRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

const CURRENCY = 'IDR';
/** GA4 membatasi nilai parameter 100 karakter dan 200 item per event. */
const text = (s: string): string => [...s].slice(0, 100).join('');
const seconds = (d: Date): number => Math.floor(d.getTime() / 1000);
const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const present = <T extends Record<string, unknown>>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null)) as Partial<T>;

function gaRequest(
  endpoints: PlatformEndpoints,
  account: PlatformAccount,
  visitor: GaVisitor,
  event: { readonly name: string; readonly at: Date; readonly params: Record<string, unknown> },
  debug: boolean,
): PlatformRequest {
  const query = new URLSearchParams({
    measurement_id: account.publicId,
    api_secret: account.secret,
  });
  const ads = visitor.ads ? 'GRANTED' : 'DENIED';
  return {
    url: `${endpoints.ga4}${debug ? '/debug' : ''}/mp/collect?${query.toString()}`,
    headers: {},
    body: {
      client_id: visitor.clientId,
      timestamp_micros: event.at.getTime() * 1000,
      consent: { ad_user_data: ads, ad_personalization: ads },
      ...(debug ? { validation_behavior: 'ENFORCE_RECOMMENDATIONS' } : {}),
      events: [
        {
          name: event.name,
          params: {
            ...event.params,
            currency: CURRENCY,
            engagement_time_msec: 1,
            ...(visitor.sessionId === null ? {} : { session_id: visitor.sessionId }),
          },
        },
      ],
    },
  };
}

export function ga4Purchase(
  endpoints: PlatformEndpoints,
  account: PlatformAccount,
  visitor: GaVisitor,
  e: PurchaseEvent,
  debug = false,
): PlatformRequest {
  return gaRequest(
    endpoints,
    account,
    visitor,
    {
      name: 'purchase',
      at: e.at,
      params: {
        transaction_id: e.orderId,
        event_id: e.eventId,
        value: e.value,
        tax: e.tax,
        shipping: e.shipping,
        items: e.items.slice(0, 200).map((i) => ({
          item_id: text(i.id),
          item_name: text(i.name),
          price: i.price,
          quantity: i.quantity,
        })),
      },
    },
    debug,
  );
}

export const ga4Refund = (
  endpoints: PlatformEndpoints,
  account: PlatformAccount,
  visitor: GaVisitor,
  e: RefundEvent,
): PlatformRequest =>
  gaRequest(
    endpoints,
    account,
    visitor,
    {
      name: 'refund',
      at: e.at,
      params: { transaction_id: e.orderId, event_id: e.eventId, value: e.value },
    },
    false,
  );

export function metaPurchase(
  endpoints: PlatformEndpoints,
  account: PlatformAccount,
  v: AdsVisitor,
  e: PurchaseEvent,
): PlatformRequest {
  // Meta hanya menerima click ID dalam bentuk `fbc`.
  const fbc =
    v.fbc ?? (v.fbclid === null ? null : `fb.1.${String(v.clickedAt.getTime())}.${v.fbclid}`);
  return {
    url: `${endpoints.meta}/${account.publicId}/events`,
    headers: { authorization: `Bearer ${account.secret}` },
    body: {
      data: [
        {
          event_name: 'Purchase',
          event_time: seconds(e.at),
          event_id: e.eventId,
          action_source: 'website',
          event_source_url: v.pageUrl,
          user_data: present({
            em: v.email === null ? null : [sha256(v.email.trim().toLowerCase())],
            ph: v.phone === null ? null : [sha256(v.phone.replace(/\D/g, ''))],
            client_user_agent: v.userAgent,
            fbp: v.fbp,
            fbc,
          }),
          custom_data: {
            currency: CURRENCY,
            value: e.value,
            order_id: e.orderId,
            content_type: 'product',
            contents: e.items.map((i) => ({
              id: i.id,
              quantity: i.quantity,
              item_price: i.price,
            })),
          },
        },
      ],
      ...(account.testEventCode === null ? {} : { test_event_code: account.testEventCode }),
    },
  };
}

export function tiktokPurchase(
  endpoints: PlatformEndpoints,
  account: PlatformAccount,
  v: AdsVisitor,
  e: PurchaseEvent,
): PlatformRequest {
  return {
    url: `${endpoints.tiktok}/event/track/`,
    headers: { 'access-token': account.secret },
    body: {
      event_source: 'web',
      event_source_id: account.publicId,
      ...(account.testEventCode === null ? {} : { test_event_code: account.testEventCode }),
      data: [
        {
          event: 'Purchase',
          event_time: seconds(e.at),
          event_id: e.eventId,
          user: present({
            email: v.email === null ? null : sha256(v.email.trim().toLowerCase()),
            // E.164 dengan `+`, berbeda dari Meta.
            phone: v.phone === null ? null : sha256(v.phone),
            user_agent: v.userAgent,
            ttclid: v.ttclid,
            ttp: v.ttp,
          }),
          page: { url: v.pageUrl },
          properties: {
            currency: CURRENCY,
            value: e.value,
            order_id: e.orderId,
            content_type: 'product',
            contents: e.items.map((i) => ({
              content_id: i.id,
              content_name: i.name,
              quantity: i.quantity,
              price: i.price,
            })),
          },
        },
      ],
    },
  };
}

// ---------------------------------------------------------------------------
// Jawaban
// ---------------------------------------------------------------------------

export type PlatformOutcome =
  | { readonly kind: 'SENT' }
  /** `ambiguous`: permintaannya mungkin sudah diterima. */
  | { readonly kind: 'RETRY'; readonly code: string; readonly ambiguous?: boolean }
  | { readonly kind: 'FAILED'; readonly code: string }
  | { readonly kind: 'TOKEN'; readonly code: string };

const META_RETRY = new Set([1, 2, 4, 17, 32, 341, 613]);
const META_TOKEN = new Set([10, 102, 104, 190, 200, 294]);
const TIKTOK_RETRY = new Set([40016, 40100, 40132, 40133, 60001]);
const TIKTOK_TOKEN = new Set([40001, 40102, 40104, 40105, 40106]);

const field = (o: unknown, key: string): unknown =>
  typeof o === 'object' && o !== null ? (o as Record<string, unknown>)[key] : undefined;

function byStatus(status: number): PlatformOutcome {
  const code = `HTTP_${String(status)}`;
  if (status === 408 || status === 429 || status >= 500) return { kind: 'RETRY', code };
  if (status === 401 || status === 403) return { kind: 'TOKEN', code };
  return { kind: 'FAILED', code };
}

/** Galat dapat berada di badan respons walau statusnya 200 [K]. */
export function classifyResponse(
  destination: Destination,
  status: number,
  body: unknown,
): PlatformOutcome {
  const ok = status >= 200 && status < 300;
  if (destination === 'GA4') return ok ? { kind: 'SENT' } : byStatus(status);
  if (destination === 'META') {
    const error = field(body, 'error');
    const n = field(error, 'code');
    if (typeof n === 'number' && Number.isInteger(n)) {
      const code = `META_${String(n).replace('-', 'N')}`;
      if (META_TOKEN.has(n)) return { kind: 'TOKEN', code };
      // Pixel tidak ada atau tokennya tidak berhak: semua kiriman tujuan ini akan ditolak.
      if (n === 100 && field(error, 'error_subcode') === 33)
        return { kind: 'TOKEN', code: `${code}_33` };
      if (field(error, 'is_transient') === true || n < 0 || META_RETRY.has(n))
        return { kind: 'RETRY', code };
      return byStatus(status).kind === 'RETRY' ? { kind: 'RETRY', code } : { kind: 'FAILED', code };
    }
    if (!ok) return byStatus(status);
    if (error !== undefined) return { kind: 'FAILED', code: 'META_ERROR' };
    return Number(field(body, 'events_received')) >= 1
      ? { kind: 'SENT' }
      : { kind: 'RETRY', code: 'NO_CONFIRMATION' };
  }
  const n = field(body, 'code');
  if (typeof n === 'number' && Number.isInteger(n) && n >= 0) {
    const code = `TIKTOK_${String(n)}`;
    if (n === 0) return ok ? { kind: 'SENT' } : byStatus(status);
    if (TIKTOK_TOKEN.has(n)) return { kind: 'TOKEN', code };
    if (TIKTOK_RETRY.has(n) || (n >= 50000 && n < 60000)) return { kind: 'RETRY', code };
    return byStatus(status).kind === 'RETRY' ? { kind: 'RETRY', code } : { kind: 'FAILED', code };
  }
  return ok ? { kind: 'RETRY', code: 'NO_CONFIRMATION' } : byStatus(status);
}

/** Belum ada byte permintaan yang terkirim. */
const NOT_SENT = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

export interface PlatformResponse {
  readonly status: number;
  readonly body: unknown;
}

/** Satu panggilan; galat jaringan menjadi hasil, tidak pernah dilempar. */
export async function postToPlatform(
  request: PlatformRequest,
  options: { readonly fetch?: typeof fetch; readonly timeoutMs?: number } = {},
): Promise<PlatformResponse | PlatformOutcome> {
  try {
    const res = await (options.fetch ?? fetch)(request.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...request.headers },
      body: JSON.stringify(request.body),
      // Token tidak pernah ikut ke alamat lain.
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? PLATFORM_TIMEOUT_MS),
    });
    const raw = await res.text();
    let body: unknown = null;
    try {
      body = JSON.parse(raw);
    } catch {
      // Diputuskan dari status saja.
    }
    return { status: res.status, body };
  } catch (error) {
    if (field(error, 'name') === 'TimeoutError')
      return { kind: 'RETRY', code: 'TIMEOUT', ambiguous: true };
    const cause = field(field(error, 'cause'), 'code');
    return typeof cause === 'string' && NOT_SENT.has(cause)
      ? { kind: 'RETRY', code: 'NETWORK' }
      : { kind: 'RETRY', code: 'NETWORK', ambiguous: true };
  }
}

export async function sendToPlatform(
  destination: Destination,
  request: PlatformRequest,
  options: { readonly fetch?: typeof fetch; readonly timeoutMs?: number } = {},
): Promise<PlatformOutcome> {
  const res = await postToPlatform(request, options);
  return 'kind' in res ? res : classifyResponse(destination, res.status, res.body);
}
