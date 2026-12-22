/**
 * `shipping.method.*` — kontrak R1a `09` §3.2 (DEC-R1A-19).
 *
 * Router tipis: permission (`storefront.read` / `storefront.manage`), validasi, dan RLS ada
 * di handler domain (`@solva/domain`, `fulfillment/shipping-methods.ts`).
 */
import {
  createShippingMethod,
  listShippingMethods,
  listShippingStorefronts,
  updateShippingMethod,
} from '@solva/domain';
import type { DomainCall, RequestContext } from '@solva/domain';
import { companyProcedure, objectInput, router } from '../trpc.js';
import type { ServerContext } from '../context.js';

type Ctx = ServerContext & { request: RequestContext };

function call(ctx: Ctx): DomainCall {
  return { pool: ctx.deps.appPool, ctx: ctx.request };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const input = objectInput<any>();

export const shippingRouter = router({
  storefrontList: companyProcedure.query(({ ctx }) => listShippingStorefronts(call(ctx))),
  method: router({
    list: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => listShippingMethods(call(ctx), i)),
    create: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => createShippingMethod(call(ctx), i)),
    update: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => updateShippingMethod(call(ctx), i)),
  }),
});
