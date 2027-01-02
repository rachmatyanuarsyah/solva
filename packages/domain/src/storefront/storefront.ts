/**
 * Application service storefront publik — kontrak R1a `08` §3.2, §4, §6, §7.
 *
 * Merakit halaman dari fungsi publik modul pemilik data (katalog, pricing, inventory,
 * CMS & SEO); tidak mengquery tabel modul lain sendiri (ADR-001). Semua baca dalam satu
 * transaksi READ ONLY berkonteks storefront (`withStorefrontContext`).
 *
 * Tidak pernah mengembalikan cost atau angka stok: hanya harga list dan status
 * ketersediaan.
 */
import type { Pool, PoolClient } from 'pg';
import { AppError, isUuid } from '@solva/shared';
import {
  filterSellableSkus,
  findPublicCategoryBySlug,
  findPublicProductBySlug,
  listPublicCategories,
  listPublicProducts,
  listPublicSitemapEntries,
  searchPublicProducts,
} from '../catalog/public.js';
import type {
  PublicCategory,
  PublicCategoryRef,
  PublicMedia,
  PublicProduct,
  PublicProductCard,
  PublicSku,
  PublicSkuRef,
  PublicSort,
  SitemapEntry,
} from '../catalog/public.js';
import { resolvePricesInTx } from '../pricing/pricing.js';
import { getAvailability, resolveSellableWarehouses } from '../inventory/reservations.js';
import { readWarehousePriority } from '../registry/parameters.js';
import { findRedirect } from '../seo/redirects.js';
import {
  findPublicContent,
  listContentSitemapEntries,
  listPolicyLinks,
  listPublicArticles,
  readPublicSeo,
} from '../cms/public.js';
import type { PolicyLink, PublicContent, PublicContentCard } from '../cms/public.js';
import { listCheckoutShippingMethods } from '../fulfillment/shipping-methods.js';
import { getStorefrontInfo, withStorefrontContext } from './sites.js';
import type { StorefrontInfo, StorefrontSite } from './sites.js';

export const STOREFRONT_PAGE_SIZE = 24;
export const SITEMAP_PAGE_SIZE = 10_000;
const MAX_PAGE = 1000;
const MAX_LIVE_OFFER_SKUS = 50;
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export type Availability = 'IN_STOCK' | 'OUT_OF_STOCK';

export interface StorefrontCall {
  readonly pool: Pool;
  readonly site: StorefrontSite;
  readonly correlationId: string;
  /** Waktu resolusi harga; default sekarang (uji memakai nilai tetap). */
  readonly at?: Date;
}

export interface ProductCardView {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly image: PublicMedia | null;
  /** Harga terendah di antara SKU dapat dijual (string desimal). */
  readonly price: string | null;
  /** Kode SKU pemilik harga itu: `item_id` analytics (16.3). */
  readonly skuCode: string | null;
  readonly availability: Availability;
}

export interface SkuOfferView {
  readonly skuId: string;
  readonly code: string;
  readonly name: string;
  readonly gtin13: string | null;
  readonly price: string;
  readonly availability: Availability;
}

export interface ProductView {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly description: string | null;
  readonly seoTitle: string | null;
  readonly seoDescription: string | null;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly brandName: string | null;
  readonly primaryCategory: PublicCategory | null;
  readonly media: readonly PublicMedia[];
  readonly offers: readonly SkuOfferView[];
  readonly price: string | null;
  readonly availability: Availability;
  readonly updatedAt: string;
}

export interface ShippingInfo {
  readonly name: string;
  readonly methodType: string;
  /** String desimal. */
  readonly fee: string;
}

export type PageResult<T> =
  | ({ readonly kind: 'FOUND' } & T)
  | { readonly kind: 'REDIRECT'; readonly to: string }
  | { readonly kind: 'GONE' }
  | { readonly kind: 'NOT_FOUND' };

