import { CategoryChips, ProductGrid } from '../components';
import { seoMeta } from '../lib/seo';
import { unwrap } from '../lib/load';
import type { CategoryRef, ProductCard } from '../lib/types';
import type { Route } from './+types/home';

export async function loader({ context }: Route.LoaderArgs) {
  const home = unwrap(
    await context.api.call<{
      categories: CategoryRef[];
      products: ProductCard[];
      seo?: { title: string | null; description: string | null };
    }>(context.host, 'catalog.home'),
  );
  return {
    ...home,
    name: context.site.name,
    origin: context.origin,
    cdnBaseUrl: context.cdnBaseUrl,
  };
}

export function meta({ data }: Route.MetaArgs) {
  if (data === undefined) return [];
  return seoMeta({
    title: data.seo?.title ?? data.name,
    description: data.seo?.description ?? null,
    origin: data.origin,
    canonicalPath: '/',
    jsonLd: [
      {
        '@context': 'https://schema.org',
        '@type': 'Organization',
        name: data.name,
        url: `${data.origin}/`,
      },
      {
        '@context': 'https://schema.org',
        '@type': 'WebSite',
        name: data.name,
        url: `${data.origin}/`,
        potentialAction: {
          '@type': 'SearchAction',
          target: `${data.origin}/cari?q={search_term_string}`,
          'query-input': 'required name=search_term_string',
        },
      },
    ],
  });
}

export default function Home({ loaderData }: Route.ComponentProps) {
  return (
    <>
      <h1>{loaderData.name}</h1>
      <CategoryChips categories={loaderData.categories} />
      <h2>Produk terbaru</h2>
      {loaderData.products.length === 0 ? (
        <p>Belum ada produk.</p>
      ) : (
        <ProductGrid
          products={loaderData.products}
          cdnBaseUrl={loaderData.cdnBaseUrl}
          headingLevel={3}
        />
      )}
    </>
  );
}
