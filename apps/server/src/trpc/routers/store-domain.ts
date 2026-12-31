/**
 * `storeDomain.*` — kontrak R1a `19` §8 (FR-022, SCR-005).
 *
 * Router admin (session staf + company). Namanya sengaja bukan `storefront.*`: prefiks itu
 * diteruskan Caddy di domain toko (`08` §3.2). Permission, validasi, dan RLS ada di
 * `@solva/domain` (`storefront/domains.ts`).
 */
import {
  addDomain,
  listDomainStorefronts,
  listDomains,
  readCustomDomainConfig,
  removeDomain,
  setPrimaryDomain,
  verifyDomain,
} from '@solva/domain';
import type { CustomDomainConfig, DomainCall, RequestContext } from '@solva/domain';
import { companyProcedure, objectInput, router } from '../trpc.js';
import type { ServerContext } from '../context.js';

type Ctx = ServerContext & { request: RequestContext };

function call(ctx: Ctx): DomainCall {
  return { pool: ctx.deps.appPool, ctx: ctx.request };
}

/** Tanpa konfigurasi: daftar tetap terbaca; tambah dan periksa ditolak (`19` §8). */
const UNCONFIGURED = readCustomDomainConfig({}, false);

const config = (ctx: Ctx): CustomDomainConfig => ctx.deps.customDomain ?? UNCONFIGURED;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const input = objectInput<any>();

export const storeDomainRouter = router({
  storefronts: companyProcedure.query(({ ctx }) => listDomainStorefronts(call(ctx))),
  list: companyProcedure
    .input(input)
    .query(({ ctx, input: i }) => listDomains(call(ctx), config(ctx), i)),
  add: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => addDomain(call(ctx), config(ctx), i)),
  verify: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => verifyDomain(call(ctx), config(ctx), i)),
  setPrimary: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => setPrimaryDomain(call(ctx), config(ctx), i)),
  remove: companyProcedure.input(input).mutation(({ ctx, input: i }) => removeDomain(call(ctx), i)),
});