export interface ListingPage {
  readonly products: readonly ProductCardView[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
}

export interface LiveOffer {
  readonly skuId: string;
  readonly price: string;
  readonly status: Availability;
}

export type SitemapResult =
  | { readonly kind: 'INDEX'; readonly pages: number }
  | { readonly kind: 'URLS'; readonly entries: readonly SitemapEntry[] };

// ---------------------------------------------------------------------------
// Validasi input (kontrak §3.2: input tidak valid → BAD_REQUEST)
// ---------------------------------------------------------------------------
function bad(call: StorefrontCall, message: string): AppError {
  return new AppError('BAD_REQUEST', message, call.correlationId);
}

function slugOf(call: StorefrontCall, slug: unknown): string {
  if (typeof slug !== 'string' || slug.length > 200 || !SLUG_RE.test(slug)) {
    throw bad(call, 'Slug tidak sah');
  }
  return slug;
}

function pageOf(call: StorefrontCall, page: unknown): number {
  if (page === undefined || page === null) return 1;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1 || page > MAX_PAGE) {
    throw bad(call, 'Halaman tidak sah');
  }
  return page;
}

function sortOf<S extends PublicSort>(
  call: StorefrontCall,
  sort: unknown,
  allowed: readonly S[],
  fallback: S,
): S {
  if (sort === undefined || sort === null) return fallback;
  if (typeof sort !== 'string' || !(allowed as readonly string[]).includes(sort)) {
    throw bad(call, 'Urutan tidak sah');
  }
  return sort as S;
}

// ---------------------------------------------------------------------------
// Perakitan harga + ketersediaan
// ---------------------------------------------------------------------------
export interface Offer {
  readonly price: string;
  readonly availability: Availability;
}

export async function offersFor(
  tx: PoolClient,
  call: StorefrontCall,
  skus: readonly Pick<PublicSkuRef, 'id' | 'trackInventory'>[],
): Promise<Map<string, Offer>> {
  const out = new Map<string, Offer>();
  if (skus.length === 0) return out;
  const at = call.at ?? new Date();
  const prices = await resolvePricesInTx(tx, {
    skuIds: skus.map((s) => s.id),
    channelId: call.site.channelId,
    at,
  });
  const tracked = skus.filter((s) => s.trackInventory).map((s) => s.id);
  const inStock = new Set<string>();
  if (tracked.length > 0) {
    // Σ daftar gudang efektif storefront (prioritas fulfillment, `08` §4.3, `11` §3).
    const priority = await readWarehousePriority(tx, call.site.storefrontId);
    const warehouses = await resolveSellableWarehouses(tx, priority.warehouseIds);
    if (warehouses.length > 0) {
      const rows = await getAvailability(tx, { skuIds: tracked, warehouseIds: warehouses });
      // Tersedia bila salah satu gudang dalam daftar punya sisa > 0; pool negatif (on-hand di
      // bawah reservasi) tidak menutupi stok gudang lain, sama dengan alokasi (`11` §3).
      for (const r of rows) if (Number(r.available) > 0) inStock.add(r.skuId);
    }
  }
  const trackedSet = new Set(tracked);
  for (const p of prices) {
    if (!p.sellable) continue;
    out.set(p.skuId, {
      price: p.price,
      availability: !trackedSet.has(p.skuId) || inStock.has(p.skuId) ? 'IN_STOCK' : 'OUT_OF_STOCK',
    });
  }
  return out;
}

function minPrice(values: readonly string[]): string | null {
  let best: string | null = null;
  for (const v of values) if (best === null || Number(v) < Number(best)) best = v;
  return best;
}

async function cardsView(
  tx: PoolClient,
  call: StorefrontCall,
  cards: readonly PublicProductCard[],
): Promise<ProductCardView[]> {
  const offers = await offersFor(
    tx,
    call,
    cards.flatMap((c) => c.skus),
  );
  return cards.map((c) => {
    const own = c.skus.map((s) => offers.get(s.id)).filter((o): o is Offer => o !== undefined);
    const price = minPrice(own.map((o) => o.price));
    return {
      id: c.id,
      name: c.name,
      slug: c.slug,
      image: c.image,
      price,
      skuCode:
        c.skus.find((s) => price !== null && offers.get(s.id)?.price === price)?.code ?? null,
      availability: own.some((o) => o.availability === 'IN_STOCK') ? 'IN_STOCK' : 'OUT_OF_STOCK',
    };
  });
}

