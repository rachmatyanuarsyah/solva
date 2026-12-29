/** `export.*` — kontrak R1a `16` §5, §6 (S10c). Aturan akses ada di `@solva/domain`. */
import { exportDownloadUrl, exportOptions, listExports, requestExport } from '@solva/domain';
import type { DomainCall, RequestContext } from '@solva/domain';
import { companyProcedure, objectInput, router } from '../trpc.js';
import type { ServerContext } from '../context.js';

const call = (ctx: ServerContext & { request: RequestContext }): DomainCall => ({
  pool: ctx.deps.appPool,
  ctx: ctx.request,
});

export const exportRouter = router({
  options: companyProcedure.query(({ ctx }) => exportOptions(call(ctx))),
  list: companyProcedure
    .input(objectInput<{ cursor?: unknown; limit?: unknown }>())
    .query(({ ctx, input }) => listExports(call(ctx), input)),
  request: companyProcedure
    .input(objectInput<{ datasets?: unknown; idempotencyKey: string }>())
    .mutation(({ ctx, input }) =>
      requestExport({ ...call(ctx), store: ctx.deps.objectStore }, input),
    ),
  // Mutation: setiap URL yang diberikan diaudit.
  downloadUrl: companyProcedure
    .input(objectInput<{ exportJobId: string }>())
    .mutation(({ ctx, input }) =>
      exportDownloadUrl({ ...call(ctx), store: ctx.deps.objectStore }, input),
    ),
});
