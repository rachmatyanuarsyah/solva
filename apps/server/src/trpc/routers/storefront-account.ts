/**
 * `storefront.account.*` — kontrak R1a `18` §8 (FR-025, FR-030; DEF-R1A-151).
 *
 * Router tipis: batas laju per alamat (§4.1) dan captcha di sini, aturan lain di
 * `@solva/domain` (`customer/`). Token sesi hanya lewat header `Authorization`.
 */
import { randomUUID } from 'node:crypto';
import {
  auditClientHash,
  cancelAccountOrder,
  changeCustomerPassword,
  claimOrders,
  listAccountOrders,
  listClaimableOrders,
  viewAccountOrder,
  withdrawAccountOrderConsent,
  createAccessRequest,
  customerEmailOf,
  deleteCustomerAddress,
  enforceRateLimit,
  getAccessInfo,
  getCustomerProfile,
  listCustomerAddresses,
  loginCustomer,
  logoutCustomer,
  normalizeHost,
  saveCustomerAddress,
  setCustomerPassword,
  updateCustomerProfile,
  type CustomerAuthCall,
  type CustomerSession,
  type SaveAddressInput,
  type SetPasswordInput,
  type StorefrontSite,
} from '@solva/domain';
import { AppError } from '@solva/shared';
import { customerProcedure, objectInput, router, storefrontProcedure } from '../trpc.js';
import type { ServerContext } from '../context.js';
import { clientAddress } from '../client-ip.js';

type Ctx = ServerContext & { site: StorefrontSite };

/** Action widget untuk permintaan tautan dan masuk (`18` §4.1). */
export const ACCOUNT_CAPTCHA_ACTION = 'account';
/** Captcha wajib mulai permintaan ke-5 dari satu alamat dalam 10 menit. */
const CAPTCHA_FROM_USAGE = 4 / 10;

function call(ctx: Ctx): CustomerAuthCall {
  const clientIp = clientAddress(ctx.req, ctx.deps.trustedProxies);
  const agent = ctx.req.headers['user-agent'];
  const secrets = ctx.deps.checkoutSecrets;
  return {
    pool: ctx.deps.appPool,
    site: ctx.site,
    correlationId: ctx.correlationId,
    limiter: ctx.deps.authDeps.rateLimiter,
    clientIp,
    client: {
      ipHash: auditClientHash(secrets, 'IP', clientIp),
      userAgentHash: agent === undefined ? null : auditClientHash(secrets, 'USER_AGENT', agent),
    },
  };
}

function throttleAuth(ctx: Ctx): void {
  enforceRateLimit(
    ctx.deps.authDeps.rateLimiter,
    'storefront.account.auth.ip',
    clientAddress(ctx.req, ctx.deps.trustedProxies),
    ctx.correlationId,
  );
}

/** Verifikasi Turnstile di luar transaksi (`10` §10), dengan action dan hostname toko. */
async function verifyCaptcha(ctx: Ctx, token: unknown): Promise<void> {
  const verifier = ctx.deps.captcha;
  if (verifier === undefined) return;
  // Site key ikut di galat: halaman baru menampilkan widget sesudah server memintanya.
  const fail = (): never => {
    throw new AppError('VALIDATION_FAILED', 'Verifikasi captcha gagal', ctx.correlationId, {
      fieldErrors: { captchaToken: ['Verifikasi captcha gagal; ulangi'] },
      captchaSiteKey: verifier.siteKey,
    });
  };
  if (typeof token !== 'string' || token === '' || token.length > 4096) fail();
  let verdict;
  try {
    verdict = await verifier.verify(
      token as string,
      clientAddress(ctx.req, ctx.deps.trustedProxies),
      randomUUID(),
    );
  } catch (error) {
    process.stderr.write(
      `[${ctx.correlationId}] captcha: ${error instanceof Error ? error.message : 'Error'}\n`,
    );
    throw new AppError(
      'PROVIDER_UNAVAILABLE',
      'Verifikasi sedang tidak tersedia; coba lagi',
      ctx.correlationId,
    );
  }
  if (!verdict.ok) fail();
  if (verifier.testMode === true) return;
  const expected = normalizeHost(ctx.req.headers.host);
  if (expected === null || normalizeHost(verdict.hostname) !== expected) fail();
  if (verdict.action !== ACCOUNT_CAPTCHA_ACTION) fail();
}

/** Klaim dan batal: bucket yang sama dengan batal tamu (`18` §4.1). */
function throttleOrderAction(ctx: Ctx): void {
  enforceRateLimit(
    ctx.deps.authDeps.rateLimiter,
    'storefront.order_action.ip',
    clientAddress(ctx.req, ctx.deps.trustedProxies),
    ctx.correlationId,
  );
}