async function productView(
  tx: PoolClient,
  call: StorefrontCall,
  product: PublicProduct,
): Promise<ProductView> {
  const offers = await offersFor(tx, call, product.skus);
  const skuOffers: SkuOfferView[] = [];
  for (const s of product.skus) {
    const o = offers.get(s.id);
    if (o === undefined) continue;
    skuOffers.push({
      skuId: s.id,
      code: s.code,
      name: s.name,
      gtin13: s.gtin13,
      price: o.price,
      availability: o.availability,
    });
  }
  return {
    id: product.id,
    name: product.name,
    slug: product.slug,
    description: product.description,
    seoTitle: product.seoTitle,
    seoDescription: product.seoDescription,
    attributes: product.attributes,
    brandName: product.brandName,
    primaryCategory: product.primaryCategory,
    media: product.media,
    offers: skuOffers,
    price: minPrice(skuOffers.map((o) => o.price)),
    availability: skuOffers.some((o) => o.availability === 'IN_STOCK')
      ? 'IN_STOCK'
      : 'OUT_OF_STOCK',
    updatedAt: product.updatedAt,
  };
}

async function redirectOr404(
  tx: PoolClient,
  call: StorefrontCall,
  path: string,
): Promise<{ kind: 'REDIRECT'; to: string } | { kind: 'GONE' } | { kind: 'NOT_FOUND' }> {
  const hit = await findRedirect(tx, { storefrontId: call.site.storefrontId, path });
  if (hit === null) return { kind: 'NOT_FOUND' };
  return hit.status === 301 ? { kind: 'REDIRECT', to: hit.to } : { kind: 'GONE' };
}

const run = <T>(call: StorefrontCall, fn: (tx: PoolClient) => Promise<T>): Promise<T> =>
  withStorefrontContext(call.pool, call.site, call.correlationId, fn);

// ---------------------------------------------------------------------------
// Procedure (kontrak §3.2)
// ---------------------------------------------------------------------------
export function getStorefrontContext(call: StorefrontCall): Promise<StorefrontInfo> {
  return run(call, (tx) => getStorefrontInfo(tx, call.site));
}

export function getHomePage(call: StorefrontCall): Promise<{
  categories: PublicCategoryRef[];
  products: ProductCardView[];
  seo: { title: string | null; description: string | null };
}> {
  return run(call, async (tx) => {
    const categories = await listPublicCategories(tx);
    const latest = await listPublicProducts(tx, {
      channelId: call.site.channelId,
      at: call.at ?? new Date(),
      sort: 'terbaru',
      offset: 0,
      limit: STOREFRONT_PAGE_SIZE,
      withTotal: false,
    });
    const seo = await readPublicSeo(tx, call.site.storefrontId);
    return {
      categories,
      products: await cardsView(tx, call, latest.items),
      seo: { title: seo.homeTitle, description: seo.homeDescription },
    };
  });
}

export async function getCategoryPage(
  call: StorefrontCall,
  input: { slug: unknown; sort?: unknown; page?: unknown },
): Promise<PageResult<ListingPage & { category: PublicCategory }>> {
  const slug = slugOf(call, input.slug);
  const sort = sortOf(call, input.sort, ['terbaru', 'nama'] as const, 'terbaru');
  const page = pageOf(call, input.page);
  return run(call, async (tx) => {
    const found = await findPublicCategoryBySlug(tx, slug);
    // INACTIVE: dapat aktif lagi, jadi 404 tanpa melihat redirect (08 §3.2).
    if (found.kind === 'INACTIVE') return { kind: 'NOT_FOUND' };
    if (found.kind === 'NOT_FOUND') return redirectOr404(tx, call, `/kategori/${slug}`);
    const list = await listPublicProducts(tx, {
      channelId: call.site.channelId,
      at: call.at ?? new Date(),
      categoryId: found.category.id,
      sort,
      offset: (page - 1) * STOREFRONT_PAGE_SIZE,
      limit: STOREFRONT_PAGE_SIZE,
    });
    return {
      kind: 'FOUND',
      category: found.category,
      products: await cardsView(tx, call, list.items),
      total: list.total,
      page,
      pageSize: STOREFRONT_PAGE_SIZE,
    };
  });
}

