/**
 * `order.*` admin — kontrak R1a `09` §3.2 (AT-CHK-10), order manual `10` §7.3 (AT-PAY-15).
 *
 * Router tipis: permission `order.read` (termasuk scope gudang), penyamaran PII, payment, dan
 * estimasi cost ditegakkan handler domain (`@solva/domain`, `order/admin.ts`).
 */
import {
  cancelOrder,
  cancelOrderLines,
  createManualOrder,
  createOpeningOrder,
  discardManualOrderDraft,
  getManualOrderContext,
  getOrder,
  listOrders,
  placeManualOrder,
  previewCancelOrderLines,
  revokeOrderAccessToken,
  updateManualOrderDraft,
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

export const orderRouter = router({
  list: companyProcedure.input(input).query(({ ctx, input: i }) => listOrders(call(ctx), i)),
  get: companyProcedure.input(input).query(({ ctx, input: i }) => getOrder(call(ctx), i)),
  // Kontrak R1a 10 §4.2: cabut token akses guest (audit).
  revokeAccessToken: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => revokeOrderAccessToken(call(ctx), i)),
  // Kontrak R1a 10 §6.3: batal order penuh (permission order.cancel, audit).
  cancel: companyProcedure.input(input).mutation(({ ctx, input: i }) => cancelOrder(call(ctx), i)),
  // Kontrak R1a 11 §6: batal per line/qty (permission order.cancel, audit).
  cancelLines: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => cancelOrderLines(call(ctx), i)),
  cancelLinesPreview: companyProcedure
    .input(input)
    .query(({ ctx, input: i }) => previewCancelOrderLines(call(ctx), i)),
  // Kontrak R1a 10 §7.3: order manual (permission order.createManual, idempotency, audit).
  manualContext: companyProcedure.query(({ ctx }) => getManualOrderContext(call(ctx))),
  createManual: companyProcedure.input(input).mutation(({ ctx, input: i }) =>
    // Pesanan lama untuk saldo awal (kontrak 14 §4.1) punya syarat tambahan di modulnya.
    i?.opening === true ? createOpeningOrder(call(ctx), i) : createManualOrder(call(ctx), i),
  ),
  updateDraft: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => updateManualOrderDraft(call(ctx), i)),
  discardDraft: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => discardManualOrderDraft(call(ctx), i)),
  place: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => placeManualOrder(call(ctx), i)),
});
