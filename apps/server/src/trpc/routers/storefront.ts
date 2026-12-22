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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyInput = any;
const input = objectInput<AnyInput>();

export const storefrontRouter = router({
  context: router({
    get: storefrontProcedure.query(({ ctx }) => getStorefrontContext(call(ctx))),
  }),
  catalog: router({
    home: storefrontProcedure.query(({ ctx }) => getHomePage(call(ctx))),
    category: storefrontProcedure
      .input(input)
      .query(({ ctx, input: i }) => getCategoryPage(call(ctx), i)),
    product: storefrontProcedure
      .input(input)
      .query(({ ctx, input: i }) => getProductPage(call(ctx), i)),
    search: storefrontProcedure
      .input(input)
      .query(({ ctx, input: i }) => searchStorefront(call(ctx), i)),
    sitemap: storefrontProcedure
      .input(input)
      .query(({ ctx, input: i }) => getSitemap(call(ctx), i)),
    liveOffer: storefrontProcedure
      .input(input)
      .query(({ ctx, input: i }) => getLiveOffers(call(ctx), i)),
  }),
});
