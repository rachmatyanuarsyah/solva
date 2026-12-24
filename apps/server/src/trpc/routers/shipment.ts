/**
 * `shipment.*` — kontrak R1a `11` §8.3, §8.5 (S7b). Router tipis: permission, validasi, dan RLS
 * ada di handler domain (`@solva/domain`).
 */
import {
  bookShipment,
  cancelShipment,
  getShipment,
  getShipmentRecipient,
  listShipments,
  markShipmentDelivered,
  markShipmentFailed,
  markShipmentReturned,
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

export const shipmentRouter = router({
  list: companyProcedure.input(input).query(({ ctx, input: i }) => listShipments(call(ctx), i)),
  get: companyProcedure.input(input).query(({ ctx, input: i }) => getShipment(call(ctx), i)),
  // Menulis audit setiap kali dibuka, jadi dipanggil sebagai mutation supaya klien dan proxy
  // tidak menyimpan atau mengulangnya; tanpa kunci idempotency (`11` §8.5).
  recipient: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => getShipmentRecipient(call(ctx), i)),
  book: companyProcedure.input(input).mutation(({ ctx, input: i }) => bookShipment(call(ctx), i)),
  cancel: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => cancelShipment(call(ctx), i)),
  markDelivered: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => markShipmentDelivered(call(ctx), i)),
  markFailed: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => markShipmentFailed(call(ctx), i)),
  markReturned: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => markShipmentReturned(call(ctx), i)),
});
