import { useEffect, useState } from 'react';
import { useRouteLoaderData } from 'react-router';
import type { RootData } from '../root';
import { Breadcrumb } from '../components';
import { item, viewItem } from '../lib/events';
import { formatPrice, mediaSrcSet, mediaUrl, schemaPrice, truncate } from '../lib/format';
import { ProductImage, imageSizes } from '../picture';
import { page, unwrap } from '../lib/load';
import { seoMeta } from '../lib/seo';
import { track } from '../lib/tracker';
import type { Availability, LiveOffer, PageResult, Product, ShippingInfo } from '../lib/types';
import type { Route } from './+types/product';

const SCHEMA_AVAILABILITY: Record<Availability, string> = {
  IN_STOCK: 'https://schema.org/InStock',
  OUT_OF_STOCK: 'https://schema.org/OutOfStock',
};

export async function loader({ context, params }: Route.LoaderArgs) {
  const found = page(
    unwrap(
      await context.api.call<PageResult<{ product: Product; shipping?: ShippingInfo[] }>>(
        context.host,
        'catalog.product',
        { slug: params.slug },
      ),
    ),
  );
  return {
    product: found.product,
    shipping: found.shipping ?? [],
    name: context.site.name,
    origin: context.origin,
    cdnBaseUrl: context.cdnBaseUrl,
  };
}

export function meta({ data }: Route.MetaArgs) {
  if (data === undefined) return [];
  const p = data.product;
  const url = `${data.origin}/produk/${p.slug}`;
  const images = p.media.map((m) => mediaUrl(data.cdnBaseUrl, m.objectKey));
  const title =
    p.seoTitle ?? `${p.name}${p.price === null ? '' : ` – ${formatPrice(p.price)}`} | ${data.name}`;
  const crumbs = [
    ...(p.primaryCategory === null ? [] : [...p.primaryCategory.ancestors, p.primaryCategory]).map(
      (c) => ({
        name: c.name,
        item: `${data.origin}/kategori/${c.slug}`,
      }),
    ),
    { name: p.name, item: url },
  ];
  return seoMeta({
    title,
    description: p.seoDescription ?? (p.description === null ? null : truncate(p.description)),
    origin: data.origin,
    // ?varian= dan query lain → canonical ke produk (15.1).
    canonicalPath: `/produk/${p.slug}`,
    image: images[0] ?? null,
    preloadImage: images[0] ?? null,
    preload:
      p.media[0] === undefined
        ? null
        : {
            srcSet: mediaSrcSet(data.cdnBaseUrl, p.media[0], 'avif') ?? null,
            sizes: imageSizes('product', p.media[0]),
          },
    type: 'product',
    jsonLd: [
      {
        '@context': 'https://schema.org',
        '@type': 'Product',
        name: p.name,
        url,
        ...(images.length > 0 ? { image: images } : {}),
        ...(p.description === null ? {} : { description: truncate(p.description, 5000) }),
        ...(p.brandName === null ? {} : { brand: { '@type': 'Brand', name: p.brandName } }),
        ...(p.offers.length === 1 && p.offers[0] !== undefined
          ? {
              sku: p.offers[0].code,
              ...(p.offers[0].gtin13 === null ? {} : { gtin13: p.offers[0].gtin13 }),
            }
          : {}),
        offers: p.offers.map((o) => ({
          '@type': 'Offer',
          sku: o.code,
          ...(o.gtin13 === null ? {} : { gtin13: o.gtin13 }),
          price: schemaPrice(o.price),
          priceCurrency: 'IDR',
          availability: SCHEMA_AVAILABILITY[o.availability],
          url,
        })),
      },
      {
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: crumbs.map((c, i) => ({ '@type': 'ListItem', position: i + 1, ...c })),
      },
    ],
  });
}

/**
 * Harga dan stok di HTML bisa berasal dari cache (≤ 60 detik + SWR). Setelah hydration,
 * nilai terbaru diambil dari `storefront.catalog.liveOffer` (tanpa cache, 08 §3.2)
 * lewat `/api` di domain yang sama.
 */
function useLiveOffers(skuIds: readonly string[]): Map<string, LiveOffer> | null {
  const [live, setLive] = useState<Map<string, LiveOffer> | null>(null);
  const key = skuIds.join(',');
  useEffect(() => {
    if (key === '') return;
    const controller = new AbortController();
    fetch('/api/trpc/storefront.catalog.liveOffer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: { skuIds: key.split(',') } }),
      signal: controller.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { result?: { data?: { json?: LiveOffer[] } } } | null) => {
        const list = body?.result?.data?.json;
        if (Array.isArray(list)) setLive(new Map(list.map((o) => [o.skuId, o])));
      })
      .catch(() => {});
    return () => controller.abort();
  }, [key]);
  return live;
}

export default function ProductPage({ loaderData }: Route.ComponentProps) {
  // `key`: state varian dan penawaran live direset saat berpindah produk.
  return <ProductView key={loaderData.product.id} {...loaderData} />;
}

