/**
 * `fulfillment.*` — kontrak R1a `11` §4.1 (S7a). Router tipis: permission, validasi, dan RLS
 * ada di handler domain (`@solva/domain`).
 */
import {
  allocateFulfillment,
  getFulfillment,
  getWarehousePriority,
  handOverFulfillment,
  listFulfillments,
  markException,
  markPacked,
  resolveException,
  setWarehousePriority,
  splitFulfillmentFlow,
  startPicking,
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

export const fulfillmentRouter = router({
  list: companyProcedure.input(input).query(({ ctx, input: i }) => listFulfillments(call(ctx), i)),
  get: companyProcedure.input(input).query(({ ctx, input: i }) => getFulfillment(call(ctx), i)),
  allocate: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => allocateFulfillment(call(ctx), i)),
  split: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => splitFulfillmentFlow(call(ctx), i)),
  startPicking: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => startPicking(call(ctx), i)),
  markPacked: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => markPacked(call(ctx), i)),
  markException: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => markException(call(ctx), i)),
  resolveException: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => resolveException(call(ctx), i)),
  handOver: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => handOverFulfillment(call(ctx), i)),
  warehousePriority: router({
    get: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => getWarehousePriority(call(ctx), i)),
    set: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => setWarehousePriority(call(ctx), i)),
  }),
});