const pageInput = objectInput<{ page?: number }>();
const orderInput = objectInput<{ orderNumber: string }>();
const claimInput = objectInput<{ orderNumbers: string[] }>();
const requestInput = objectInput<{ email: string; captchaToken?: string }>();
const tokenInput = objectInput<{ token: string }>();
const setPasswordInput = objectInput<SetPasswordInput>();
const loginInput = objectInput<{
  email: string;
  password: string;
  captchaToken?: string;
  cartToken?: string;
}>();
const profileInput = objectInput<{ fullName: string; phone: string }>();
const addressInput = objectInput<SaveAddressInput>();
const addressIdInput = objectInput<{ id: string }>();
const changeInput = objectInput<{ oldPassword: string; newPassword: string }>();

export const storefrontAccountRouter = router({
  requestAccess: storefrontProcedure.input(requestInput).mutation(async ({ ctx, input }) => {
    const account = call(ctx);
    const limiter = ctx.deps.authDeps.rateLimiter;
    const usage = limiter.usage('storefront.account.request.ip', account.clientIp);
    enforceRateLimit(limiter, 'storefront.account.request.ip', account.clientIp, ctx.correlationId);
    const email = customerEmailOf(input.email);
    if (email === null) {
      throw new AppError('VALIDATION_FAILED', 'Input tidak lolos validasi', ctx.correlationId, {
        fieldErrors: { email: ['Email tidak sah'] },
      });
    }
    if (usage >= CAPTCHA_FROM_USAGE) await verifyCaptcha(ctx, input.captchaToken);
    await createAccessRequest({ ...account, secrets: ctx.deps.checkoutSecrets }, email);
    // Jawaban yang sama untuk setiap email (`18` §3.1 [K]).
    return { sent: true as const };
  }),
  accessInfo: storefrontProcedure
    .input(tokenInput)
    .query(({ ctx, input }) => getAccessInfo(call(ctx), input)),
  setPassword: storefrontProcedure.input(setPasswordInput).mutation(({ ctx, input }) => {
    throttleAuth(ctx);
    return setCustomerPassword(call(ctx), input);
  }),
  login: storefrontProcedure.input(loginInput).mutation(({ ctx, input }) => {
    throttleAuth(ctx);
    return loginCustomer(
      call(ctx),
      input,
      ctx.deps.captcha === undefined
        ? {}
        : { verifyCaptcha: () => verifyCaptcha(ctx, input.captchaToken) },
    );
  }),
  logout: customerProcedure.mutation(({ ctx }) =>
    logoutCustomer(call(ctx), ctx.customer as CustomerSession),
  ),
  me: customerProcedure.query(({ ctx }) =>
    getCustomerProfile(call(ctx), ctx.customer as CustomerSession),
  ),
  updateProfile: customerProcedure
    .input(profileInput)
    .mutation(({ ctx, input }) =>
      updateCustomerProfile(call(ctx), ctx.customer as CustomerSession, input),
    ),
  address: router({
    list: customerProcedure.query(({ ctx }) =>
      listCustomerAddresses(call(ctx), ctx.customer as CustomerSession),
    ),
    save: customerProcedure
      .input(addressInput)
      .mutation(({ ctx, input }) =>
        saveCustomerAddress(call(ctx), ctx.customer as CustomerSession, input),
      ),
    delete: customerProcedure
      .input(addressIdInput)
      .mutation(({ ctx, input }) =>
        deleteCustomerAddress(call(ctx), ctx.customer as CustomerSession, input),
      ),
  }),
  order: router({
    list: customerProcedure
      .input(pageInput)
      .query(({ ctx, input }) =>
        listAccountOrders(call(ctx), ctx.customer as CustomerSession, input),
      ),
    view: customerProcedure
      .input(orderInput)
      .query(({ ctx, input }) =>
        viewAccountOrder(call(ctx), ctx.customer as CustomerSession, input),
      ),
    cancel: customerProcedure.input(orderInput).mutation(({ ctx, input }) => {
      throttleOrderAction(ctx);
      return cancelAccountOrder(call(ctx), ctx.customer as CustomerSession, input);
    }),
    withdrawConsent: customerProcedure
      .input(orderInput)
      .mutation(({ ctx, input }) =>
        withdrawAccountOrderConsent(call(ctx), ctx.customer as CustomerSession, input),
      ),
    claimable: customerProcedure.query(({ ctx }) =>
      listClaimableOrders(call(ctx), ctx.customer as CustomerSession),
    ),
    claim: customerProcedure.input(claimInput).mutation(({ ctx, input }) => {
      throttleOrderAction(ctx);
      return claimOrders(call(ctx), ctx.customer as CustomerSession, input);
    }),
  }),
  changePassword: customerProcedure
    .input(changeInput)
    .mutation(({ ctx, input }) =>
      changeCustomerPassword(call(ctx), ctx.customer as CustomerSession, input),
    ),
});
