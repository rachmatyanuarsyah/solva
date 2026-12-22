import { Pager, ProductGrid } from '../components';
import { pageParam, unwrap } from '../lib/load';
import { seoMeta } from '../lib/seo';
import type { Listing } from '../lib/types';
import type { Route } from './+types/search';

export async function loader({ context, request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const q = (url.searchParams.get('q') ?? '').trim().slice(0, 100);
  const base = {
    q,
    name: context.site.name,
    origin: context.origin,
    cdnBaseUrl: context.cdnBaseUrl,
  };
  if (q === '') return { ...base, products: [], total: 0, page: 1, pageSize: 24 };
  const result = unwrap(
    await context.api.call<Listing>(context.host, 'catalog.search', { q, page: pageParam(url) }),
  );
  return { ...base, ...result };
}

export function meta({ data }: Route.MetaArgs) {
  if (data === undefined) return [];
  return seoMeta({
    title: data.q === '' ? `Cari | ${data.name}` : `Hasil pencarian "${data.q}" | ${data.name}`,
    origin: data.origin,
    robots: 'noindex, follow',
  });
}

export default function SearchPage({ loaderData }: Route.ComponentProps) {
  const { q } = loaderData;
  return (
    <>
      <h1>{q === '' ? 'Cari produk' : `Hasil pencarian "${q}"`}</h1>
      {q !== '' && loaderData.products.length === 0 && <p>Tidak ada produk yang cocok.</p>}
      <ProductGrid products={loaderData.products} cdnBaseUrl={loaderData.cdnBaseUrl} />
      <Pager
        page={loaderData.page}
        pageSize={loaderData.pageSize}
        total={loaderData.total}
        href={(n) => `/cari?q=${encodeURIComponent(q)}&page=${String(n)}`}
      />
    </>
  );
}
