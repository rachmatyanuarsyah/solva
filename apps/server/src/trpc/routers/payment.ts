/**
 * `payment.*` admin — kontrak R1a `10` §4.2, §5 (S5a).
 *
 * Router tipis: permission, kunci, jurnal P-01, dan audit di `@solva/domain` (`payment/`).
 */
import { getPayment, proofViewUrl, recordReceipt, rejectProof, reviewQueue } from '@solva/domain';
import type { DomainCall, RequestContext } from '@solva/domain';
import { companyProcedure, objectInput, router } from '../trpc.js';
import type { ServerContext } from '../context.js';

type Ctx = ServerContext & { request: RequestContext };

function call(ctx: Ctx): DomainCall {
  return { pool: ctx.deps.appPool, ctx: ctx.request };
}

// Bentuk lengkap divalidasi domain (kontrak R1a 10 §4–§5).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const input = objectInput<any>();

export const paymentRouter = router({
  reviewQueue: companyProcedure
    .input(input)
    .query(({ ctx, input: i }) => reviewQueue(call(ctx), i)),
  get: companyProcedure.input(input).query(({ ctx, input: i }) => getPayment(call(ctx), i)),
  proof: router({
    viewUrl: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) =>
        proofViewUrl({ ...call(ctx), store: ctx.deps.objectStore }, i),
      ),
  }),
  recordReceipt: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => recordReceipt(call(ctx), i)),
  rejectProof: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => rejectProof(call(ctx), i)),
});
