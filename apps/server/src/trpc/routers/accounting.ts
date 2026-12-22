/**
 * `accounting.*` — kontrak R1a `07-kontrak-trpc-akuntansi.md` §2.1 (S6a), §2.2 (S6b).
 *
 * Router tipis: permission, validasi, RLS, dan aturan bisnis ada di handler domain
 * (`@solva/domain`, `accounting/admin.ts`).
 */
import {
  approveManualJournal,
  cashBook,
  exportAccounting,
  generalLedger,
  trialBalance,
  approveMapping,
  cancelManualJournal,
  createManualJournal,
  rejectManualJournal,
  reverseManualJournal,
  submitManualJournal,
  updateManualDraft,
  approvePolicy,
  cancelMapping,
  createAccount,
  createCashBankAccount,
  getJournal,
  getPolicyStatus,
  listAccounts,
  listCashBankAccounts,
  listJournals,
  listMappings,
  listPeriods,
  proposeMapping,
  rejectMapping,
  updateAccount,
  updateCashBankAccount,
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

export const accountingRouter = router({
  account: router({
    list: companyProcedure.input(input).query(({ ctx, input: i }) => listAccounts(call(ctx), i)),
    create: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => createAccount(call(ctx), i)),
    update: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => updateAccount(call(ctx), i)),
  }),
  cashBank: router({
    list: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => listCashBankAccounts(call(ctx), i)),
    create: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => createCashBankAccount(call(ctx), i)),
    update: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => updateCashBankAccount(call(ctx), i)),
  }),
  mapping: router({
    list: companyProcedure.input(input).query(({ ctx, input: i }) => listMappings(call(ctx), i)),
    propose: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => proposeMapping(call(ctx), i)),
    approve: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => approveMapping(call(ctx), i)),
    reject: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => rejectMapping(call(ctx), i)),
    cancel: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => cancelMapping(call(ctx), i)),
  }),
  period: router({
    list: companyProcedure.input(input).query(({ ctx, input: i }) => listPeriods(call(ctx), i)),
  }),
  policy: router({
    status: companyProcedure.input(input).query(({ ctx }) => getPolicyStatus(call(ctx))),
    approve: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => approvePolicy(call(ctx), i)),
  }),
  journal: router({
    list: companyProcedure.input(input).query(({ ctx, input: i }) => listJournals(call(ctx), i)),
    get: companyProcedure.input(input).query(({ ctx, input: i }) => getJournal(call(ctx), i)),
    // S6b — jurnal manual (kontrak 07 §2.2).
    createManual: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => createManualJournal(call(ctx), i)),
    updateDraft: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => updateManualDraft(call(ctx), i)),
    submit: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => submitManualJournal(call(ctx), i)),
    cancel: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => cancelManualJournal(call(ctx), i)),
    approve: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => approveManualJournal(call(ctx), i)),
    reject: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => rejectManualJournal(call(ctx), i)),
    reverse: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => reverseManualJournal(call(ctx), i)),
  }),
  // S6b — laporan (kontrak 06 §8, 07 §2.2).
  report: router({
    generalLedger: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => generalLedger(call(ctx), i)),
    trialBalance: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => trialBalance(call(ctx), i)),
    cashBook: companyProcedure.input(input).query(({ ctx, input: i }) => cashBook(call(ctx), i)),
  }),
  // Ekspor CSV unduh langsung (DEC-R1A-12): lewat POST, tidak di-cache. Audit `audit_logs` di S10
  // (DEF-R1A-46); sampai itu dicatat di log server terstruktur.
  export: router({
    create: companyProcedure.input(input).mutation(async ({ ctx, input: i }) => {
      const result = await exportAccounting(call(ctx), i);
      process.stdout.write(
        `${JSON.stringify({
          level: 'info',
          event: 'accounting.export.create',
          correlationId: ctx.request.correlationId,
          userId: ctx.request.userId,
          tenantId: ctx.request.tenantId,
          companyId: ctx.request.companyId,
          kind: (i as { kind?: unknown }).kind,
          from: (i as { from?: unknown }).from,
          to: (i as { to?: unknown }).to,
          rowCount: result.rowCount,
        })}\n`,
      );
      return result;
    }),
  }),
});
