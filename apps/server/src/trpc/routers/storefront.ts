/**
 * `storefront.*` — kontrak R1a `08` §3.2 (FR-023, FR-024, FR-130–FR-132).
 *
 * Procedure publik, konteks dari `Host` (`storefrontProcedure`): query katalog/cart/order
 * dan mutation checkout, cart, batal pesanan, serta tukar tautan email (10 §7.2). Router
 * tipis: validasi input dan perakitan halaman di `@solva/domain` (`storefront/`).
 * Semua dipanggil lewat POST (server tidak menerima GET, `app.ts`).
 */
import {
  cancelGuestOrder,
  checkConsent,
  enforceRateLimit,
  getCart,
  getArticleList,
  getCategoryPage,
  getContentPage,
  getStorefrontShell,
  getCheckoutOptions,
  getConsentSettings,
  placeGuestOrder,
  viewGuestOrder,
  recordConsent,
  withdrawGuestOrderConsent,
  redeemOrderLink,
  getHomePage,
  getLiveOffers,
  getProductPage,
  getSitemap,
  getStorefrontContext,
  searchStorefront,
  setCartLine,
  isCartTokenShape,
  type CaptchaVerifier,
  type RecordConsentInput,
  type StorefrontCall,
  type StorefrontSite,
  type CustomerSession,
} from '@solva/domain';
import { objectInput, router, storefrontProcedure } from '../trpc.js';
import { storefrontAccountRouter } from './storefront-account.js';
import type { ServerContext } from '../context.js';
import { clientAddress } from '../client-ip.js';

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
const cartInput = objectInput<{ cartToken?: string }>();
const setLineInput = objectInput<{ cartToken?: string; skuId: string; qty: number }>();
// Bentuk lengkap divalidasi domain (kontrak R1a 09 §4.1).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const checkoutInput = objectInput<any>();
const orderViewInput = objectInput<{ orderToken: string }>();

/**
 * ADR-0046: `cart.setLine` dibatasi per alamat klien dan per cart token. Alamat klien dari
 * aturan ADR-0045 (`apps/storefront` termasuk proxy tepercaya dan menambahkan
 * `X-Forwarded-For`).
 */
/** Akun sesi customer, atau `null` untuk tamu (kontrak R1a `18` §5). */
function accountOf(ctx: object): string | null {
  return (ctx as { customer?: CustomerSession | null }).customer?.customerAccountId ?? null;
}

function captchaOf(ctx: Ctx): { captcha?: CaptchaVerifier } {
  return ctx.deps.captcha === undefined ? {} : { captcha: ctx.deps.captcha };
}

function throttleCartWrite(ctx: Ctx, cartToken: unknown): void {
  const limiter = ctx.deps.authDeps.rateLimiter;
  enforceRateLimit(
    limiter,
    'storefront.cart.ip',
    clientAddress(ctx.req, ctx.deps.trustedProxies),
    ctx.correlationId,
  );
  if (isCartTokenShape(cartToken)) {
    enforceRateLimit(limiter, 'storefront.cart.token', cartToken, ctx.correlationId);
  }
}

