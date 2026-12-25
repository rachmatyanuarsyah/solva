/**
 * `refund.*` — kontrak R1a `12` §3 (S9). Router tipis: permission, aturan dua orang, validasi,
 * dan RLS ada di handler domain (`@solva/domain`). Bukti diunggah lewat `POST
 * /uploads/refund-proof` (`uploads.ts`).
 */
import {
  approveRefund,
  getRefund,
  listRefunds,
  markRefundFailed,
  markRefundPaid,
  refundDestination,
  refundProofViewUrl,
  setRefundDestination,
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

export const refundRouter = router({
  list: companyProcedure.input(input).query(({ ctx, input: i }) => listRefunds(call(ctx), i)),
  get: companyProcedure.input(input).query(({ ctx, input: i }) => getRefund(call(ctx), i)),
  setDestination: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => setRefundDestination(call(ctx), i)),
  // Rekening lengkap: mutation supaya klien dan proxy tidak menyimpan atau mengulangnya; setiap
  // panggilan diaudit, tanpa kunci idempotency (`12` §3).
  destination: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => refundDestination(call(ctx), i)),
  approve: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => approveRefund(call(ctx), i)),
  markPaid: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => markRefundPaid(call(ctx), i)),
  markFailed: companyProcedure
    .input(input)
    .mutation(({ ctx, input: i }) => markRefundFailed(call(ctx), i)),
  proof: router({
    // Menulis audit setiap kali dipanggil.
    viewUrl: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) =>
        refundProofViewUrl({ ...call(ctx), store: ctx.deps.objectStore }, i),
      ),
  }),
});
