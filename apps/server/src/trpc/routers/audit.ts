/** `audit.*` — kontrak R1a `16` §3, §6 (S10c). Aturan akses ada di `@solva/domain`. */
import { exportAudit, listAudit, listAuditActors } from '@solva/domain';
import type { AuditFilter, DomainCall, RequestContext } from '@solva/domain';
import { companyProcedure, objectInput, router } from '../trpc.js';
import type { ServerContext } from '../context.js';

const call = (ctx: ServerContext & { request: RequestContext }): DomainCall => ({
  pool: ctx.deps.appPool,
  ctx: ctx.request,
});

// `companyId` di sini adalah DATA filter, diverifikasi di domain (`16` §3.1).
const filterInput = objectInput<AuditFilter & { cursor?: unknown; limit?: unknown }>(true);

export const auditRouter = router({
  list: companyProcedure.input(filterInput).query(({ ctx, input }) => listAudit(call(ctx), input)),
  actors: companyProcedure.query(({ ctx }) => listAuditActors(call(ctx))),
  // Mutation: unduhannya menulis audit.
  exportCsv: companyProcedure
    .input(filterInput)
    .mutation(({ ctx, input }) => exportAudit(call(ctx), input)),
});
