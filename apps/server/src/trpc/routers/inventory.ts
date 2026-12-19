/**
 * `inventory.*` (baca) dan `inventoryCosting.*` — kontrak R1a
 * `05-kontrak-trpc-inventory.md` §2.1.
 *
 * Router tipis: permission, himpunan gudang (kontrak 04 §6), validasi, dan RLS
 * ada di handler domain (`@solva/domain`, `inventory/read.ts`,
 * `inventory/warehouse-admin.ts`). Mutation gudang/lokasi memakai
 * `inventory.warehouse.manage` (DEC-R1A-04).
 */
import {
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
});

export const inventoryCostingRouter = router({
  getBalance: companyProcedure
    .input(input)
    .query(({ ctx, input: i }) => getInventoryCostBalance(call(ctx), i)),
});
