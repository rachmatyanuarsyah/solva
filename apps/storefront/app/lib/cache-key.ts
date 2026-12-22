/**
 * Kunci cache HTML storefront (kontrak R1a `08` §5). Format WAJIB sama dengan
 * `htmlCachePrefix` di `@solva/domain` (`html:{storefrontId}:`) karena worker menghapus
 * berdasarkan prefiks itu.
 */

/** Parameter pelacakan yang tidak mengubah isi halaman (dibuang dari kunci). */
const TRACKING = /^(utm_[a-z0-9_]+|gclid|fbclid|ttclid)$/i;

/** Query kanonis: parameter pelacakan dibuang, sisanya diurutkan (nama lalu nilai). */
export function canonicalQuery(search: URLSearchParams): string {
  const pairs: [string, string][] = [];
  for (const [k, v] of search) if (!TRACKING.test(k)) pairs.push([k, v]);
  pairs.sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
  );
  return new URLSearchParams(pairs).toString();
}

export function htmlCacheKey(storefrontId: string, host: string, url: URL): string {
  return `html:${storefrontId}:${host}:${url.pathname}?${canonicalQuery(url.searchParams)}`;
}

/** TTL cache HTML (architecture 7.8): segar 60 detik, stale-while-revalidate 10 menit. */
export const HTML_FRESH_SECONDS = 60;
export const HTML_STALE_SECONDS = 600;
