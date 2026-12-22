/**
 * `storefront.*` — kontrak R1a `08` §3.2 (FR-023, FR-024, FR-130–FR-132).
 *
 * Procedure publik, query saja, konteks dari `Host` (`storefrontProcedure`). Router
 * tipis: validasi input dan perakitan halaman di `@solva/domain` (`storefront/`).
 * Semua dipanggil lewat POST (server tidak menerima GET, `app.ts`).
 */
import {
  getCategoryPage,
  getHomePage,
  getLiveOffers,
  getProductPage,
  getSitemap,
  getStorefrontContext,
  searchStorefront,
  type StorefrontCall,
  type StorefrontSite,
} from '@solva/domain';
import { objectInput, router, storefrontProcedure } from '../trpc.js';
import type { ServerContext } from '../context.js';

type Ctx = ServerContext & { site: StorefrontSite };

function call(ctx: Ctx): StorefrontCall {
  return { pool: ctx.deps.appPool, site: ctx.site, correlationId: ctx.correlationId };
}

// Bentuk input untuk klien; nilai divalidasi domain (BAD_REQUEST bila tidak sah).
const slugInput = objectInput<{ slug: string; sort?: 'terbaru' | 'nama'; page?: number }>();
const searchInput = objectInput<{
  q: string;
  categorySlug?: string;
  sort?: 'relevansi' | 'terbaru' | 'nama';
  page?: number;
}>();
const sitemapInput = objectInput<{ page?: number }>();
const liveOfferInput = objectInput<{ skuIds: string[] }>();

export const storefrontRouter = router({
  context: router({
    get: storefrontProcedure.query(({ ctx }) => getStorefrontContext(call(ctx))),
  }),
  catalog: router({
    home: storefrontProcedure.query(({ ctx }) => getHomePage(call(ctx))),
    category: storefrontProcedure
      .input(slugInput)
      .query(({ ctx, input: i }) => getCategoryPage(call(ctx), i)),
    product: storefrontProcedure
      .input(slugInput)
      .query(({ ctx, input: i }) => getProductPage(call(ctx), i)),
    search: storefrontProcedure
      .input(searchInput)
      .query(({ ctx, input: i }) => searchStorefront(call(ctx), i)),
    sitemap: storefrontProcedure
      .input(sitemapInput)
      .query(({ ctx, input: i }) => getSitemap(call(ctx), { page: i.page })),
    liveOffer: storefrontProcedure
      .input(liveOfferInput)
      .query(({ ctx, input: i }) => getLiveOffers(call(ctx), i)),
  }),
});