export async function getProductPage(
  call: StorefrontCall,
  input: { slug: unknown },
): Promise<PageResult<{ product: ProductView; shipping: ShippingInfo[] }>> {
  const slug = slugOf(call, input.slug);
  return run(call, async (tx) => {
    const found = await findPublicProductBySlug(tx, {
      slug,
      channelId: call.site.channelId,
      at: call.at ?? new Date(),
    });
    if (found.kind === 'SELLABLE') {
      // Ongkir ada di HTML awal (seo 15.4).
      const methods = await listCheckoutShippingMethods(tx, call.site.storefrontId);
      return {
        kind: 'FOUND',
        product: await productView(tx, call, found.product),
        shipping: methods.map((m) => ({ name: m.name, methodType: m.methodType, fee: m.fee })),
      };
    }
    if (found.kind === 'NOT_SELLABLE') {
      // 15.1: diarsipkan/tanpa harga → 301 ke kategori utama ACTIVE, selain itu 410.
      return found.primaryCategorySlug === null
        ? { kind: 'GONE' }
        : { kind: 'REDIRECT', to: `/kategori/${found.primaryCategorySlug}` };
    }
    return redirectOr404(tx, call, `/produk/${slug}`);
  });
}

export async function searchStorefront(
  call: StorefrontCall,
  input: { q: unknown; categorySlug?: unknown; sort?: unknown; page?: unknown },
): Promise<ListingPage> {
  const q = typeof input.q === 'string' ? input.q.trim() : '';
  if (q.length < 1 || q.length > 100) throw bad(call, 'Kata kunci 1–100 karakter');
  const sort = sortOf(call, input.sort, ['relevansi', 'terbaru', 'nama'] as const, 'relevansi');
  const page = pageOf(call, input.page);
  const categorySlug =
    input.categorySlug === undefined || input.categorySlug === null
      ? undefined
      : slugOf(call, input.categorySlug);
  return run(call, async (tx) => {
    let categoryId: string | undefined;
    if (categorySlug !== undefined) {
      const c = await findPublicCategoryBySlug(tx, categorySlug);
      if (c.kind !== 'FOUND') {
        return { products: [], total: 0, page, pageSize: STOREFRONT_PAGE_SIZE };
      }
      categoryId = c.category.id;
    }
    const list = await searchPublicProducts(tx, {
      channelId: call.site.channelId,
      at: call.at ?? new Date(),
      q,
      ...(categoryId === undefined ? {} : { categoryId }),
      sort,
      offset: (page - 1) * STOREFRONT_PAGE_SIZE,
      limit: STOREFRONT_PAGE_SIZE,
    });
    return {
      products: await cardsView(tx, call, list.items),
      total: list.total,
      page,
      pageSize: STOREFRONT_PAGE_SIZE,
    };
  });
}

/**
 * Jendela entri katalog untuk halaman sitemap `page` (1-based). Beranda menempati slot
 * pertama halaman 1, sehingga halaman 1 memuat `pageSize - 1` entri katalog.
 */
export function sitemapWindow(
  page: number,
  pageSize: number,
): { readonly offset: number; readonly limit: number } {
  return page === 1
    ? { offset: 0, limit: pageSize - 1 }
    : { offset: (page - 1) * pageSize - 1, limit: pageSize };
}

export type SitemapPageResult = SitemapResult | { readonly kind: 'NOT_FOUND' };

/**
 * Sitemap (15.1): tanpa `page` dan > 10.000 URL → indeks; dengan `page` → URL halaman
 * itu; `page` di luar jumlah halaman → NOT_FOUND. Beranda (`/`, tanpa `lastmod`) selalu
 * entri pertama halaman 1.
 */
