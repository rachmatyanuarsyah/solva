/**
 * `accounting.*` — kontrak R1a `07-kontrak-trpc-akuntansi.md` §2.1 (S6a), §2.2 (S6b);
 * `accounting.openingBalance.*` `14-kontrak-saldo-awal.md` §8 (S10a, impor CSV di `uploads.ts`).
 *
 * Router tipis: permission, validasi, RLS, dan aturan bisnis ada di handler domain
 * (`@solva/domain`, `accounting/admin.ts`).
 */
import {
  approveManualJournal,
  cashBook,
  exportOpenDeposits,
  openDepositsReport,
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
  approveOpeningBalance,
  cancelOpeningBalance,
  copyReversedOpeningBalance,
  createOpeningBalance,
  exportOpeningLines,
  getOpeningBalance,
  listOpeningBalances,
  listOpeningLines,
  openingBalanceNotice,
  postOpeningBalance,
  previewOpeningBalance,
  reopenOpeningBalance,
  reverseOpeningBalance,
  setOpeningCutOverDate,
  setOpeningLines,
  validateOpeningBalance,
  voidOpeningOrder,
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
    // S10b — deposit customer (kontrak 15 §6.1).
    openDeposits: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => openDepositsReport(call(ctx), i)),
    exportOpenDeposits: companyProcedure.mutation(({ ctx }) => exportOpenDeposits(call(ctx))),
  }),
  // S10a — saldo awal (kontrak 14 §8).
  openingBalance: router({
    list: companyProcedure.query(({ ctx }) => listOpeningBalances(call(ctx))),
    get: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => getOpeningBalance(call(ctx), i)),
    lines: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => listOpeningLines(call(ctx), i)),
    preview: companyProcedure
      .input(input)
      .query(({ ctx, input: i }) => previewOpeningBalance(call(ctx), i)),
    notice: companyProcedure.query(({ ctx }) => openingBalanceNotice(call(ctx))),
    create: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => createOpeningBalance(call(ctx), i)),
    setCutOverDate: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => setOpeningCutOverDate(call(ctx), i)),
    setLines: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => setOpeningLines(call(ctx), i)),
    validate: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => validateOpeningBalance(call(ctx), i)),
    reopen: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => reopenOpeningBalance(call(ctx), i)),
    approve: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => approveOpeningBalance(call(ctx), i)),
    cancel: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => cancelOpeningBalance(call(ctx), i)),
    post: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => postOpeningBalance(call(ctx), i)),
    reverse: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => reverseOpeningBalance(call(ctx), i)),
    copyFromReversed: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => copyReversedOpeningBalance(call(ctx), i)),
    voidOrder: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => voidOpeningOrder(call(ctx), i)),
    export: companyProcedure
      .input(input)
      .mutation(({ ctx, input: i }) => exportOpeningLines(call(ctx), i)),
  }),
  // Ekspor CSV unduh langsung (DEC-R1A-12): lewat POST, tidak di-cache. Audit `audit_logs` di S10
  // (DEF-R1A-46); sampai itu dicatat di log server terstruktur.
  export: router({
    create: companyProcedure.input(input).mutation(async ({ ctx, input: i }) => {
      // Percobaan yang ditolak juga dicatat (3.1.2.4: ekspor adalah aksi audit).
      const log = (outcome: string, rowCount: number | null): void => {
        const req = i as { kind?: unknown; from?: unknown; to?: unknown };
        process.stdout.write(
          `${JSON.stringify({
            level: 'info',
            event: 'accounting.export.create',
            outcome,
            correlationId: ctx.request.correlationId,
            userId: ctx.request.userId,
            tenantId: ctx.request.tenantId,
            companyId: ctx.request.companyId,
            kind: typeof req.kind === 'string' ? req.kind.slice(0, 32) : null,
            from: typeof req.from === 'string' ? req.from.slice(0, 10) : null,
            to: typeof req.to === 'string' ? req.to.slice(0, 10) : null,
            rowCount,
          })}\n`,
        );
      };
      try {
        const result = await exportAccounting(call(ctx), i);
        log('OK', result.rowCount);
        return result;
      } catch (error) {
        log((error as { code?: string }).code ?? 'ERROR', null);
        throw error;
      }
    }),
  }),
});