function ProductView({ product: p, shipping, cdnBaseUrl }: Route.ComponentProps['loaderData']) {
  const policies = useRouteLoaderData<RootData>('root')?.policies ?? [];
  const policy = (role: 'RETURN' | 'SHIPPING') => policies.find((x) => x.role === role);
  const returns = policy('RETURN');
  const shippingPolicy = policy('SHIPPING');
  const live = useLiveOffers(p.offers.map((o) => o.skuId));
  const offers = p.offers
    .map((o) => {
      const l = live?.get(o.skuId);
      if (live !== null && l === undefined) return null; // tidak lagi dapat dijual
      return l === undefined ? o : { ...o, price: l.price, availability: l.status };
    })
    .filter((o): o is NonNullable<typeof o> => o !== null);
  // Pilihan disimpan per SKU (bukan indeks) supaya tidak berpindah varian bila
  // penawaran live menghilangkan SKU.
  const [selectedSku, setSelectedSku] = useState<string | null>(null);
  const current = offers.find((o) => o.skuId === selectedSku) ?? offers[0];
  const hero = p.media[0];
  useEffect(() => {
    track(() =>
      current === undefined ? null : viewItem(item(current.code, p.name, current.price)),
    );
    // Ganti varian mengirim lagi; pembaruan harga live tidak.
  }, [current?.skuId]);

  return (
    <article>
      <Breadcrumb
        items={[
          { name: 'Beranda', href: '/' },
          ...(p.primaryCategory === null
            ? []
            : [
                ...p.primaryCategory.ancestors.map((a) => ({
                  name: a.name,
                  href: `/kategori/${a.slug}`,
                })),
                { name: p.primaryCategory.name, href: `/kategori/${p.primaryCategory.slug}` },
              ]),
          { name: p.name },
        ]}
      />
      <div className="product">
        <div>
          {hero === undefined ? (
            <div className="media" aria-hidden="true" />
          ) : (
            <ProductImage
              className="media"
              media={hero}
              cdnBaseUrl={cdnBaseUrl}
              box="product"
              fallbackSize={960}
              eager
              priority
            />
          )}
        </div>
        <div>
          <h1>{p.name}</h1>
          {p.brandName !== null && <p>{p.brandName}</p>}
          {current === undefined ? (
            <p className="stock-out">Produk ini sedang tidak dijual.</p>
          ) : (
            <>
              <p className="price" data-testid="price">
                {formatPrice(current.price)}
              </p>
              {offers.length > 1 && (
                <fieldset>
                  <legend>Varian</legend>
                  {offers.map((o) => (
                    <label key={o.skuId} style={{ display: 'block' }}>
                      <input
                        type="radio"
                        name="varian"
                        checked={o.skuId === current?.skuId}
                        onChange={() => setSelectedSku(o.skuId)}
                      />{' '}
                      {o.name}
                      {o.availability === 'OUT_OF_STOCK' ? ' (stok habis)' : ''}
                    </label>
                  ))}
                </fieldset>
              )}
              <p data-testid="availability">
                {current.availability === 'IN_STOCK' ? (
                  'Stok tersedia'
                ) : (
                  <span className="stock-out">Stok habis</span>
                )}
              </p>
              {/*
                Form biasa ke /keranjang (berfungsi tanpa JS). Halaman produk tetap di-cache:
                form ini tidak memuat data per pengunjung (09 §5.2).
              */}
              {current.availability === 'IN_STOCK' ? (
                <form method="post" action="/keranjang" className="add-to-cart">
                  <input type="hidden" name="intent" value="add" />
                  <input type="hidden" name="skuId" value={current.skuId} />
                  <label htmlFor="add-qty">Jumlah</label>
                  <input
                    id="add-qty"
                    name="qty"
                    type="number"
                    min={1}
                    max={999}
                    defaultValue={1}
                    inputMode="numeric"
                    required
                  />
                  <button type="submit">Tambah ke keranjang</button>
                </form>
              ) : (
                <button type="button" disabled>
                  Stok habis
                </button>
              )}
            </>
          )}
          {(shipping.length > 0 || shippingPolicy !== undefined) && (
            <section>
              <h2>Pengiriman</h2>
              <ul>
                {shipping.map((m) => (
                  <li key={m.name}>
                    {m.name}: {m.methodType === 'PICKUP' ? 'gratis' : formatPrice(m.fee)}
                  </li>
                ))}
              </ul>
              {shippingPolicy !== undefined && (
                <p>
                  <a href={`/halaman/${shippingPolicy.slug}`}>{shippingPolicy.title}</a>
                </p>
              )}
            </section>
          )}
          {returns !== undefined && (
            <p>
              <a href={`/halaman/${returns.slug}`}>{returns.title}</a>
            </p>
          )}
          {p.description !== null && (
            <section>
              <h2>Deskripsi</h2>
              <p style={{ whiteSpace: 'pre-line' }}>{p.description}</p>
            </section>
          )}
        </div>
      </div>
    </article>
  );
}
