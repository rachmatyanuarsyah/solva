/**
 * Server HTTP storefront: cache HTML Redis + SSR React Router (ADR-015, kontrak R1a `08`
 * §3, §5). Urutan per request GET/HEAD halaman:
 *
 *  1. Host → situs lewat `storefront.context.get` (memo singkat per host). Host tak
 *     dikenal → 404; tenant ditangguhkan → 503; domain non-primer → 301 ke primer.
 *  2. Kunci `html:{storefrontId}:{host}:{path}?{query kanonis}`; segar ≤ 60 detik dilayani
 *     dari cache, basi ≤ 10 menit dilayani sambil dirender ulang di latar (satu lock).
 *  3. Miss → render, simpan bila 200/301/410. Redis gagal → render tanpa cache.
 *
 * `X-Forwarded-Host` tidak dibaca: host diambil dari header Host (K-S2-7).
 *
 * Halaman bercookie (keranjang, checkout, pesanan) tidak pernah di-cache dan selalu
 * `no-store`. POST dari origin lain ditolak (CSRF; cookie juga `SameSite=Lax`). Panggilan ke
 * API membawa `X-Forwarded-For` = header masuk + alamat socket (ADR-0046).
 */
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { createRequestHandler, type ServerBuild } from 'react-router';
import type { StorefrontApi } from '../app/lib/api.server.js';
import {
  HTML_FRESH_SECONDS,
  HTML_STALE_SECONDS,
  canonicalQuery,
  htmlCacheKey,
} from '../app/lib/cache-key.js';
import type { CachedPage, HtmlCacheStore } from './cache.js';
import { createPrivacyRoutes } from './privacy.js';

export interface SiteInfo {
  readonly storefrontId: string;
  readonly name: string;
  readonly primaryDomain: string | null;
  readonly isPrimaryHost: boolean;
}

export interface StorefrontServerOptions {
  readonly build: ServerBuild;
  readonly api: StorefrontApi;
  /** `null` → tanpa cache (mis. Redis tidak dikonfigurasi di dev). */
  readonly cache: HtmlCacheStore | null;
  /** Direktori aset statis hasil build (build/client). */
  readonly assetsDir: string;
  readonly cdnBaseUrl: string;
  readonly production: boolean;
  readonly scheme?: 'https' | 'http';
  readonly log?: (entry: Record<string, unknown>) => void;
  readonly now?: () => number;
}

const SITE_MEMO_MS = 30_000;
const SITE_MEMO_MAX = 1000;
/** Host tak dikenal disimpan terpisah (lebih kecil) supaya tidak menggusur situs nyata. */
const NEGATIVE_MEMO_MAX = 200;
/** Batas waktu operasi cache: Redis lambat diperlakukan seperti Redis mati (fail-open). */
const CACHE_OP_TIMEOUT_MS = 200;
const LIVE_OFFER_MAX_BYTES = 8192;
const CACHEABLE = new Set([200, 301, 410]);
const KEPT_HEADERS = ['content-type', 'location'];
const LIVE_OFFER_PATH = '/api/trpc/storefront.catalog.liveOffer';
/**
 * Alamat socket klien, disetel `main.ts` dari `socket.remoteAddress` (selalu menimpa nilai
 * kiriman klien). Hanya dipakai untuk `X-Forwarded-For` ke API.
 */
export const CLIENT_ADDR_HEADER = 'x-solva-client-addr';
/** Halaman per pengunjung (cookie token): tanpa cache HTML (kontrak R1a 09 §5.2). */
const PRIVATE_PATHS = ['/keranjang', '/checkout', '/pesanan', '/akun'];
const MIME: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.map': 'application/json',
};

type SiteLookup =
  | { kind: 'FOUND'; site: SiteInfo }
  | { kind: 'NOT_FOUND' }
  | { kind: 'SUSPENDED' }
  | { kind: 'ERROR' };

