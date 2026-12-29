import { useEffect } from 'react';
import { Breadcrumb, Pager, ProductGrid } from '../components';
import { cardItems } from '../lib/listing';
import { viewItemList } from '../lib/events';
import { truncate } from '../lib/format';
import { page, pageParam, unwrap } from '../lib/load';
import { seoMeta } from '../lib/seo';
import { track } from '../lib/tracker';
import type { Category, Listing, PageResult } from '../lib/types';
import type { Route } from './+types/category';

export async function loader({ context, params, request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const sort = url.searchParams.get('sort') ?? undefined;
  const found = page(
    unwrap(
      await context.api.call<PageResult<Listing & { category: Category }>>(
        context.host,
        'catalog.category',
        {
          slug: params.slug,
          page: pageParam(url),
          ...(sort === undefined ? {} : { sort }),
        },
      ),
    ),
  );
  return {
    ...found,
    name: context.site.name,
    origin: context.origin,
    cdnBaseUrl: context.cdnBaseUrl,
    sort,
  };
}

export function meta({ data }: Route.MetaArgs) {
  if (data === undefined) return [];
  const c = data.category;
  const crumbs = [...c.ancestors, c];
  return seoMeta({
    title: `${c.name} | ${data.name}`,
    description: c.description === null ? null : truncate(c.description),
    origin: data.origin,
    // Sort/paginasi → canonical ke URL dasar kategori (15.1).
    canonicalPath: `/kategori/${c.slug}`,
    jsonLd: [
      {
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: crumbs.map((x, i) => ({
          '@type': 'ListItem',
          position: i + 1,
          name: x.name,
          item: `${data.origin}/kategori/${x.slug}`,
        })),
      },
    ],
  });
}

export default function CategoryPage({ loaderData }: Route.ComponentProps) {
  const c = loaderData.category;
  useEffect(() => {
    track(() => viewItemList(c.slug, cardItems(loaderData.products)));
  }, [c.slug, loaderData.page, loaderData.sort]);
  const sortQs =
    loaderData.sort === undefined ? '' : `&sort=${encodeURIComponent(loaderData.sort)}`;
  return (
    <>
      <Breadcrumb
        items={[
          { name: 'Beranda', href: '/' },
          ...c.ancestors.map((a) => ({ name: a.name, href: `/kategori/${a.slug}` })),
          { name: c.name },
        ]}
      />
      <h1>{c.name}</h1>
      {c.description !== null && <p>{c.description}</p>}
      {loaderData.products.length === 0 ? (
        <p>Belum ada produk di kategori ini.</p>
      ) : (
        <ProductGrid products={loaderData.products} cdnBaseUrl={loaderData.cdnBaseUrl} />
      )}
      <Pager
        page={loaderData.page}
        pageSize={loaderData.pageSize}
        total={loaderData.total}
        href={(n) => `/kategori/${c.slug}?page=${String(n)}${sortQs}`}
      />
    </>
  );
}
