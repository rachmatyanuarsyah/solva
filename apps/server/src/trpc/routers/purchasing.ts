/**
 * `purchasing.*` — kontrak R1a `13` §4 (S8a). Router tipis: permission, scope gudang, validasi, dan
 * RLS ada di handler domain (`@solva/domain`).
 */
import {
  approvePurchaseOrder,
  cancelPurchaseOrder,
  closePurchaseOrder,
  createPurchaseOrder,
  createSupplier,
  exportOpenGrni,
  getGoodsReceipt,
  getPurchaseOrder,
  getSupplier,
  listGoodsReceipts,
  listPurchaseOrders,
  listReceivableOrders,
  listSuppliers,
  openGrniReport,
  postGoodsReceipt,
  reverseGoodsReceipt,
  setSupplierBankAccount,
  updatePurchaseOrder,
  updateSupplier,
} from '@solva/domain';
import type { DomainCall, RequestContext } from '@solva/domain';
import { companyProcedure, objectInput, router } from '../trpc.js';
import type { ServerContext } from '../context.js';

type Ctx = ServerContext & { request: RequestContext };

function call(ctx: Ctx): DomainCall {
  return { pool: ctx.deps.appPool, ctx: ctx.request };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const p = companyProcedure.input(objectInput<any>());

export const purchasingRouter = router({
  supplier: router({
    list: p.query(({ ctx, input }) => listSuppliers(call(ctx), input)),
    get: p.query(({ ctx, input }) => getSupplier(call(ctx), input)),
    create: p.mutation(({ ctx, input }) => createSupplier(call(ctx), input)),
    update: p.mutation(({ ctx, input }) => updateSupplier(call(ctx), input)),
    setBankAccount: p.mutation(({ ctx, input }) => setSupplierBankAccount(call(ctx), input)),
  }),
  po: router({
    list: p.query(({ ctx, input }) => listPurchaseOrders(call(ctx), input)),
    get: p.query(({ ctx, input }) => getPurchaseOrder(call(ctx), input)),
    create: p.mutation(({ ctx, input }) => createPurchaseOrder(call(ctx), input)),
    update: p.mutation(({ ctx, input }) => updatePurchaseOrder(call(ctx), input)),
    approve: p.mutation(({ ctx, input }) => approvePurchaseOrder(call(ctx), input)),
    cancel: p.mutation(({ ctx, input }) => cancelPurchaseOrder(call(ctx), input)),
    close: p.mutation(({ ctx, input }) => closePurchaseOrder(call(ctx), input)),
  }),
  receipt: router({
    openOrders: p.query(({ ctx, input }) => listReceivableOrders(call(ctx), input)),
    list: p.query(({ ctx, input }) => listGoodsReceipts(call(ctx), input)),
    get: p.query(({ ctx, input }) => getGoodsReceipt(call(ctx), input)),
    post: p.mutation(({ ctx, input }) => postGoodsReceipt(call(ctx), input)),
    reverse: p.mutation(({ ctx, input }) => reverseGoodsReceipt(call(ctx), input)),
  }),
  report: router({
    openGrni: p.query(({ ctx, input }) => openGrniReport(call(ctx), input)),
    // Mutation: setiap unduhan diaudit.
    exportOpenGrni: p.mutation(({ ctx }) => exportOpenGrni(call(ctx))),
  }),
});
