/**
 * Koreksi dan laporan saldo awal — kontrak R1a `14` §6, §8 (S10a, 3.1.16).
 */
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import { csv, raw, text } from '../accounting/csv.js';
import {
  OPENING_BALANCE_SOURCE,
  lockJournalMappings,
  postSystemJournal,
  reverseSystemJournal,
} from '../accounting/journal.js';
import type { SystemJournalLine } from '../accounting/journal.js';
import { lockCompanyPostings } from '../accounting/opening.js';
import { resolvePeriod } from '../accounting/periods.js';
import { assertPolicyApproved } from '../accounting/policy.js';
import { writeAudit } from '../audit/audit.js';
import { skuLabelsForInventory } from '../catalog/inventory-lock.js';
import {
  checkInstant,
  checkUuid,
  requirePermission,
  runMutation,
  runQuery,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import { VALUE_SCALE, formatScaled } from '../inventory/decimal.js';
import { companyToday, mapDocumentError, notFound } from '../inventory/doc-common.js';
import { activeReservationsOfSkus } from '../inventory/opening.js';
import { postInventory } from '../inventory/posting.js';
import { lockStockPools } from '../inventory/reservations.js';
import {
  cancelOpeningOrders,
  copyOpeningOrders,
  lockUnworkedOpeningOrders,
  openingOrders,
  ordersOfLines,
  orderVersion,
  reverseOpeningPayments,
} from '../order/opening.js';
import { openingDeposits } from '../payment/opening.js';
import { checkText } from '../purchasing/common.js';
import { lockOpeningBills, reverseOpeningGrni, voidOpeningBills } from '../purchasing/opening.js';
import { APPROVE, IMPORT, READ, audit, onDocument, readDocument, update, written } from './core.js';
import type { OpeningActionInput, OpeningBalanceWriteResult } from './core.js';
import { OPENING_LINE_TYPES, OPENING_SPECS } from './csv.js';
import type { OpeningLineType } from './csv.js';
import { insertOpeningBalance, throwCutOverProblem } from './documents.js';
import {
  openingCells,
  readOpeningLines,
  refsOfLines,
  replaceOpeningLines,
  stockPools,
} from './lines.js';
import type { OpeningLine } from './lines.js';
import { BLOCKED, operationalBlocker, requirePossible } from './possible.js';

const reasonOf = (errors: Parameters<typeof checkText>[0], value: unknown): string | null =>
  checkText(errors, 'reason', value, { min: 3, max: 500, required: true });

/** Stok awal yang sedang direservasi order lain menahan pembalikan. */
async function requireUnreserved(
  tx: PoolClient,
  scope: CompanyScope,
  lines: readonly OpeningLine[],
): Promise<void> {
  const own = new Set(lines.flatMap((l) => l.orderId ?? []));
  const reserved = await activeReservationsOfSkus(
    tx,
    scope,
    lines.flatMap((l) => l.skuId ?? []),
  );
  const orders = await ordersOfLines(
    tx,
    scope,
    reserved.map((r) => r.orderLineId),
  );
  const foreign = reserved.flatMap((r) => {
    const o = orders.get(r.orderLineId);
    return o === undefined || own.has(o.orderId) ? [] : [{ ...r, orderNumber: o.orderNumber }];
  });
  const first = foreign[0];
  if (first === undefined) return;
  const labels = await skuLabelsForInventory(
    tx,
    foreign.map((f) => f.skuId),
  );
  const items = foreign.map((f) => ({
    skuCode: labels.get(f.skuId)?.skuCode ?? '',
    orderNumber: f.orderNumber,
  }));
  throw new AppError(
    'REVERSAL_NOT_ALLOWED',
    `Stok ${items[0]?.skuCode ?? ''} sedang direservasi pesanan ${first.orderNumber}`,
    scope.correlationId,
    { reason: 'STOCK_RESERVED', reservations: items.slice(0, 100) },
  );
}

/** `accounting.openingBalance.reverse` — seluruh dokumen, bertanggal cut-over (DEC-R1A-85). */
export function reverseOpeningBalance(
  call: DomainCall,
  input: OpeningActionInput & { readonly reason: string },
): Promise<OpeningBalanceWriteResult> {
  let reason: string | null = null;
  return onDocument(
    call,
    input,
    {
      operation: 'accounting.openingBalance.reverse',
      permission: APPROVE,
      from: ['POSTED'],
      concurrency: 'inventory',
      validate: (errors) => {
        reason = reasonOf(errors, input.reason);
      },
    },
    async (tx, scope, doc) => {
      await assertPolicyApproved(tx, scope);
      const lines = await readOpeningLines(tx, scope, doc.id);
      // Dokumen sumber dikunci sebelum kunci company, seperti handover dan pembayaran (`14` §1).
      const orders = await lockUnworkedOpeningOrders(
        tx,
        scope,
        lines.flatMap((l) => l.orderId ?? []),
      );
      if (doc.journal_entry_id !== null) await lockOpeningBills(tx, scope, doc.journal_entry_id);
      await lockCompanyPostings(tx, scope);
      const blocker = await operationalBlocker(tx, scope);
      if (blocker !== null)
        throw new AppError('REVERSAL_NOT_ALLOWED', BLOCKED[blocker], scope.correlationId, {
          reason: blocker,
        });

      const of = (t: OpeningLineType): boolean => lines.some((l) => l.lineType === t);
      await lockJournalMappings(tx, scope, [
        { purpose: 'OPENING_BALANCE_EQUITY' },
        ...[...new Set(lines.flatMap((l) => l.warehouseId ?? []))].map((warehouseId) => ({
          purpose: 'INVENTORY',
          warehouseId,
        })),
        ...lines.flatMap((l) =>
          l.cashBankAccountId === null
            ? []
            : [{ purpose: 'BANK', cashBankAccountId: l.cashBankAccountId }],
        ),
        ...(of('AP_OPEN') ? [{ purpose: 'ACCOUNTS_PAYABLE' }] : []),
        ...(of('GRNI_OPEN') ? [{ purpose: 'GRNI' }] : []),
        ...(of('CUSTOMER_DEPOSIT')
          ? [{ purpose: 'CUSTOMER_DEPOSIT' }, { purpose: 'SHIPPING_PASS_THROUGH' }]
          : []),
      ]);
      // Semua pool sebelum order pertama; sesudahnya tidak ada reservasi baru yang dapat menyusul.
      await lockStockPools(tx, scope, stockPools(lines));
      await requireUnreserved(tx, scope, lines);
      await cancelOpeningOrders(tx, scope, orders, 'OPENING_BALANCE_REVERSED');
      const reversal =
        doc.inventory_posting_id === null
          ? null
          : await postInventory(tx, scope, {
              postingType: 'REVERSAL',
              sourceType: OPENING_BALANCE_SOURCE,
              sourceId: doc.id,
              idempotencyKey: `opening-balance-reversal:${doc.id}`,
              documentDate: doc.cut_over_date,
              occurredAt: new Date().toISOString(),
              lines: [],
              reversalOfPostingId: doc.inventory_posting_id,
            });
      let journalEntryId: string | null = null;
      if (doc.journal_entry_id !== null) {
        const period = await resolvePeriod(tx, scope, {
          mode: 'OPENING_BALANCE',
          documentDate: doc.cut_over_date,
        });
        ({ journalEntryId } = await reverseSystemJournal(tx, scope, {
          journalEntryId: doc.journal_entry_id,
          sourceType: 'OPENING_BALANCE_REVERSAL',
          sourceId: doc.id,
          postingPurpose: 'P-16',
          documentDate: doc.cut_over_date,
          accountingDate: doc.cut_over_date,
          effectivePeriodId: period.periodId,
          description: 'Pembalikan saldo awal',
        }));
        await reverseOpeningPayments(tx, scope, orders, journalEntryId);
        await voidOpeningBills(tx, scope, {
          journalEntryId: doc.journal_entry_id,
          voidJournalId: journalEntryId,
          reason: reason as string,
        });
        await reverseOpeningGrni(tx, scope, doc.id);
      }
      const next = await update(
        tx,
        scope,
        doc.id,
        `status = 'REVERSED', reversed_by = $4, reversed_at = now(), reversal_reason = $5,
         reversal_posting_id = $6, reversal_journal_id = $7`,
        [scope.userId, reason, reversal?.postingId ?? null, journalEntryId],
      );
      await audit(
        tx,
        scope,
        'opening_balance.reversed',
        doc.id,
        { status: doc.status },
        {
          status: next.status,
          cutOverDate: next.cut_over_date,
          orderCount: orders.length,
          reasonLength: [...(reason as string)].length,
        },
      );
      return { result: written(next) };
    },
  );
}

/** `accounting.openingBalance.copyFromReversed` — baris dan pesanan lama ke `DRAFT` baru (§6). */
export const copyReversedOpeningBalance = (
  call: DomainCall,
  input: OpeningActionInput,
): Promise<OpeningBalanceWriteResult> =>
  onDocument(
    call,
    input,
    {
      operation: 'accounting.openingBalance.copyFromReversed',
      permission: IMPORT,
      from: ['REVERSED'],
    },
    async (tx, scope, source) => {
      const lines = await readOpeningLines(tx, scope, source.id);
      const orderIds = lines.flatMap((l) => l.orderId ?? []);
      if (orderIds.length > 0) requirePermission(call.ctx, 'order.createManual');
      await requirePossible(tx, scope);
      await throwCutOverProblem(tx, scope, source.cut_over_date);
      const types = OPENING_LINE_TYPES.filter((t) => lines.some((l) => l.lineType === t));
      const doc = await insertOpeningBalance(tx, scope, source.cut_over_date, types);
      const copies = await copyOpeningOrders(tx, scope, orderIds);
      for (const type of types)
        await replaceOpeningLines(
          tx,
          scope,
          doc.id,
          type,
          lines
            .filter((l) => l.lineType === type)
            .map((l) => ({
              ...l,
              id: uuidv7(),
              orderId: l.orderId === null ? null : (copies.get(l.orderId) as string),
            })),
        );
      await audit(tx, scope, 'opening_balance.created', doc.id, null, {
        status: doc.status,
        cutOverDate: doc.cut_over_date,
        copiedFrom: source.id,
        lineCount: lines.length,
      });
      return { result: written(doc) };
    },
  );

export interface VoidOpeningOrderInput {
  readonly orderId: string;
  /** Versi order yang ditinjau (`order.get`). */
  readonly expectedUpdatedAt: string;
  readonly reason: string;
  readonly idempotencyKey: string;
}

/**
 * `accounting.openingBalance.voidOrder` — pesanan lama yang uangnya tidak pernah ada: dibatalkan ke
 * Ekuitas Saldo Awal, tanpa refund (DEC-R1A-91).
 */
export function voidOpeningOrder(
  call: DomainCall,
  input: VoidOpeningOrderInput,
): Promise<{ readonly orderId: string; readonly journalEntryId: string }> {
  const { idempotencyKey, ...payload } = input;
  let reason: string | null = null;
  return runMutation(
    call,
    {
      operation: 'accounting.openingBalance.voidOrder',
      permission: APPROVE,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapDocumentError,
      validate: (errors) => {
        checkUuid(errors, 'orderId', input.orderId);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        reason = reasonOf(errors, input.reason);
      },
    },
    async (tx, scope) => {
      const orderId = input.orderId.toLowerCase();
      const known = (await openingOrders(tx, scope, { ids: [orderId] }))[0];
      if (known === undefined || known.draft) throw notFound(scope.correlationId, 'Pesanan lama');
      const locked = await lockUnworkedOpeningOrders(tx, scope, [orderId]);
      if ((await orderVersion(tx, scope, orderId)) !== new Date(input.expectedUpdatedAt).getTime())
        throw new AppError(
          'CONFLICT',
          'Pesanan sudah diubah pengguna lain; muat ulang',
          scope.correlationId,
          { reason: 'STALE_ORDER' },
        );
      const deposit = (await openingDeposits(tx, { orderIds: [orderId] }))[0];
      if (deposit === undefined) throw notFound(scope.correlationId, 'Deposit pesanan lama');
      const period = await resolvePeriod(tx, scope, { mode: 'CURRENT' });
      await assertPolicyApproved(tx, scope);
      await cancelOpeningOrders(tx, scope, locked, 'OPENING_DEPOSIT_VOIDED');
      const m4 = (n: bigint): string => formatScaled(n, VALUE_SCALE);
      const total = m4(deposit.goods + deposit.shipping);
      const journalLines: SystemJournalLine[] = [
        { purpose: 'CUSTOMER_DEPOSIT', side: 'DEBIT', amount: m4(deposit.goods) },
        { purpose: 'SHIPPING_PASS_THROUGH', side: 'DEBIT', amount: m4(deposit.shipping) },
        { purpose: 'OPENING_BALANCE_EQUITY', side: 'CREDIT', amount: total },
      ];
      await lockJournalMappings(
        tx,
        scope,
        journalLines.map((l) => ({ purpose: l.purpose })),
      );
      const journal = await postSystemJournal(tx, scope, {
        sourceType: 'OPENING_DEPOSIT_VOID',
        sourceId: deposit.id,
        postingPurpose: 'P-16',
        documentDate: await companyToday(tx, scope),
        effectivePeriodId: period.periodId,
        description: `Pembatalan deposit saldo awal ${known.orderNumber}`,
        documentTotal: total,
        anchorSide: 'CREDIT',
        lines: journalLines.filter((l) => !/^0(\.0+)?$/.test(l.amount)),
      });
      if (journal.status === 'SKIPPED')
        throw new AppError('INTERNAL_ERROR', 'Jurnal P-16 tidak terbentuk', scope.correlationId);
      await reverseOpeningPayments(tx, scope, locked, journal.journalEntryId);
      await writeAudit(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        actorType: 'USER',
        actorId: scope.userId,
        action: 'opening_balance.order_voided',
        resourceType: 'order',
        resourceId: orderId,
        before: { status: 'CONFIRMED' },
        after: {
          status: 'CANCELLED',
          total,
          journalEntryId: journal.journalEntryId,
          reasonLength: [...(reason as string)].length,
        },
        correlationId: scope.correlationId,
      });
      return { result: { orderId, journalEntryId: journal.journalEntryId } };
    },
  );
}