export async function getSitemap(
  call: StorefrontCall,
  input: { page?: unknown } = {},
  pageSize: number = SITEMAP_PAGE_SIZE,
): Promise<SitemapPageResult> {
  const requested =
    input.page === undefined || input.page === null ? null : pageOf(call, input.page);
  return run(call, async (tx) => {
    const page = requested ?? 1;
    const window = sitemapWindow(page, pageSize);
    const list = await listPublicSitemapEntries(tx, {
      channelId: call.site.channelId,
      at: call.at ?? new Date(),
      ...window,
    });
    // Konten menyusul sesudah katalog, di jendela yang sama.
    const content = await listContentSitemapEntries(tx, {
      storefrontId: call.site.storefrontId,
      offset: Math.max(0, window.offset - list.total),
      limit: window.limit - list.items.length,
    });
    const pages = Math.max(1, Math.ceil((list.total + content.total + 1) / pageSize));
    if (requested === null && pages > 1) return { kind: 'INDEX', pages };
    if (page > pages) return { kind: 'NOT_FOUND' };
    const home: SitemapEntry[] = page === 1 ? [{ path: '/', updatedAt: null }] : [];
    return { kind: 'URLS', entries: [...home, ...list.items, ...content.items] };
  });
}

/** Dipakai setiap halaman (footer) dan robots.txt. */
export function getStorefrontShell(
  call: StorefrontCall,
): Promise<{ policies: PolicyLink[]; blockAiCrawlers: boolean }> {
  return run(call, async (tx) => ({
    policies: await listPolicyLinks(tx, call.site.storefrontId),
    blockAiCrawlers: (await readPublicSeo(tx, call.site.storefrontId)).blockAiCrawlers,
  }));
}

export function getArticleList(
  call: StorefrontCall,
  input: { page?: unknown },
): Promise<{ articles: PublicContentCard[]; total: number; page: number; pageSize: number }> {
  const page = pageOf(call, input.page);
  return run(call, async (tx) => {
    const list = await listPublicArticles(tx, {
      storefrontId: call.site.storefrontId,
      offset: (page - 1) * STOREFRONT_PAGE_SIZE,
      limit: STOREFRONT_PAGE_SIZE,
    });
    return { articles: list.items, total: list.total, page, pageSize: STOREFRONT_PAGE_SIZE };
  });
}

export async function getContentPage(
  call: StorefrontCall,
  kind: 'PAGE' | 'ARTICLE',
  input: { slug: unknown },
): Promise<PageResult<{ content: PublicContent }>> {
  const slug = slugOf(call, input.slug);
  return run(call, async (tx) => {
    const content = await findPublicContent(tx, {
      storefrontId: call.site.storefrontId,
      kind,
      slug,
    });
    if (content !== null) return { kind: 'FOUND', content };
    return redirectOr404(tx, call, `${kind === 'PAGE' ? '/halaman' : '/blog'}/${slug}`);
  });
}

/** Data volatil, tanpa cache (7.8): harga + status per SKU dapat dijual company ini. */
export async function getLiveOffers(
  call: StorefrontCall,
  input: { skuIds: unknown },
): Promise<LiveOffer[]> {
  const ids = input.skuIds;
  if (
    !Array.isArray(ids) ||
    ids.length < 1 ||
    ids.length > MAX_LIVE_OFFER_SKUS ||
    !ids.every((id) => typeof id === 'string' && isUuid(id)) ||
    new Set(ids.map((id: string) => id.toLowerCase())).size !== ids.length
  ) {
    throw bad(call, `skuIds: 1–${MAX_LIVE_OFFER_SKUS} UUID unik`);
  }
  return run(call, async (tx) => {
    const skus = await filterSellableSkus(tx, {
      channelId: call.site.channelId,
      at: call.at ?? new Date(),
      skuIds: (ids as string[]).map((id) => id.toLowerCase()),
    });
    const offers = await offersFor(tx, call, skus);
    return skus
      .map((s) => ({ s, o: offers.get(s.id) }))
      .filter((x): x is { s: PublicSku; o: Offer } => x.o !== undefined)
      .map(({ s, o }) => ({ skuId: s.id, price: o.price, status: o.availability }));
  });
}
