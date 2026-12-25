/**
 * `purchasing.*` — kontrak R1a `13` §4 (S8a) dan §6–§8 (S8b). Router tipis: permission, scope gudang, validasi, dan
 * RLS ada di handler domain (`@solva/domain`).
 */
import {
  approvePurchaseOrder,
  cancelPurchaseOrder,
  closePurchaseOrder,
  createPurchaseOrder,
  createSupplier,
  exportOpenGrni,
  exportOpenPassThrough,
  exportOpenPayables,
  getGoodsReceipt,
  getPurchaseOrder,
  getSupplier,
  getSupplierBill,
  listGoodsReceipts,
  listPurchaseOrders,
  listReceivableOrders,
  listSupplierBills,
  listSuppliers,
  matchBillShipments,
  openGrniReport,
  openPassThroughReport,
  openPayablesReport,
  postGoodsReceipt,
  postSupplierBill,
  previewSupplierBill,
  recordSupplierPayment,
  reverseGoodsReceipt,
  reverseSupplierPayment,
  saveSupplierBillDraft,
  setSupplierBankAccount,
  updatePurchaseOrder,
  updateSupplier,
  voidSupplierBill,
  waiveBilling,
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
  bill: router({
    list: p.query(({ ctx, input }) => listSupplierBills(call(ctx), input)),
    get: p.query(({ ctx, input }) => getSupplierBill(call(ctx), input)),
    // Mutation walau hanya membaca: 200 resi atau baris melebihi panjang URL query.
    matchShipments: p.mutation(({ ctx, input }) => matchBillShipments(call(ctx), input)),
    preview: p.mutation(({ ctx, input }) => previewSupplierBill(call(ctx), input)),
    saveDraft: p.mutation(({ ctx, input }) => saveSupplierBillDraft(call(ctx), input)),
    post: p.mutation(({ ctx, input }) => postSupplierBill(call(ctx), input)),
    void: p.mutation(({ ctx, input }) => voidSupplierBill(call(ctx), input)),
  }),
  payment: router({
    record: p.mutation(({ ctx, input }) => recordSupplierPayment(call(ctx), input)),
    reverse: p.mutation(({ ctx, input }) => reverseSupplierPayment(call(ctx), input)),
  }),
  fulfillment: router({
    waiveBilling: p.mutation(({ ctx, input }) => waiveBilling(call(ctx), input)),
  }),
  report: router({
    openGrni: p.query(({ ctx, input }) => openGrniReport(call(ctx), input)),
    openPayables: p.query(({ ctx, input }) => openPayablesReport(call(ctx), input)),
    openPassThrough: p.query(({ ctx, input }) => openPassThroughReport(call(ctx), input)),
    // Mutation: setiap unduhan diaudit.
    exportOpenGrni: p.mutation(({ ctx }) => exportOpenGrni(call(ctx))),
    exportOpenPayables: p.mutation(({ ctx }) => exportOpenPayables(call(ctx))),
    exportOpenPassThrough: p.mutation(({ ctx }) => exportOpenPassThrough(call(ctx))),
  }),
});
