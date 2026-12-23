/**
 * `fulfillment.*` — kontrak R1a `11` §4.1 (S7a). Router tipis: permission, validasi, dan RLS
 * ada di handler domain (`@solva/domain`).
 */
import { getWarehousePriority, setWarehousePriority } from '@solva/domain';
import type { DomainCall, RequestContext } from '@solva/domain';
import { companyProcedure, objectInput, router } from '../trpc.js';
import type { ServerContext } from '../context.js';

type Ctx = ServerContext & { request: RequestContext };

function call(ctx: Ctx): DomainCall {
  return { pool: ctx.deps.appPool, ctx: ctx.request };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const input = objectInput<any>();

export const fulfillmentRouter = router({
  warehousePriority: router({
    get: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => getWarehousePriority(call(ctx), i)),
    set: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => setWarehousePriority(call(ctx), i)),
  }),
});
