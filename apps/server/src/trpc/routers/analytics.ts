/** `analytics.*` — kontrak R1a `17` §6 (S11). Aturan akses ada di `@solva/domain`. */
import {
  getAnalyticsSettings,
  getConsentForOrder,
  getConsentSummary,
  setAnalyticsServerModule,
  updateAnalyticsSettings,
  withdrawConsentForOrder,
} from '@solva/domain';
import type { AnalyticsCall, RequestContext, UpdateAnalyticsSettingsInput } from '@solva/domain';
import { companyProcedure, objectInput, router } from '../trpc.js';
import type { ServerContext } from '../context.js';

const call = (ctx: ServerContext & { request: RequestContext }): AnalyticsCall => ({
  pool: ctx.deps.appPool,
  ctx: ctx.request,
  analytics: ctx.deps.analytics,
});

export const analyticsRouter = router({
  settings: router({
    get: companyProcedure.query(({ ctx }) => getAnalyticsSettings(call(ctx))),
    update: companyProcedure
      .input(objectInput<UpdateAnalyticsSettingsInput>())
      .mutation(({ ctx, input }) => updateAnalyticsSettings(call(ctx), input)),
  }),
  serverModule: router({
    set: companyProcedure
      .input(objectInput<{ active: boolean; idempotencyKey: string }>())
      .mutation(({ ctx, input }) => setAnalyticsServerModule(call(ctx), input)),
  }),
  consent: router({
    summary: companyProcedure.query(({ ctx }) => getConsentSummary(call(ctx))),
    forOrder: companyProcedure
      .input(objectInput<{ orderId: string }>())
      .query(({ ctx, input }) => getConsentForOrder(call(ctx), input)),
    withdrawForOrder: companyProcedure
      .input(objectInput<{ orderId: string; reason: string; idempotencyKey: string }>())
      .mutation(({ ctx, input }) => withdrawConsentForOrder(call(ctx), input)),
  }),
});
