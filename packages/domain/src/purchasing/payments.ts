/**
 * Pembayaran supplier — kontrak R1a `13` §6.2 (S8b; FR-101, DEC-R1A-73). Bill dikunci lebih dulu,
 * sehingga pembayaran, pembalikan, dan void bill yang sama berurutan.
 */
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import { getCashBankAccount } from '../accounting/admin.js';
import { companyCutOverDate } from '../accounting/opening.js';
import {
  journalNumbersOf,
  lockJournalMappings,
  postSystemJournal,
  reverseSystemJournal,
} from '../accounting/journal.js';
import type { SystemJournalLine } from '../accounting/journal.js';
import { resolvePeriod } from '../accounting/periods.js';
import {
  FieldErrors,
  NEXT_VERSION,
  checkInstant,
  checkUuid,
  runMutation,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import { companyToday, invalidState, notFound } from '../inventory/doc-common.js';
import { userNames } from '../rbac/enforce.js';
import { readBill } from './bills.js';
import type { BillHeader, SupplierBillStatus } from './bills.js';
import {
  PAYMENT_RECORD,
  assertFresh,
  audit,
  checkAmount,
  checkDate,
  checkText,
  event,
  mapPurchasingError,
  money,
  v4,
} from './common.js';
import { latestSupplierBankAccountId } from './suppliers.js';

export type SupplierPaymentStatus = 'POSTED' | 'REVERSED';

export interface SupplierPayment {
  readonly id: string;
  readonly paidOn: string;
  readonly amount: string;
  readonly reference: string;
  readonly cashBankAccountName: string;
  /** Rekening supplier saat dicatat; `null` bila belum diisi. */
  readonly supplierBank: { readonly bankName: string; readonly accountNumberLast4: string } | null;
  readonly status: SupplierPaymentStatus;
  readonly journalNumber: string | null;
  readonly recorded: { readonly name: string; readonly at: string };
  readonly reversal: {
    readonly name: string;
    readonly at: string;
    readonly reason: string;
    readonly journalNumber: string | null;
  } | null;
  readonly updatedAt: string;
}

/** Pembayaran satu bill, terlama dulu. */
export async function paymentsOfBill(
  tx: PoolClient,
  scope: CompanyScope,
  billId: string,
): Promise<SupplierPayment[]> {
  const { rows } = await tx.query<{
    id: string;
    paid_on: string;
    amount: string;
    reference: string;
    cash_bank_account_id: string;
    bank_name: string | null;
    last4: string | null;
    status: SupplierPaymentStatus;
    journal_entry_id: string;
    reversal_journal_id: string | null;
    reversed_by: string | null;
    reversed_at: Date | null;
    reversal_reason: string | null;
    created_by: string;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT p.id, to_char(p.paid_on, 'YYYY-MM-DD') AS paid_on, p.amount::text, p.reference,
            p.cash_bank_account_id, b.bank_name, right(b.account_number, 4) AS last4, p.status,
            p.journal_entry_id, p.reversal_journal_id, p.reversed_by, p.reversed_at,
            p.reversal_reason, p.created_by, p.created_at, p.updated_at
       FROM supplier_payments p
       LEFT JOIN supplier_bank_accounts b ON b.tenant_id = p.tenant_id
             AND b.company_id = p.company_id AND b.id = p.supplier_bank_account_id
      WHERE p.tenant_id = $1 AND p.company_id = $2 AND p.supplier_bill_id = $3 ORDER BY p.id`,
    [scope.tenantId, scope.companyId, billId],
  );
  const people = await userNames(
    tx,
    rows.flatMap((r) => [r.created_by, r.reversed_by]),
  );
  const numbers = await journalNumbersOf(
    tx,
    scope.companyId,
    rows
      .flatMap((r) => [r.journal_entry_id, r.reversal_journal_id])
      .filter((v): v is string => v !== null),
  );
  const accounts = new Map<string, string>();
  for (const id of new Set(rows.map((r) => r.cash_bank_account_id)))
    accounts.set(id, (await getCashBankAccount(tx, id))?.name ?? '');
  return rows.map((r) => ({
    id: r.id,
    paidOn: r.paid_on,
    amount: r.amount,
    reference: r.reference,
    cashBankAccountName: accounts.get(r.cash_bank_account_id) ?? '',
    supplierBank:
      r.bank_name === null ? null : { bankName: r.bank_name, accountNumberLast4: r.last4 ?? '' },
    status: r.status,
    journalNumber: numbers.get(r.journal_entry_id) ?? null,
    recorded: { name: people.get(r.created_by) ?? '', at: r.created_at.toISOString() },
    reversal:
      r.reversed_by === null
        ? null
        : {
            name: people.get(r.reversed_by) ?? '',
            at: (r.reversed_at as Date).toISOString(),
            reason: r.reversal_reason ?? '',
            journalNumber: numbers.get(r.reversal_journal_id ?? '') ?? null,
          },
    updatedAt: r.updated_at.toISOString(),
  }));
}

export interface SupplierPaymentWriteResult {
  readonly supplierPaymentId: string;
  readonly supplierBillId: string;
  readonly billStatus: SupplierBillStatus;
  readonly amountPaid: string;
  /** Versi bill. */
  readonly updatedAt: string;
}

/** `amount_paid` dan status bill (`13` §2.2). Bill sudah dikunci. */
async function setPaid(
  tx: PoolClient,
  scope: CompanyScope,
  h: BillHeader,
  paid: bigint,
): Promise<Omit<SupplierPaymentWriteResult, 'supplierPaymentId'>> {
  const status: SupplierBillStatus =
    paid === 0n ? 'POSTED' : paid === v4(h.total) ? 'PAID' : 'PARTIALLY_PAID';
  const { rows } = await tx.query<{ updated_at: Date }>(
    `UPDATE supplier_bills SET amount_paid = $4, status = $5, updated_at = ${NEXT_VERSION}
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3 RETURNING updated_at`,
    [scope.tenantId, scope.companyId, h.id, money(paid), status],
  );
  return {
    supplierBillId: h.id,
    billStatus: status,
    amountPaid: money(paid),
    updatedAt: (rows[0] as { updated_at: Date }).updated_at.toISOString(),
  };
}

const paymentEvent = (name: string, id: string, h: BillHeader) =>
  event(name, 'supplier_payment', id, { supplierPaymentId: id, supplierBillId: h.id });

export interface RecordSupplierPaymentInput {
  readonly supplierBillId: string;
  /** Versi bill yang dilihat pembayar. */
  readonly expectedUpdatedAt: string;
  readonly cashBankAccountId: string;
  readonly paidOn: string;
  readonly amount: string;
  readonly reference: string;
  readonly idempotencyKey: string;
}

/** `purchasing.payment.record` — P-10; bill tipe apa pun. */
export function recordSupplierPayment(
  call: DomainCall,
  input: RecordSupplierPaymentInput,
): Promise<SupplierPaymentWriteResult> {
  const { idempotencyKey, ...payload } = input;
  let amount = 0n;
  let paidOn = '';
  let reference = '';
  return runMutation(
    call,
    {
      operation: 'purchasing.payment.record',
      permission: PAYMENT_RECORD,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapPurchasingError,
      validate: (errors) => {
        checkUuid(errors, 'supplierBillId', input.supplierBillId);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        checkUuid(errors, 'cashBankAccountId', input.cashBankAccountId);
        paidOn = checkDate(errors, 'paidOn', input.paidOn) ?? '';
        amount = checkAmount(errors, 'amount', input.amount) ?? 0n;
        reference =
          checkText(errors, 'reference', input.reference, { max: 100, required: true }) ?? '';
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const h = await readBill(tx, scope, input.supplierBillId, true);
      if (h.status !== 'POSTED' && h.status !== 'PARTIALLY_PAID')
        throw invalidState(cid, 'Tagihan ini tidak menunggu pembayaran');
      assertFresh(h.updated_at, input.expectedUpdatedAt, 'STALE_BILL', cid);
      const open = v4(h.total) - v4(h.amount_paid);
      if (amount > open) {
        throw new AppError('VALIDATION_FAILED', 'Pembayaran melebihi sisa tagihan', cid, {
          reason: 'OVERPAYMENT',
          maximum: money(open),
        });
      }
      const bank = await getCashBankAccount(tx, input.cashBankAccountId.toLowerCase());
      const errors = new FieldErrors();
      if (bank === null || bank.status !== 'ACTIVE')
        errors.add('cashBankAccountId', 'Rekening kas/bank aktif milik company');
      // Pembayaran sebelum cut-over sudah termasuk di sisa utang saldo awal (`14` §6).
      const cutOver = h.bill_type === 'OPENING' ? await companyCutOverDate(tx, scope) : null;
      if (cutOver !== null && paidOn < cutOver)
        errors.add('paidOn', `Tidak boleh sebelum tanggal saldo awal, ${cutOver}`);
      else if (paidOn < h.bill_date || paidOn > (await companyToday(tx, scope)))
        errors.add('paidOn', 'Antara tanggal tagihan dan hari ini');
      errors.throwIfAny(cid);

      const id = uuidv7();
      const cashBankAccountId = (bank as { id: string }).id;
      const lines: SystemJournalLine[] = [
        { purpose: 'ACCOUNTS_PAYABLE', side: 'DEBIT', amount: money(amount) },
        { purpose: 'BANK', side: 'CREDIT', amount: money(amount), cashBankAccountId },
      ];
      const period = await resolvePeriod(tx, scope, { mode: 'CURRENT' });
      await lockJournalMappings(tx, scope, [
        { purpose: 'ACCOUNTS_PAYABLE' },
        { purpose: 'BANK', cashBankAccountId },
      ]);
      const journal = await postSystemJournal(tx, scope, {
        sourceType: 'SUPPLIER_PAYMENT',
        sourceId: id,
        postingPurpose: 'P-10',
        documentDate: paidOn,
        effectivePeriodId: period.periodId,
        description: `Pembayaran tagihan ${h.bill_number}`,
        documentTotal: money(amount),
        anchorSide: 'DEBIT',
        lines,
      });
      if (journal.status === 'SKIPPED')
        throw new AppError('INTERNAL_ERROR', 'Jurnal P-10 tidak terbentuk', cid);
      const supplierBankAccountId = await latestSupplierBankAccountId(tx, scope, h.supplier_id);
      await tx.query(
        `INSERT INTO supplier_payments (id, tenant_id, company_id, supplier_bill_id,
            cash_bank_account_id, supplier_bank_account_id, paid_on, amount, reference,
            journal_entry_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, $9, $10, $11)`,
        [
          id,
          scope.tenantId,
          scope.companyId,
          h.id,
          cashBankAccountId,
          supplierBankAccountId,
          paidOn,
          money(amount),
          reference,
          journal.journalEntryId,
          scope.userId,
        ],
      );
      const bill = await setPaid(tx, scope, h, v4(h.amount_paid) + amount);
      await audit(
        tx,
        scope,
        'supplier_payment.recorded',
        { type: 'supplier_payment', id },
        { billStatus: h.status, amountPaid: h.amount_paid },
        {
          supplierBillId: h.id,
          billStatus: bill.billStatus,
          amountPaid: bill.amountPaid,
          amount: money(amount),
          paidOn,
          cashBankAccountId,
          supplierBankAccountId,
          journalEntryId: journal.journalEntryId,
        },
      );
      return {
        result: { supplierPaymentId: id, ...bill },
        events: [paymentEvent('supplier_payment.recorded', id, h)],
      };
    },
  );
}

export interface ReverseSupplierPaymentInput {
  readonly supplierPaymentId: string;
  readonly expectedUpdatedAt: string;
  readonly reason: string;
  readonly idempotencyKey: string;
}

/** `purchasing.payment.reverse` — salah input atau transfer yang kembali. */
export function reverseSupplierPayment(
  call: DomainCall,
  input: ReverseSupplierPaymentInput,
): Promise<SupplierPaymentWriteResult> {
  const { idempotencyKey, ...payload } = input;
  let reason: string | null = null;
  return runMutation(
    call,
    {
      operation: 'purchasing.payment.reverse',
      permission: PAYMENT_RECORD,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapPurchasingError,
      validate: (errors) => {
        checkUuid(errors, 'supplierPaymentId', input.supplierPaymentId);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        reason = checkText(errors, 'reason', input.reason, { min: 3, max: 500, required: true });
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const id = input.supplierPaymentId.toLowerCase();
      const read = async (lock: boolean) => {
        const { rows } = await tx.query<{
          supplier_bill_id: string;
          cash_bank_account_id: string;
          amount: string;
          status: SupplierPaymentStatus;
          journal_entry_id: string;
          updated_at: Date;
        }>(
          `SELECT supplier_bill_id, cash_bank_account_id, amount::text, status, journal_entry_id,
                  updated_at
             FROM supplier_payments
            WHERE tenant_id = $1 AND company_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`,
          [scope.tenantId, scope.companyId, id],
        );
        if (rows[0] === undefined) throw notFound(cid, 'Pembayaran');
        return rows[0];
      };
      // Bill sebuah pembayaran tidak pernah berubah, jadi aman dibaca sebelum dikunci.
      const h = await readBill(tx, scope, (await read(false)).supplier_bill_id, true);
      const p = await read(true);
      if (p.status !== 'POSTED') throw invalidState(cid, 'Pembayaran sudah dibalik');
      assertFresh(p.updated_at, input.expectedUpdatedAt, 'STALE_PAYMENT', cid);
      const period = await resolvePeriod(tx, scope, { mode: 'CURRENT' });
      await lockJournalMappings(tx, scope, [
        { purpose: 'ACCOUNTS_PAYABLE' },
        { purpose: 'BANK', cashBankAccountId: p.cash_bank_account_id },
      ]);
      const reversal = await reverseSystemJournal(tx, scope, {
        journalEntryId: p.journal_entry_id,
        sourceType: 'SUPPLIER_PAYMENT_REVERSAL',
        sourceId: id,
        postingPurpose: 'P-10',
        documentDate: await companyToday(tx, scope),
        effectivePeriodId: period.periodId,
        description: `Pembalikan pembayaran tagihan ${h.bill_number}`,
      });
      await tx.query(
        `UPDATE supplier_payments SET status = 'REVERSED', reversal_journal_id = $4,
            reversed_by = $5, reversed_at = now(), reversal_reason = $6, updated_at = ${NEXT_VERSION}
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
        [scope.tenantId, scope.companyId, id, reversal.journalEntryId, scope.userId, reason],
      );
      const bill = await setPaid(tx, scope, h, v4(h.amount_paid) - v4(p.amount));
      await audit(
        tx,
        scope,
        'supplier_payment.reversed',
        { type: 'supplier_payment', id },
        { status: 'POSTED', billStatus: h.status, amountPaid: h.amount_paid },
        {
          status: 'REVERSED',
          supplierBillId: h.id,
          billStatus: bill.billStatus,
          amountPaid: bill.amountPaid,
          journalEntryId: reversal.journalEntryId,
          reasonLength: [...(reason as string)].length,
        },
      );
      return {
        result: { supplierPaymentId: id, ...bill },
        events: [paymentEvent('supplier_payment.reversed', id, h)],
      };
    },
  );
}
