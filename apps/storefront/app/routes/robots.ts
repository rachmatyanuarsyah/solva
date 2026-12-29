import type { Route } from './+types/robots';

/** robots.txt template (15.4). `/cari` tidak di-disallow supaya `noindex, follow` terbaca. */
export function loader({ context }: Route.LoaderArgs) {
  const body = context.noindex
    ? 'User-agent: *\nDisallow: /\n'
    : [
        'User-agent: *',
        'Allow: /',
        'Disallow: /akun',
        'Disallow: /keranjang',
        'Disallow: /checkout',
        'Disallow: /api/',
        'Disallow: /privasi/',
        '',
        `Sitemap: ${context.origin}/sitemap.xml`,
        '',
      ].join('\n');
  return new Response(body, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