function text(status: number, body: string, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

/** Baca badan request maksimal `max` byte; `null` bila lebih. */
async function readCapped(request: Request, max: number): Promise<string | null> {
  if (request.body === null) return '';
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString('utf8');
}

function hostOf(request: Request): string {
  return new URL(request.url).hostname.toLowerCase().replace(/\.$/, '');
}

/** Path ter-decode huruf kecil (sama dengan pencocokan rute React Router). */
function decodedPath(rawPathname: string): string {
  const lower = rawPathname.toLowerCase();
  try {
    return decodeURIComponent(lower);
  } catch {
    return lower;
  }
}

/**
 * Tautan email berisi token: `/pesanan/akses/<token>` (kontrak R1a 10 §7.2) dan
 * `/akun/akses/<token>` (18 §3.2). Hanya bentuk kanonik (tanpa percent-encoding, metode
 * GET/HEAD) yang diteruskan ke React Router; bentuk lain dijawab 404 seragam tanpa memanggil
 * API, sehingga token tidak muncul di log galat rute atau di path yang tidak tersaring filter
 * log Caddy.
 */
const TOKEN_LINK_PREFIXES = ['/pesanan/akses/', '/akun/akses/'];
const TOKEN_LINK_RE = /^\/(?:pesanan|akun)\/akses\/[A-Za-z0-9_-]{43}(?:\.data)?\/?$/i;

function isTokenLinkPath(rawPathname: string): boolean {
  const path = decodedPath(rawPathname);
  return TOKEN_LINK_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function isPrivatePath(rawPathname: string): boolean {
  // Pencocokan rute React Router tidak peka huruf besar dan memakai path ter-decode, jadi
  // `/Keranjang` atau `/%6beranjang` juga halaman pribadi.
  let pathname = rawPathname.toLowerCase();
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // path rusak: biarkan apa adanya (render akan 404)
  }
  return PRIVATE_PATHS.some(
    (p) => pathname === p || pathname === `${p}.data` || pathname.startsWith(`${p}/`),
  );
}

/**
 * Respons per pengunjung tidak pernah masuk cache bersama: ber-`set-cookie`, atau rute
 * menandai `Cache-Control: no-store`/`private` (rute keranjang/checkout/pesanan), apa pun
 * bentuk path-nya.
 */
function storable(res: Response): boolean {
  if (res.headers.has('set-cookie')) return false;
  const cc = (res.headers.get('cache-control') ?? '').toLowerCase();
  return !cc.includes('no-store') && !cc.includes('private');
}

/** `X-Forwarded-For` ke API: rantai masuk + alamat socket (ADR-0046). */
function forwardedFor(request: Request): string | undefined {
  const addr = request.headers.get(CLIENT_ADDR_HEADER)?.trim();
  if (addr === undefined || addr === '') return undefined;
  const incoming = request.headers.get('x-forwarded-for')?.trim();
  return incoming === undefined || incoming === '' ? addr : `${incoming}, ${addr}`;
}

export function createStorefrontHandler(
  opts: StorefrontServerOptions,
): (request: Request) => Promise<Response> {
  const handle = createRequestHandler(opts.build, opts.production ? 'production' : 'development');
  const log = opts.log ?? ((e) => process.stdout.write(`${JSON.stringify(e)}\n`));
  const now = opts.now ?? (() => Date.now());
  const scheme = opts.scheme ?? 'https';
  const memo = new Map<string, { at: number; value: SiteLookup }>();
  const negative = new Map<string, number>();
  const inflightSites = new Map<string, Promise<SiteLookup>>();
  const inflightRenders = new Map<string, Promise<CachedPage | Response>>();
  const assetsRoot = normalize(opts.assetsDir);
  const privacy = createPrivacyRoutes({ api: opts.api, now, readCapped });

  function remember<K, V>(map: Map<K, V>, max: number, key: K, value: V): void {
    map.delete(key);
    if (map.size >= max) map.delete(map.keys().next().value as K);
    map.set(key, value);
  }

  async function fetchSite(host: string): Promise<SiteLookup> {
    const res = await opts.api.call<SiteInfo>(host, 'context.get');
    const value: SiteLookup = res.ok
      ? { kind: 'FOUND', site: res.data }
      : res.code === 'NOT_FOUND'
        ? { kind: 'NOT_FOUND' }
        : res.code === 'TENANT_SUSPENDED'
          ? { kind: 'SUSPENDED' }
          : { kind: 'ERROR' };
    if (value.kind === 'NOT_FOUND') remember(negative, NEGATIVE_MEMO_MAX, host, now());
    else if (value.kind !== 'ERROR') remember(memo, SITE_MEMO_MAX, host, { at: now(), value });
    return value;
  }

  async function site(host: string): Promise<SiteLookup> {
    const neg = negative.get(host);
    if (neg !== undefined && now() - neg < SITE_MEMO_MS) return { kind: 'NOT_FOUND' };
    const hit = memo.get(host);
    if (hit !== undefined && now() - hit.at < SITE_MEMO_MS) return hit.value;
    // Satu permintaan API per host walau banyak request bersamaan.
    let pending = inflightSites.get(host);
    if (pending === undefined) {
      pending = fetchSite(host).finally(() => inflightSites.delete(host));
      inflightSites.set(host, pending);
    }
    return pending;
  }

  function withTimeout<T>(p: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('cache timeout')), CACHE_OP_TIMEOUT_MS);
      p.then(
        (v) => {
          clearTimeout(t);
          resolve(v);
        },
        (e: unknown) => {
          clearTimeout(t);
          reject(e instanceof Error ? e : new Error(String(e)));
        },
      );
    });
  }

  async function serveAsset(pathname: string): Promise<Response | null> {
    if (!pathname.startsWith('/assets/') && pathname !== '/favicon.ico') return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return text(400, 'Bad request');
    }
    const file = normalize(join(assetsRoot, decoded));
    if (!file.startsWith(assetsRoot + sep)) return text(404, 'Not found');
    try {
      const info = await stat(file);
      if (!info.isFile()) return text(404, 'Not found');
      return new Response(await readFile(file), {
        headers: {
          'content-type': MIME[extname(file)] ?? 'application/octet-stream',
          'cache-control': pathname.startsWith('/assets/')
            ? 'public, max-age=31536000, immutable'
            : 'public, max-age=3600',
        },
      });
    } catch {
      return text(404, 'Not found');
    }
  }

  async function render(request: Request, host: string, info: SiteInfo): Promise<Response> {
    const origin = `${scheme}://${info.primaryDomain ?? host}`;
    // Di belakang Caddy socket-nya HTTP; React Router mencocokkan header Origin form POST
    // dengan origin `request.url`, jadi URL disamakan dengan skema publik.
    const reqUrl = new URL(request.url);
    if (reqUrl.protocol !== `${scheme}:`) {
      reqUrl.protocol = `${scheme}:`;
      request = new Request(reqUrl, {
        method: request.method,
        headers: request.headers,
        ...(request.body === null ? {} : { body: request.body, duplex: 'half' }),
        signal: request.signal,
      } as RequestInit);
    }
    let degraded = false;
    const res = await handle(request, {
      markDegraded: () => {
        degraded = true;
      },
      api: opts.api,
      host,
      site: info,
      origin,
      cdnBaseUrl: opts.cdnBaseUrl,
      noindex: !opts.production,
      secureCookies: scheme === 'https',
      ...(forwardedFor(request) === undefined
        ? {}
        : { forwardedFor: forwardedFor(request) as string }),
    });
    // Tenant ditangguhkan di tengah memo situs: halaman generik, tanpa data toko apa pun
    // (termasuk data hidrasi root) — 3.1.3.1.
    if (res.status === 503) {
      await res.body?.cancel();
      return text(503, 'Toko sedang tidak tersedia', { 'retry-after': '3600' });
    }
    if (degraded) {
      const out = new Response(res.body, res);
      out.headers.set('cache-control', 'no-store');
      return out;
    }
    return res;
  }

  async function toEntry(res: Response): Promise<CachedPage> {
    const h: Record<string, string> = {};
    for (const name of KEPT_HEADERS) {
      const v = res.headers.get(name);
      if (v !== null) h[name] = v;
    }
    return { s: res.status, h, b: await res.text(), t: now() };
  }

  function fromEntry(entry: CachedPage, state: 'HIT' | 'STALE' | 'MISS', head: boolean): Response {
    return new Response(head || entry.s === 301 ? null : entry.b, {
      status: entry.s,
      headers: {
        ...entry.h,
        'cache-control': 'public, max-age=0, must-revalidate',
        'x-cache': state,
      },
    });
  }

  async function store(key: string, entry: CachedPage): Promise<void> {
    if (opts.cache === null || !CACHEABLE.has(entry.s)) return;
    try {
      await withTimeout(
        opts.cache.set(key, JSON.stringify(entry), HTML_FRESH_SECONDS + HTML_STALE_SECONDS),
      );
    } catch (error) {
      log({ level: 'warn', msg: 'storefront.cache.set_failed', error: String(error) });
    }
  }

  async function lookup(key: string): Promise<CachedPage | null> {
    if (opts.cache === null) return null;
    try {
      const raw = await withTimeout(opts.cache.get(key));
      return raw === null ? null : (JSON.parse(raw) as CachedPage);
    } catch (error) {
      log({ level: 'warn', msg: 'storefront.cache.get_failed', error: String(error) });
      return null;
    }
  }

  function revalidate(key: string, url: URL, host: string, info: SiteInfo): void {
    if (opts.cache === null) return;
    const cache = opts.cache;
    void (async () => {
      try {
        if (!(await withTimeout(cache.setIfAbsent(`lock:${key}`, '1', 30)))) return;
        const res = await render(new Request(url, { headers: { host } }), host, info);
        if (!storable(res)) return;
        await store(key, await toEntry(res));
      } catch (error) {
        log({ level: 'warn', msg: 'storefront.cache.revalidate_failed', error: String(error) });
      }
    })();
  }

  async function proxyLiveOffer(request: Request, host: string): Promise<Response> {
    if (request.method !== 'POST') return text(405, 'Method not allowed', { allow: 'POST' });
    if (!(request.headers.get('content-type') ?? '').startsWith('application/json')) {
      return text(415, 'Unsupported media type');
    }
    const declared = Number(request.headers.get('content-length') ?? '0');
    if (declared > LIVE_OFFER_MAX_BYTES) return text(413, 'Payload too large');
    const raw = await readCapped(request, LIVE_OFFER_MAX_BYTES);
    if (raw === null) return text(413, 'Payload too large');
    let input: unknown;
    try {
      input = (JSON.parse(raw) as { json?: unknown }).json;
    } catch {
      return text(400, 'Bad request');
    }
    const res = await opts.api.call(host, 'catalog.liveOffer', input);
    const body = res.ok
      ? { result: { data: { json: res.data } } }
      : { error: { json: { code: res.code } } };
    return new Response(JSON.stringify(body), {
      status: res.ok ? 200 : res.status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  }

  async function respond(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const host = hostOf(request);

    if (url.pathname === LIVE_OFFER_PATH) return proxyLiveOffer(request, host);
    if (url.pathname.startsWith('/api/')) return text(404, 'Not found');
    const asset = await serveAsset(url.pathname);
    if (asset !== null) return asset;

    const lookupSite = await site(host);
    if (lookupSite.kind === 'NOT_FOUND') return text(404, 'Toko tidak ditemukan');
    if (lookupSite.kind === 'SUSPENDED')
      return text(503, 'Toko sedang tidak tersedia', { 'retry-after': '3600' });
    if (lookupSite.kind === 'ERROR') return text(502, 'Toko sedang tidak dapat dimuat');
    const info = lookupSite.site;

    if (!info.isPrimaryHost && info.primaryDomain !== null) {
      return new Response(null, {
        status: 301,
        headers: {
          location: `${scheme}://${info.primaryDomain}${url.pathname}${url.search}`,
          // Domain primer dapat berganti atau dicabut: pengalihan yang tersimpan di browser
          // membawa pengunjung ke domain lama, atau berputar antara dua host (19 §5).
          'cache-control': 'no-store',
          ...(isTokenLinkPath(url.pathname) ? { 'referrer-policy': 'no-referrer' } : {}),
        },
      });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      // CSRF: form hanya dari origin publik toko ini (skema + host + port), sama dengan
      // pemeriksaan React Router, supaya ditolak bersih dengan 403.
      const originHeader = request.headers.get('origin');
      if (originHeader !== null) {
        let originValue: string | null = null;
        try {
          originValue = originHeader === 'null' ? null : new URL(originHeader).origin;
        } catch {
          originValue = null;
        }
        if (originValue !== `${scheme}://${url.host}`) return text(403, 'Forbidden');
      }
    }
    if (url.pathname.startsWith('/privasi/')) {
      return privacy({
        request,
        url,
        host,
        origin: `${scheme}://${url.host}`,
        secure: scheme === 'https',
        forwardedFor: forwardedFor(request),
      });
    }
    if (isTokenLinkPath(url.pathname)) {
      const canonical =
        (request.method === 'GET' || request.method === 'HEAD') && TOKEN_LINK_RE.test(url.pathname);
      if (!canonical) {
        return text(404, 'Not found', {
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
        });
      }
    }
    if (isPrivatePath(url.pathname)) {
      const res = await render(request, host, info);
      const out = new Response(res.body, res);
      out.headers.set('cache-control', 'no-store');
      out.headers.set('x-cache', 'BYPASS');
      // Halaman tautan bertoken: token tidak bocor lewat Referer, juga pada 404/429 yang
      // dilempar loader.
      if (isTokenLinkPath(url.pathname)) {
        out.headers.set('referrer-policy', 'no-referrer');
      }
      return out;
    }

    const cacheable =
      (request.method === 'GET' || request.method === 'HEAD') &&
      // /cari tidak di-cache: q bebas sehingga kunci tak terbatas, sedangkan Redis berbagi
      // memori `noeviction` dengan antrean (deployment.md 13.3.3).
      url.pathname !== '/cari' &&
      !url.pathname.endsWith('.data') &&
      url.pathname !== '/__manifest' &&
      !url.searchParams.has('_routes');
    if (!cacheable) return render(request, host, info);

    const head = request.method === 'HEAD';
    const key = htmlCacheKey(info.storefrontId, host, url);
    const cached = await lookup(key);
    if (cached !== null) {
      const age = (now() - cached.t) / 1000;
      if (age <= HTML_FRESH_SECONDS) return fromEntry(cached, 'HIT', head);
      if (age <= HTML_FRESH_SECONDS + HTML_STALE_SECONDS) {
        revalidate(key, url, host, info);
        return fromEntry(cached, 'STALE', head);
      }
    }
    // Miss digabung per kunci di proses ini: banyak request bersamaan untuk halaman
    // dingin memicu satu render. URL render memakai query kanonis supaya isi cache
    // sesuai kuncinya.
    let pending = inflightRenders.get(key);
    if (pending === undefined) {
      const renderUrl = new URL(url);
      renderUrl.search = canonicalQuery(url.searchParams, url.pathname);
      pending = (async (): Promise<CachedPage | Response> => {
        const res = await render(new Request(renderUrl, { headers: { host } }), host, info);
        if (!CACHEABLE.has(res.status) || !storable(res)) return res;
        const entry = await toEntry(res);
        await store(key, entry);
        return entry;
      })().finally(() => inflightRenders.delete(key));
      inflightRenders.set(key, pending);
    }
    const result = await pending;
    if (result instanceof Response) {
      const out = new Response(result.clone().body, result);
      out.headers.set('x-cache', 'BYPASS');
      return out;
    }
    return fromEntry(result, 'MISS', head);
  }

  if (opts.production) return respond;
  // Selain production, semua jawaban `noindex`, juga robots, sitemap, aset, dan galat (13.6).
  return async (request) => {
    const res = await respond(request);
    const out = new Response(res.body, res);
    out.headers.set('x-robots-tag', 'noindex');
    return out;
  };
}
