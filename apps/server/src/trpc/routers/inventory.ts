/**
 * `inventory.*` (baca) dan `inventoryCosting.*` — kontrak R1a
 * `05-kontrak-trpc-inventory.md` §2.1.
 *
 * Router tipis: permission, himpunan gudang (kontrak 04 §6), validasi, dan RLS
 * ada di handler domain (`@solva/domain`, `inventory/read.ts`,
 * `inventory/warehouse-admin.ts`, S3b: `inventory/adjustments.ts`,
 * `inventory/stock-counts.ts`). Mutation gudang/lokasi memakai
 * `inventory.warehouse.manage` (DEC-R1A-04). Adjustment dan stock opname: kontrak §2.3.
 */
import {
  approveAdjustment,
  approveStockCount,
  cancelAdjustment,
  cancelStockCount,
  createAdjustment,
  createStockCount,
  getAdjustment,
  getStockCount,
  listAdjustments,
  listStockCounts,
  postStockCount,
  recordStockCounts,
  rejectAdjustment,
  startStockCount,
  submitAdjustment,
  submitStockCount,
  updateAdjustment,
  createLocation,
  createWarehouse,
  getInventoryBalance,
  getInventoryCostBalance,
  listInventoryBalances,
  listInventoryMovements,
  listInventoryReservations,
  listLocations,
  listWarehouses,
  setDefaultLocation,
  setDefaultWarehouse,
  updateLocation,
  updateWarehouse,
  exportValuation,
  getReconciliationRun,
  inventoryValuation,
  listReconciliationExceptions,
  listReconciliationRuns,
  previewProjectionRebuild,
  rebuildProjection,
  requestReconciliation,
  type DomainCall,
  type RequestContext,
} from '@solva/domain';
import { companyProcedure, objectInput, router } from '../trpc.js';
import type { ServerContext } from '../context.js';

type Ctx = ServerContext & { request: RequestContext };

function call(ctx: Ctx): DomainCall {
  return { pool: ctx.deps.appPool, ctx: ctx.request };
}

/** Input diteruskan apa adanya ke handler, yang memvalidasinya setelah permission. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyInput = any;
const input = objectInput<AnyInput>();

export const inventoryRouter = router({
  warehouse: router({
    list: companyProcedure.input(input).query(({ ctx, input: i }) => listWarehouses(call(ctx), i)),
    create: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => createWarehouse(call(ctx), i)),
    update: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => updateWarehouse(call(ctx), i)),
    setDefault: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => setDefaultWarehouse(call(ctx), i)),
  }),
  location: router({
    list: companyProcedure.input(input).query(({ ctx, input: i }) => listLocations(call(ctx), i)),
    create: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => createLocation(call(ctx), i)),
    update: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => updateLocation(call(ctx), i)),
    setDefault: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => setDefaultLocation(call(ctx), i)),
  }),
  getBalance: companyProcedure
    .input(input)
    .query(({ ctx, input: i }) => getInventoryBalance(call(ctx), i)),
  balance: router({
    list: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => listInventoryBalances(call(ctx), i)),
  }),
  movement: router({
    list: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => listInventoryMovements(call(ctx), i)),
  }),
  reservation: router({
    list: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => listInventoryReservations(call(ctx), i)),
  }),
  adjustment: router({
    list: companyProcedure.input(input).query(({ ctx, input: i }) => listAdjustments(call(ctx), i)),
    get: companyProcedure.input(input).query(({ ctx, input: i }) => getAdjustment(call(ctx), i)),
    create: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => createAdjustment(call(ctx), i)),
    update: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => updateAdjustment(call(ctx), i)),
    cancel: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => cancelAdjustment(call(ctx), i)),
    submit: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => submitAdjustment(call(ctx), i)),
    approve: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => approveAdjustment(call(ctx), i)),
    reject: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => rejectAdjustment(call(ctx), i)),
  }),
  // Rekonsiliasi dan hitung ulang (kontrak R1a `15` §7).
  reconciliation: router({
    run: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => requestReconciliation(call(ctx), i)),
    listRuns: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => listReconciliationRuns(call(ctx), i)),
    getRun: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => getReconciliationRun(call(ctx), i)),
    listExceptions: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => listReconciliationExceptions(call(ctx), i)),
  }),
  // Valuasi saat ini (kontrak R1a `15` §6.2).
  report: router({
    valuation: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => inventoryValuation(call(ctx), i)),
    exportValuation: companyProcedure.mutation(({ ctx }) => exportValuation(call(ctx))),
  }),
  admin: router({
    previewRebuild: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => previewProjectionRebuild(call(ctx), i)),
    rebuildProjections: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => rebuildProjection(call(ctx), i)),
  }),
  stockCount: router({
    list: companyProcedure.input(input).query(({ ctx, input: i }) => listStockCounts(call(ctx), i)),
    get: companyProcedure.input(input).query(({ ctx, input: i }) => getStockCount(call(ctx), i)),
    create: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => createStockCount(call(ctx), i)),
    start: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => startStockCount(call(ctx), i)),
    recordCounts: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => recordStockCounts(call(ctx), i)),
    submit: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => submitStockCount(call(ctx), i)),
    approve: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => approveStockCount(call(ctx), i)),
    post: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => postStockCount(call(ctx), i)),
    cancel: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => cancelStockCount(call(ctx), i)),
  }),
});

export const inventoryCostingRouter = router({
  getBalance: companyProcedure
    .input(input)
    .query(({ ctx, input: i }) => getInventoryCostBalance(call(ctx), i)),
});