export const storefrontRouter = router({
  account: storefrontAccountRouter,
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
  /** Kontrak R1a `20` §4. */
  content: router({
    shell: storefrontProcedure.query(({ ctx }) => getStorefrontShell(call(ctx))),
    articles: storefrontProcedure
      .input(sitemapInput)
      .query(({ ctx, input: i }) => getArticleList(call(ctx), i)),
    article: storefrontProcedure
      .input(slugInput)
      .query(({ ctx, input: i }) => getContentPage(call(ctx), 'ARTICLE', i)),
    page: storefrontProcedure
      .input(slugInput)
      .query(({ ctx, input: i }) => getContentPage(call(ctx), 'PAGE', i)),
  }),
  /** Kontrak R1a `09` §3.1, §4. Token dikirim `apps/storefront` dari cookie httpOnly. */
  checkout: router({
    options: storefrontProcedure
      .input(cartInput)
      .query(({ ctx, input: i }) =>
        getCheckoutOptions({ ...call(ctx), ...captchaOf(ctx) }, i, accountOf(ctx)),
      ),
  }),
  order: router({
    checkout: storefrontProcedure.input(checkoutInput).mutation(({ ctx, input: i }) => {
      const clientIp = clientAddress(ctx.req, ctx.deps.trustedProxies);
      const limiter = ctx.deps.authDeps.rateLimiter;
      // Porsi bucket SEBELUM permintaan ini (09 §6 "sudah memakai ≥ 50%").
      const usage = limiter.usage('storefront.checkout.ip', clientIp);
      enforceRateLimit(limiter, 'storefront.checkout.ip', clientIp, ctx.correlationId);
      const account = accountOf(ctx);
      return placeGuestOrder(
        {
          ...call(ctx),
          ...(account === null ? {} : { accountId: account }),
          ...captchaOf(ctx),
          secrets: ctx.deps.checkoutSecrets,
          clientIp,
          // Captcha ADAPTIVE (09 §6) + pencocokan hostname Turnstile (10 §10).
          checkoutBucketUsage: usage,
          ...(ctx.req.headers.host === undefined ? {} : { requestHost: ctx.req.headers.host }),
        },
        i,
      );
    }),
    view: storefrontProcedure
      .input(orderViewInput)
      .query(({ ctx, input: i }) => viewGuestOrder(call(ctx), i)),
    // Kontrak R1a 10 §6.3, ADR-0047: batal pesanan oleh customer (token), dibatasi per alamat.
    cancel: storefrontProcedure.input(orderViewInput).mutation(({ ctx, input: i }) => {
      enforceRateLimit(
        ctx.deps.authDeps.rateLimiter,
        'storefront.order_action.ip',
        clientAddress(ctx.req, ctx.deps.trustedProxies),
        ctx.correlationId,
      );
      return cancelGuestOrder(call(ctx), i);
    }),
    // Kontrak R1a 10 §7.2: tukar tautan email; bucket ADR-0047 yang sama dengan batal.
    redeemLink: storefrontProcedure.input(orderViewInput).mutation(({ ctx, input: i }) => {
      enforceRateLimit(
        ctx.deps.authDeps.rateLimiter,
        'storefront.order_action.ip',
        clientAddress(ctx.req, ctx.deps.trustedProxies),
        ctx.correlationId,
      );
      return redeemOrderLink(call(ctx), i);
    }),
  }),
  /** Kontrak R1a `17` §3, §6: consent pengunjung. Subjek dibuat server, bukan klien. */
  consent: router({
    settings: storefrontProcedure.query(({ ctx }) =>
      getConsentSettings({ ...call(ctx), environment: ctx.deps.analytics.environment }),
    ),
    check: storefrontProcedure
      .input(objectInput<{ subjectRef: string }>())
      .query(({ ctx, input }) => {
        enforceRateLimit(
          ctx.deps.authDeps.rateLimiter,
          'storefront.consent.check.ip',
          clientAddress(ctx.req, ctx.deps.trustedProxies),
          ctx.correlationId,
        );
        return checkConsent(call(ctx), input);
      }),
    record: storefrontProcedure
      .input(objectInput<RecordConsentInput>())
      .mutation(({ ctx, input }) =>
        recordConsent(
          {
            ...call(ctx),
            environment: ctx.deps.analytics.environment,
            throttle: (kind) =>
              enforceRateLimit(
                ctx.deps.authDeps.rateLimiter,
                kind === 'grant' ? 'storefront.consent.grant.ip' : 'storefront.consent.refuse.ip',
                clientAddress(ctx.req, ctx.deps.trustedProxies),
                ctx.correlationId,
              ),
          },
          input,
        ),
      ),
    withdrawForOrder: storefrontProcedure
      .input(orderViewInput)
      .mutation(({ ctx, input }) => withdrawGuestOrderConsent(call(ctx), input)),
  }),
  cart: router({
    get: storefrontProcedure
      .input(cartInput)
      .query(({ ctx, input: i }) => getCart(call(ctx), i, accountOf(ctx))),
    setLine: storefrontProcedure.input(setLineInput).mutation(({ ctx, input: i }) => {
      const account = accountOf(ctx);
      throttleCartWrite(ctx, account === null ? i.cartToken : undefined);
      if (account !== null) {
        const limiter = ctx.deps.authDeps.rateLimiter;
        enforceRateLimit(limiter, 'storefront.account.cart', account, ctx.correlationId);
      }
      return setCartLine(call(ctx), i, account);
    }),
  }),
});
