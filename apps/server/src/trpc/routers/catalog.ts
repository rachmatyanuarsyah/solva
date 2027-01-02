/**
 * `catalog.*` dan `pricing.*` — kontrak R1a `02-kontrak-trpc-katalog-pricing.md` §2.
 *
 * Router tipis: semua otorisasi (permission + scope), validasi, idempotency,
 * RLS, dan event ada di handler domain (`@solva/domain`). Konteks company sudah
 * diverifikasi `companyProcedure` (langkah 1–6) sebelum handler dipanggil.
 */
import {
  activatePriceList,
  activateProduct,
  archivePriceList,
  archiveProduct,
  attachProductMedia,
  listProductMedia,
  removeProductMedia,
  reorderProductMedia,
  updateProductMedia,
  createBrand,
  createCategory,
  createPriceList,
  createProduct,
  createSku,
  createUom,
  getPriceList,
  getProduct,
  listBrands,
  listCategories,
  listPriceLists,
  listProducts,
  listUoms,
  moveCategory,
  resolvePrices,
  setPriceListItems,
  listUomConversions,
  setUomConversion,
  updateProduct,
  updateSku,
  type DomainCall,
} from '@solva/domain';
import { companyProcedure, objectInput, router } from '../trpc.js';
import type { ServerContext } from '../context.js';
import type { RequestContext } from '@solva/domain';

type Ctx = ServerContext & { request: RequestContext };

function call(ctx: Ctx): DomainCall {
  return { pool: ctx.deps.appPool, ctx: ctx.request };
}

/** Input diteruskan apa adanya ke handler, yang memvalidasinya setelah permission. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyInput = any;
const input = objectInput<AnyInput>();

export const catalogRouter = router({
  uom: router({
    list: companyProcedure.query(({ ctx }) => listUoms(call(ctx))),
    create: companyProcedure.input(input).mutation(({ ctx, input: i }) => createUom(call(ctx), i)),
  }),
  category: router({
    list: companyProcedure.query(({ ctx }) => listCategories(call(ctx))),
    create: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => createCategory(call(ctx), i)),
    move: companyProcedure.input(input).mutation(({ ctx, input: i }) => moveCategory(call(ctx), i)),
  }),
  brand: router({
    list: companyProcedure.query(({ ctx }) => listBrands(call(ctx))),
    create: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => createBrand(call(ctx), i)),
  }),
  product: router({
    list: companyProcedure.input(input).query(({ ctx, input: i }) => listProducts(call(ctx), i)),
    get: companyProcedure.input(input).query(({ ctx, input: i }) => getProduct(call(ctx), i)),
    create: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => createProduct(call(ctx), i)),
    update: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => updateProduct(call(ctx), i)),
    activate: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => activateProduct(call(ctx), i)),
    archive: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => archiveProduct(call(ctx), i)),
  }),
  media: router({
    list: companyProcedure.input(input).query(async ({ ctx, input: i }) => {
      const items = await listProductMedia(call(ctx), i);
      // Admin tidak memegang basis CDN; tanpa env, layar hanya menampilkan status.
      const base = (process.env['CDN_BASE_URL'] ?? '').replace(/\/$/, '');
      return items.map((m) => ({
        ...m,
        previewUrl:
          base === '' || m.previewKey === null
            ? null
            : `${base}/${m.previewKey.split('/').map(encodeURIComponent).join('/')}`,
      }));
    }),
    attach: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => attachProductMedia(call(ctx), i)),
    reorder: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => reorderProductMedia(call(ctx), i)),
    update: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => updateProductMedia(call(ctx), i)),
    remove: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => removeProductMedia(call(ctx), i)),
  }),
  sku: router({
    create: companyProcedure.input(input).mutation(({ ctx, input: i }) => createSku(call(ctx), i)),
    update: companyProcedure.input(input).mutation(({ ctx, input: i }) => updateSku(call(ctx), i)),
    uomConversions: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => listUomConversions(call(ctx), i)),
    setUomConversion: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => setUomConversion(call(ctx), i)),
  }),
});

export const pricingRouter = router({
  priceList: router({
    list: companyProcedure.input(input).query(({ ctx, input: i }) => listPriceLists(call(ctx), i)),
    get: companyProcedure.input(input).query(({ ctx, input: i }) => getPriceList(call(ctx), i)),
    create: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => createPriceList(call(ctx), i)),
    setItems: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => setPriceListItems(call(ctx), i)),
    activate: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => activatePriceList(call(ctx), i)),
    archive: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => archivePriceList(call(ctx), i)),
  }),
  resolve: companyProcedure.input(input).query(({ ctx, input: i }) => resolvePrices(call(ctx), i)),
});
