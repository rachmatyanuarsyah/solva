import type { ApiResult } from '../lib/api.server';
import type { Sitemap } from '../lib/types';
import type { Route } from './+types/sitemap';

const XML = { 'content-type': 'application/xml; charset=utf-8' };

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * `/sitemap.xml` (indeks bila > 10.000 URL, selain itu daftar URL) dan
 * `/sitemaps/sitemap-{n}.xml` (15.1).
 */
export async function loader({ context, params }: Route.LoaderArgs) {
  let page: number | undefined;
  if (params.file !== undefined) {
    const m = /^sitemap-([1-9][0-9]{0,3})\.xml$/.exec(params.file);
    if (m === null) return new Response('Not found', { status: 404 });
    page = Number(m[1]);
  }
  const res: ApiResult<Sitemap> = await context.api.call<Sitemap>(
    context.host,
    'catalog.sitemap',
    page === undefined ? {} : { page },
  );
  if (!res.ok) return new Response('', { status: res.code === 'TENANT_SUSPENDED' ? 503 : 502 });
  const sm = res.data;
  if (sm.kind === 'NOT_FOUND') return new Response('Not found', { status: 404 });
  if (sm.kind === 'INDEX') {
    const items = Array.from(
      { length: sm.pages },
      (_, i) =>
        `  <sitemap><loc>${esc(`${context.origin}/sitemaps/sitemap-${String(i + 1)}.xml`)}</loc></sitemap>`,
    );
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items.join('\n')}\n</sitemapindex>\n`,
      { headers: XML },
    );
  }
  const urls = sm.entries.map((e) => {
    const lastmod = e.updatedAt === null ? '' : `<lastmod>${esc(e.updatedAt)}</lastmod>`;
    return `  <url><loc>${esc(`${context.origin}${e.path}`)}</loc>${lastmod}</url>`;
  });
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`,
    { headers: XML },
  );
}
