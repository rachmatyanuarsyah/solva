/**
 * Kunci cache HTML storefront (kontrak R1a `08` §5). Format WAJIB sama dengan
 * `htmlCachePrefix` di `@solva/domain` (`html:{storefrontId}:`) karena worker menghapus
 * berdasarkan prefiks itu.
 */

/**
 * Parameter yang benar-benar dibaca loader per jenis halaman. Parameter lain (termasuk
 * pelacakan `utm_*`, `gclid`, `fbclid`, `ttclid`) tidak mengubah isi halaman, jadi dibuang
 * dari kunci: query acak tidak dapat memaksa render baru atau mengisi Redis.
 */
function allowedParams(pathname: string): readonly string[] {
  if (pathname === '/cari') return ['q', 'page', 'sort', 'kategori'];
  if (pathname.startsWith('/kategori/')) return ['page', 'sort'];
  if (pathname === '/blog') return ['page'];
  return [];
}

/** Query kanonis: hanya parameter yang dibaca halaman, diurutkan (nama lalu nilai). */
export function canonicalQuery(search: URLSearchParams, pathname = '/'): string {
  const allowed = allowedParams(pathname);
  const pairs: [string, string][] = [];
  for (const [k, v] of search) if (allowed.includes(k)) pairs.push([k, v]);
  pairs.sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
  );
  return new URLSearchParams(pairs).toString();
}

export function htmlCacheKey(storefrontId: string, host: string, url: URL): string {
  return `html:${storefrontId}:${host}:${url.pathname}?${canonicalQuery(url.searchParams, url.pathname)}`;
}

/** TTL cache HTML (architecture 7.8): segar 60 detik, stale-while-revalidate 10 menit. */
export const HTML_FRESH_SECONDS = 60;
export const HTML_STALE_SECONDS = 600;