export interface OpeningBalanceExport {
  readonly filename: string;
  readonly contentType: 'text/csv';
  readonly rowCount: number;
  readonly content: string;
}

/** Kolom bertipe teks; sisanya angka atau tanggal dan ditulis apa adanya. */
const TEXT_COLUMN = /^(kode|nama|nomor|tipe|referensi)_/;

/** `accounting.openingBalance.export` — laporan CSV satu jenis baris; diaudit. */
export function exportOpeningLines(
  call: DomainCall,
  input: { readonly openingBalanceId: string; readonly lineType: OpeningLineType },
): Promise<OpeningBalanceExport> {
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const doc = await readDocument(tx, scope, input.openingBalanceId);
      const lines = (await readOpeningLines(tx, scope, doc.id)).filter(
        (l) => l.lineType === input.lineType,
      );
      const refs = await refsOfLines(tx, scope, lines);
      const { columns } = OPENING_SPECS[input.lineType];
      const rows = lines.map((l) => {
        const cells = openingCells(l, refs);
        return columns.map((c) => (TEXT_COLUMN.test(c) ? text(cells[c]) : raw(cells[c])));
      });
      await audit(tx, scope, 'report.exported', doc.id, null, {
        report: 'OPENING_BALANCE',
        lineType: input.lineType,
        rowCount: rows.length,
      });
      return {
        filename: `saldo-awal_${input.lineType.toLowerCase()}_${doc.cut_over_date}.csv`,
        contentType: 'text/csv' as const,
        rowCount: rows.length,
        content: csv(columns, rows),
      };
    },
    (errors) => {
      requirePermission(call.ctx, 'accounting.export.create');
      checkUuid(errors, 'openingBalanceId', input.openingBalanceId);
      if (!OPENING_LINE_TYPES.includes(input.lineType))
        errors.add('lineType', 'Jenis baris tidak dikenal');
    },
  );
}
