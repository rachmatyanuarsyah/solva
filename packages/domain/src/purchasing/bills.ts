/**
 * Tagihan kurir — kontrak R1a `13` §6 (S8b; FR-080, DEC-R1A-65, DEC-R1A-68). Titipan ongkir dan
 * shipment diakses lewat Order (`13` §1).
 *
 * Urutan lock: `supplier_bills` → `orders` → shipment → periode → mapping → counter jurnal.
 */
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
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
  requirePermission,
  runMutation,
  runQuery,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import { CHARGE_KINDS } from '../fulfillment/shipment-billing.js';
import type { ChargeKind } from '../fulfillment/shipment-billing.js';
import {
  checkUuidField,
  companyToday,
  invalidState,
  notFound,
  pageArgs,
} from '../inventory/doc-common.js';
import type { Page } from '../inventory/doc-common.js';
import {
  describeShipments,
  evaluateCharges,
  lockChargesForVoid,
  matchTracking,
  recordCharges,
  voidCharges,
  waiveFulfillmentBilling,
} from '../order/courier-billing.js';
import type { BillableShipment, ChargeLine, ChargeProblem } from '../order/courier-billing.js';
import { userNames } from '../rbac/enforce.js';
import {
  BILL_MANAGE,
  MAX_LINES,
  PAYMENT_RECORD,
  READ,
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
import { paymentsOfBill } from './payments.js';
import type { SupplierPayment } from './payments.js';
import { requireActiveSupplier, supplierNames } from './suppliers.js';

export const SUPPLIER_BILL_STATUSES = [
  'DRAFT',
  'POSTED',
  'PARTIALLY_PAID',
  'PAID',
  'VOID',
] as const;
export type SupplierBillStatus = (typeof SUPPLIER_BILL_STATUSES)[number];
export type SupplierBillType = 'COURIER' | 'OPENING';

export interface BillHeader {
  id: string;
  bill_type: SupplierBillType;
  supplier_id: string;
  bill_number: string;
  bill_date: string;
  due_date: string;
  total: string;
  amount_paid: string;
  status: SupplierBillStatus;
  journal_entry_id: string | null;
  void_journal_id: string | null;
  posted_by: string | null;
  posted_at: Date | null;
  voided_by: string | null;
  voided_at: Date | null;
  void_reason: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

const HEADER = `id, bill_type, supplier_id, bill_number, to_char(bill_date, 'YYYY-MM-DD') AS bill_date,
  to_char(due_date, 'YYYY-MM-DD') AS due_date, total::text, amount_paid::text, status,
  journal_entry_id, void_journal_id, posted_by, posted_at, voided_by, voided_at, void_reason,
  created_by, created_at, updated_at`;

export async function readBill(
  tx: PoolClient,
  scope: CompanyScope,
  id: string,
  lock: boolean,
): Promise<BillHeader> {
  const { rows } = await tx.query<BillHeader>(
    `SELECT ${HEADER} FROM supplier_bills
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`,
    [scope.tenantId, scope.companyId, id.toLowerCase()],
  );
  if (rows[0] === undefined) throw notFound(scope.correlationId, 'Tagihan');
  return rows[0];
}

interface BillLineRow {
  id: string;
  line_no: number;
  shipment_id: string;
  order_id: string;
  charge_kind: ChargeKind;
  amount: string;
  pass_through_amount: string | null;
  seller_amount: string | null;
}

async function readLines(
  tx: PoolClient,
  scope: CompanyScope,
  billId: string,
): Promise<BillLineRow[]> {
  const { rows } = await tx.query<BillLineRow>(
    `SELECT id, line_no, shipment_id, order_id, charge_kind, amount::text,
            pass_through_amount::text, seller_amount::text
       FROM supplier_bill_lines
      WHERE tenant_id = $1 AND company_id = $2 AND supplier_bill_id = $3 ORDER BY line_no`,
    [scope.tenantId, scope.companyId, billId],
  );
  return rows;
}

// ---------------------------------------------------------------------------
// Baca
// ---------------------------------------------------------------------------

export interface SupplierBillSummary {
  readonly id: string;
  readonly billType: SupplierBillType;
  readonly billNumber: string;
  readonly supplierId: string;
  readonly supplierName: string;
  readonly billDate: string;
  readonly dueDate: string;
  readonly total: string;
  readonly amountPaid: string;
  readonly status: SupplierBillStatus;
}

interface PersonAt {
  readonly name: string;
  readonly at: string;
}

export interface SupplierBillLine {
  readonly id: string;
  readonly lineNo: number;
  readonly shipmentId: string;
  readonly orderNumber: string;
  readonly trackingNumber: string | null;
  readonly courierName: string;
  readonly chargeKind: ChargeKind;
  readonly amount: string;
  /** `null` selama draf; lihat `bill.preview`. */
  readonly passThroughAmount: string | null;
  readonly sellerAmount: string | null;
}

export interface SupplierBill extends SupplierBillSummary {
  readonly created: PersonAt;
  readonly posted: PersonAt | null;
  readonly voided: (PersonAt & { readonly reason: string }) | null;
  readonly journalNumber: string | null;
  readonly voidJournalNumber: string | null;
  readonly updatedAt: string;
  readonly lines: readonly SupplierBillLine[];
  readonly payments: readonly SupplierPayment[];
}

const summary = (h: BillHeader, names: ReadonlyMap<string, string>): SupplierBillSummary => ({
  id: h.id,
  billType: h.bill_type,
  billNumber: h.bill_number,
  supplierId: h.supplier_id,
  supplierName: names.get(h.supplier_id) ?? '',
  billDate: h.bill_date,
  dueDate: h.due_date,
  total: h.total,
  amountPaid: h.amount_paid,
  status: h.status,
});

/** `purchasing.bill.list` — terbaru dulu. */
export function listSupplierBills(
  call: DomainCall,
  input: {
    readonly status?: unknown;
    readonly supplierId?: unknown;
    /** Jatuh tempo sampai tanggal ini. */
    readonly dueUntil?: unknown;
    readonly cursor?: unknown;
    readonly limit?: unknown;
  } = {},
): Promise<Page<SupplierBillSummary>> {
  let page = { cursor: null as string | null, limit: 50 };
  let dueUntil: string | null = null;
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const { rows } = await tx.query<BillHeader>(
        `SELECT ${HEADER} FROM supplier_bills
          WHERE tenant_id = $1 AND company_id = $2 AND ($3::text IS NULL OR status = $3)
            AND ($4::uuid IS NULL OR supplier_id = $4) AND ($5::date IS NULL OR due_date <= $5)
            AND ($6::uuid IS NULL OR id < $6)
          ORDER BY id DESC LIMIT $7`,
        [
          scope.tenantId,
          scope.companyId,
          input.status ?? null,
          input.supplierId ?? null,
          dueUntil,
          page.cursor,
          page.limit + 1,
        ],
      );
      const shown = rows.slice(0, page.limit);
      const names = await supplierNames(
        tx,
        scope,
        shown.map((h) => h.supplier_id),
      );
      return {
        items: shown.map((h) => summary(h, names)),
        nextCursor: rows.length > page.limit ? (shown.at(-1)?.id ?? null) : null,
      };
    },
    (errors) => {
      page = pageArgs(errors, input);
      checkUuid(errors, 'supplierId', input.supplierId, true);
      if (input.dueUntil !== undefined && input.dueUntil !== null)
        dueUntil = checkDate(errors, 'dueUntil', input.dueUntil);
      if (
        input.status !== undefined &&
        input.status !== null &&
        !(SUPPLIER_BILL_STATUSES as readonly unknown[]).includes(input.status)
      )
        errors.add('status', `Salah satu dari ${SUPPLIER_BILL_STATUSES.join(', ')}`);
    },
  );
}

/** `purchasing.bill.get`. */
export function getSupplierBill(
  call: DomainCall,
  input: { readonly supplierBillId?: unknown },
): Promise<SupplierBill> {
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const h = await readBill(tx, scope, input.supplierBillId as string, false);
      const lines = await readLines(tx, scope, h.id);
      const names = await supplierNames(tx, scope, [h.supplier_id]);
      const shipments = await describeShipments(
        tx,
        scope,
        lines.map((l) => l.shipment_id),
      );
      const people = await userNames(tx, [h.created_by, h.posted_by, h.voided_by]);
      const numbers = await journalNumbersOf(
        tx,
        scope.companyId,
        [h.journal_entry_id, h.void_journal_id].filter((v): v is string => v !== null),
      );
      const person = (id: string | null, at: Date | null): PersonAt | null =>
        id === null || at === null ? null : { name: people.get(id) ?? '', at: at.toISOString() };
      const voided = person(h.voided_by, h.voided_at);
      return {
        ...summary(h, names),
        created: person(h.created_by, h.created_at) as PersonAt,
        posted: person(h.posted_by, h.posted_at),
        voided: voided === null ? null : { ...voided, reason: h.void_reason ?? '' },
        journalNumber: numbers.get(h.journal_entry_id ?? '') ?? null,
        voidJournalNumber: numbers.get(h.void_journal_id ?? '') ?? null,
        updatedAt: h.updated_at.toISOString(),
        lines: lines.map((l) => {
          const s = shipments.get(l.shipment_id);
          return {
            id: l.id,
            lineNo: l.line_no,
            shipmentId: l.shipment_id,
            orderNumber: s?.orderNumber ?? '',
            trackingNumber: s?.trackingNumber ?? null,
            courierName: s?.courierName ?? '',
            chargeKind: l.charge_kind,
            amount: l.amount,
            passThroughAmount: l.pass_through_amount,
            sellerAmount: l.seller_amount,
          };
        }),
        payments: await paymentsOfBill(tx, scope, h.id),
      };
    },
    (errors) => checkUuid(errors, 'supplierBillId', input.supplierBillId),
  );
}

export interface MatchedTracking {
  /** Resi seperti dikirim, tanpa spasi tepi. */
  readonly trackingNumber: string;
  readonly result: 'MATCHED' | 'UNKNOWN' | 'AMBIGUOUS';
  /** Resi yang sama sudah muncul lebih dulu di daftar. */
  readonly repeated: boolean;
  /** Satu bila `MATCHED`; beberapa bila `AMBIGUOUS`. */
  readonly shipments: readonly BillableShipment[];
}

/** `purchasing.bill.matchShipments` — hasil menurut urutan input. */
export function matchBillShipments(
  call: DomainCall,
  input: { readonly trackingNumbers?: unknown },
): Promise<{ readonly items: readonly MatchedTracking[] }> {
  let list: string[] = [];
  return runQuery(
    call,
    BILL_MANAGE,
    async (tx, scope) => {
      const found = await matchTracking(
        tx,
        scope,
        list.map((t) => t.toUpperCase()),
      );
      const seen = new Set<string>();
      return {
        items: list.map((trackingNumber) => {
          const key = trackingNumber.toUpperCase();
          const shipments = found.get(key) ?? [];
          const repeated = seen.has(key);
          seen.add(key);
          return {
            trackingNumber,
            result:
              shipments.length === 0
                ? ('UNKNOWN' as const)
                : shipments.length === 1
                  ? ('MATCHED' as const)
                  : ('AMBIGUOUS' as const),
            repeated,
            shipments,
          };
        }),
      };
    },
    (errors) => {
      const v = input.trackingNumbers;
      if (!Array.isArray(v) || v.length < 1 || v.length > MAX_LINES) {
        errors.add('trackingNumbers', `1–${String(MAX_LINES)} resi`);
        return;
      }
      list = v.map((t: unknown, i) => {
        const text = typeof t === 'string' ? t.trim() : '';
        if (text.length < 1 || text.length > 64)
          errors.add(`trackingNumbers.${String(i)}`, '1–64 karakter');
        return text;
      });
    },
  );
}

// ---------------------------------------------------------------------------
// Baris input
// ---------------------------------------------------------------------------

export interface BillLineInput {
  readonly shipmentId: string;
  readonly chargeKind: ChargeKind;
  readonly amount: string;
}

function normalizeLines(errors: FieldErrors, value: unknown): ChargeLine[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_LINES) {
    errors.add('lines', `1–${String(MAX_LINES)} baris`);
    return [];
  }
  const seen = new Set<string>();
  const out: ChargeLine[] = [];
  value.forEach((raw: unknown, i) => {
    const l = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    const f = (name: string): string => `lines.${String(i)}.${name}`;
    const shipmentId = checkUuidField(errors, f('shipmentId'), l['shipmentId']);
    const kind = l['chargeKind'];
    if (!(CHARGE_KINDS as readonly unknown[]).includes(kind))
      errors.add(f('chargeKind'), `Salah satu dari ${CHARGE_KINDS.join(', ')}`);
    const amount = checkAmount(errors, f('amount'), l['amount']);
    const key = `${String(shipmentId)}|${String(kind)}`;
    if (shipmentId !== null && seen.has(key))
      errors.add(f('shipmentId'), 'Pengiriman dan jenis yang sama sudah ada di baris lain');
    seen.add(key);
    if (shipmentId !== null && amount !== null)
      out.push({ shipmentId, kind: kind as ChargeKind, amount });
  });
  return out;
}

const PROBLEM_TEXT: Readonly<Record<ChargeProblem, string>> = {
  SHIPMENT_NOT_FOUND: 'Pengiriman tidak ditemukan',
  SHIPMENT_NOT_BOOKED: 'Resi pengiriman belum dicatat',
  SELF_DELIVERY: 'Diantar toko tidak dapat ditagih kurir',
  SHIPMENT_ALREADY_BILLED: 'Pengiriman sudah ditagih di tagihan lain',
  MAIN_CHARGE_REQUIRED: 'Ongkir utama pengiriman ini belum ditagih',
  PASS_THROUGH_MISMATCH: 'Titipan ongkir order belum lengkap; jalankan skrip susulan titipan',
};

// ---------------------------------------------------------------------------
// Pratinjau
// ---------------------------------------------------------------------------

export interface BillPreview {
  readonly lines: readonly {
    readonly shipmentId: string;
    readonly chargeKind: ChargeKind;
    readonly amount: string;
    readonly orderNumber: string | null;
    readonly problem: ChargeProblem | null;
    readonly billedIn: string | null;
    readonly passThroughAmount: string;
    readonly sellerAmount: string;
  }[];
  readonly lineTotal: string;
  readonly passThroughTotal: string;
  readonly sellerTotal: string;
}

const sum = (values: readonly bigint[]): bigint => values.reduce((a, v) => a + v, 0n);

/** `purchasing.bill.preview` — pembagian §7.1 tanpa menulis dan tanpa lock. */
export function previewSupplierBill(
  call: DomainCall,
  input: { readonly lines?: unknown },
): Promise<BillPreview> {
  let lines: ChargeLine[] = [];
  return runQuery(
    call,
    BILL_MANAGE,
    async (tx, scope) => {
      const items = await evaluateCharges(tx, scope, lines, false);
      return {
        lines: items.map((l) => ({
          shipmentId: l.shipmentId,
          chargeKind: l.kind,
          amount: money(l.amount),
          orderNumber: l.orderNumber,
          problem: l.problem,
          billedIn: l.billedIn,
          passThroughAmount: money(l.passThrough),
          sellerAmount: money(l.seller),
        })),
        lineTotal: money(sum(items.map((l) => l.amount))),
        passThroughTotal: money(sum(items.map((l) => l.passThrough))),
        sellerTotal: money(sum(items.map((l) => l.seller))),
      };
    },
    (errors) => {
      lines = normalizeLines(errors, input.lines);
    },
  );
}

// ---------------------------------------------------------------------------
// Draf
// ---------------------------------------------------------------------------

export interface SaveBillDraftInput {
  /** Kosong = tagihan baru. */
  readonly supplierBillId?: string | null;
  readonly expectedUpdatedAt?: string | null;
  readonly supplierId: string;
  readonly billNumber: string;
  readonly billDate: string;
  /** Default `billDate` + termin supplier. */
  readonly dueDate?: string | null;
  readonly total: string;
  readonly lines: readonly BillLineInput[];
  readonly idempotencyKey: string;
}

export interface SupplierBillWriteResult {
  readonly supplierBillId: string;
  readonly billNumber: string;
  readonly status: SupplierBillStatus;
  readonly updatedAt: string;
}

export interface SaveBillDraftResult extends SupplierBillWriteResult {
  /** Pengiriman yang juga ada di draf lain; peringatan saja (`13` §6). */
  readonly alsoInDrafts: readonly { readonly shipmentId: string; readonly billNumber: string }[];
}

const written = (h: {
  id: string;
  bill_number: string;
  status: SupplierBillStatus;
  updated_at: Date;
}): SupplierBillWriteResult => ({
  supplierBillId: h.id,
  billNumber: h.bill_number,
  status: h.status,
  updatedAt: h.updated_at.toISOString(),
});

const RETURNING = `RETURNING id, bill_number, status, updated_at`;
type Written = Parameters<typeof written>[0];

/** `purchasing.bill.saveDraft` — membuat, atau mengganti seluruh isi draf. */
export function saveSupplierBillDraft(
  call: DomainCall,
  input: SaveBillDraftInput,
): Promise<SaveBillDraftResult> {
  const { idempotencyKey, ...payload } = input;
  const billId = input.supplierBillId ?? null;
  let f = { supplierId: '', number: '', date: '', due: null as string | null, total: 0n };
  let lines: ChargeLine[] = [];
  return runMutation(
    call,
    {
      operation: 'purchasing.bill.saveDraft',
      permission: BILL_MANAGE,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapPurchasingError,
      validate: (errors) => {
        if (billId !== null) {
          checkUuid(errors, 'supplierBillId', billId);
          checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        }
        const date = checkDate(errors, 'billDate', input.billDate);
        const due =
          input.dueDate === undefined || input.dueDate === null
            ? null
            : checkDate(errors, 'dueDate', input.dueDate);
        if (date !== null && due !== null && due < date)
          errors.add('dueDate', 'Tidak boleh sebelum tanggal tagihan');
        f = {
          supplierId: checkUuidField(errors, 'supplierId', input.supplierId) ?? '',
          number:
            checkText(errors, 'billNumber', input.billNumber, { max: 60, required: true }) ?? '',
          date: date ?? '',
          due,
          total: checkAmount(errors, 'total', input.total) ?? 0n,
        };
        lines = normalizeLines(errors, input.lines);
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const before = billId === null ? null : await readBill(tx, scope, billId, true);
      if (before !== null) {
        if (before.status !== 'DRAFT' || before.bill_type !== 'COURIER')
          throw invalidState(cid, 'Hanya tagihan draf yang dapat diubah');
        assertFresh(before.updated_at, input.expectedUpdatedAt as string, 'STALE_BILL', cid);
      }
      const { paymentTermDays } = await requireActiveSupplier(tx, scope, f.supplierId, 'COURIER');
      const shipments = await describeShipments(
        tx,
        scope,
        lines.map((l) => l.shipmentId),
      );
      const errors = new FieldErrors();
      if (f.date > (await companyToday(tx, scope)))
        errors.add('billDate', 'Tidak boleh di masa depan');
      lines.forEach((l, i) => {
        if (!shipments.has(l.shipmentId))
          errors.add(`lines.${String(i)}.shipmentId`, PROBLEM_TEXT.SHIPMENT_NOT_FOUND);
      });
      errors.throwIfAny(cid);

      const id = before?.id ?? uuidv7();
      const fields = [f.supplierId, f.number, f.date, f.due, paymentTermDays, money(f.total)];
      const { rows } =
        before === null
          ? await tx.query<Written>(
              `INSERT INTO supplier_bills (id, tenant_id, company_id, bill_type, supplier_type,
                  supplier_id, bill_number, bill_date, due_date, total, created_by)
               VALUES ($1, $2, $3, 'COURIER', 'COURIER', $4, $5, $6::date,
                       coalesce($7::date, $6::date + $8::int), $9, $10) ${RETURNING}`,
              [id, scope.tenantId, scope.companyId, ...fields, scope.userId],
            )
          : await tx.query<Written>(
              `UPDATE supplier_bills SET supplier_id = $4, bill_number = $5, bill_date = $6::date,
                  due_date = coalesce($7::date, $6::date + $8::int), total = $9,
                  updated_at = ${NEXT_VERSION}
                WHERE id = $1 AND tenant_id = $2 AND company_id = $3 ${RETURNING}`,
              [id, scope.tenantId, scope.companyId, ...fields],
            );
      if (before !== null) {
        await tx.query(
          `DELETE FROM supplier_bill_lines
            WHERE tenant_id = $1 AND company_id = $2 AND supplier_bill_id = $3`,
          [scope.tenantId, scope.companyId, id],
        );
      }
      await tx.query(
        `INSERT INTO supplier_bill_lines (id, tenant_id, company_id, supplier_bill_id, line_no,
            shipment_id, order_id, charge_kind, amount)
         SELECT id, $1, $2, $3, n, shipment_id, order_id, kind, amount
           FROM unnest($4::uuid[], $5::uuid[], $6::uuid[], $7::text[], $8::numeric[])
             WITH ORDINALITY AS x(id, shipment_id, order_id, kind, amount, n)`,
        [
          scope.tenantId,
          scope.companyId,
          id,
          lines.map(() => uuidv7()),
          lines.map((l) => l.shipmentId),
          lines.map((l) => shipments.get(l.shipmentId)?.orderId),
          lines.map((l) => l.kind),
          lines.map((l) => money(l.amount)),
        ],
      );
      const { rows: drafts } = await tx.query<{ shipment_id: string; bill_number: string }>(
        `SELECT DISTINCT l.shipment_id, b.bill_number
           FROM supplier_bill_lines l
           JOIN supplier_bills b ON b.tenant_id = l.tenant_id AND b.company_id = l.company_id
                                AND b.id = l.supplier_bill_id AND b.status = 'DRAFT'
          WHERE l.tenant_id = $1 AND l.company_id = $2 AND l.shipment_id = ANY($3::uuid[])
            AND b.id <> $4 ORDER BY b.bill_number, l.shipment_id`,
        [scope.tenantId, scope.companyId, lines.map((l) => l.shipmentId), id],
      );
      await audit(
        tx,
        scope,
        before === null ? 'supplier_bill.created' : 'supplier_bill.updated',
        { type: 'supplier_bill', id },
        before === null ? null : { supplierId: before.supplier_id, total: before.total },
        { supplierId: f.supplierId, total: money(f.total), lineCount: lines.length },
      );
      return {
        result: {
          ...written(rows[0] as Written),
          alsoInDrafts: drafts.map((d) => ({
            shipmentId: d.shipment_id,
            billNumber: d.bill_number,
          })),
        },
      };
    },
  );
}

// ---------------------------------------------------------------------------
// Posting (P-09)
// ---------------------------------------------------------------------------

export interface SupplierBillActionInput {
  readonly supplierBillId: string;
  readonly expectedUpdatedAt: string;
  readonly idempotencyKey: string;
}

const billEvent = (name: string, h: BillHeader) =>
  event(name, 'supplier_bill', h.id, { supplierBillId: h.id, supplierId: h.supplier_id });

const debit = (purpose: string, amount: bigint): SystemJournalLine[] =>
  amount === 0n ? [] : [{ purpose, side: 'DEBIT', amount: money(amount) }];

/** `purchasing.bill.post` (`13` §6.1). */
export function postSupplierBill(
  call: DomainCall,
  input: SupplierBillActionInput,
): Promise<SupplierBillWriteResult> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'purchasing.bill.post',
      permission: BILL_MANAGE,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapPurchasingError,
      validate: (errors) => {
        checkUuid(errors, 'supplierBillId', input.supplierBillId);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const h = await readBill(tx, scope, input.supplierBillId, true);
      if (h.status !== 'DRAFT') throw invalidState(cid, 'Hanya tagihan draf yang dapat diposting');
      assertFresh(h.updated_at, input.expectedUpdatedAt, 'STALE_BILL', cid);
      await requireActiveSupplier(tx, scope, h.supplier_id, 'COURIER');
      const rows = await readLines(tx, scope, h.id);
      const lineTotal = sum(rows.map((l) => v4(l.amount)));
      if (lineTotal !== v4(h.total)) {
        throw new AppError('VALIDATION_FAILED', 'Jumlah baris tidak sama dengan total', cid, {
          reason: 'TOTAL_MISMATCH',
          lineTotal: money(lineTotal),
          total: h.total,
        });
      }
      const evaluated = await evaluateCharges(
        tx,
        scope,
        rows.map((l) => ({
          shipmentId: l.shipment_id,
          kind: l.charge_kind,
          amount: v4(l.amount),
        })),
        true,
      );
      const charges = evaluated.map((e, i) => ({
        ...e,
        billLineId: (rows[i] as BillLineRow).id,
        lineNo: (rows[i] as BillLineRow).line_no,
      }));
      rejectProblems(charges, cid);

      await tx.query(
        `UPDATE supplier_bill_lines l SET pass_through_amount = x.pass, seller_amount = x.seller
           FROM unnest($3::uuid[], $4::numeric[], $5::numeric[]) AS x(id, pass, seller)
          WHERE l.tenant_id = $1 AND l.company_id = $2 AND l.id = x.id`,
        [
          scope.tenantId,
          scope.companyId,
          charges.map((c) => c.billLineId),
          charges.map((c) => money(c.passThrough)),
          charges.map((c) => money(c.seller)),
        ],
      );
      await recordCharges(tx, scope, h.bill_number, charges);

      const passThrough = sum(charges.map((c) => c.passThrough));
      const seller = sum(charges.map((c) => c.seller));
      const lines: SystemJournalLine[] = [
        ...debit('SHIPPING_PASS_THROUGH', passThrough),
        ...debit('SHIPPING_EXPENSE_SELLER', seller),
        { purpose: 'ACCOUNTS_PAYABLE', side: 'CREDIT', amount: h.total },
      ];
      const period = await resolvePeriod(tx, scope, { mode: 'CURRENT' });
      await lockJournalMappings(
        tx,
        scope,
        lines.map((l) => ({ purpose: l.purpose })),
      );
      const journal = await postSystemJournal(tx, scope, {
        sourceType: 'SUPPLIER_BILL',
        sourceId: h.id,
        postingPurpose: 'P-09',
        documentDate: h.bill_date,
        effectivePeriodId: period.periodId,
        description: `Tagihan kurir ${h.bill_number}`,
        documentTotal: h.total,
        anchorSide: 'CREDIT',
        lines,
      });
      if (journal.status === 'SKIPPED')
        throw new AppError('INTERNAL_ERROR', 'Jurnal P-09 tidak terbentuk', cid);
      const { rows: done } = await tx.query<Written>(
        `UPDATE supplier_bills SET status = 'POSTED', journal_entry_id = $4, posted_by = $5,
            posted_at = now(), updated_at = ${NEXT_VERSION}
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3 ${RETURNING}`,
        [scope.tenantId, scope.companyId, h.id, journal.journalEntryId, scope.userId],
      );
      await audit(
        tx,
        scope,
        'supplier_bill.posted',
        { type: 'supplier_bill', id: h.id },
        { status: 'DRAFT' },
        {
          status: 'POSTED',
          total: h.total,
          passThroughAmount: money(passThrough),
          sellerAmount: money(seller),
          journalEntryId: journal.journalEntryId,
        },
      );
      return {
        result: written(done[0] as Written),
        events: [billEvent('supplier_bill.posted', h)],
      };
    },
  );
}

/** Baris yang tidak boleh diposting; `details.lines` memuat nomor baris dan bill penagihnya. */
function rejectProblems(
  charges: readonly {
    readonly problem: ChargeProblem | null;
    readonly lineNo: number;
    readonly shipmentId: string;
    readonly billedIn: string | null;
  }[],
  correlationId: string,
): void {
  const first = charges.find((c) => c.problem !== null)?.problem ?? null;
  if (first === null) return;
  const lines = charges
    .filter((c) => c.problem === first)
    .map((c) => ({
      lineNo: c.lineNo,
      shipmentId: c.shipmentId,
      ...(first === 'SHIPMENT_ALREADY_BILLED' ? { billNumber: c.billedIn } : {}),
    }));
  throw new AppError(
    first === 'SHIPMENT_ALREADY_BILLED'
      ? 'CONFLICT'
      : first === 'PASS_THROUGH_MISMATCH'
        ? 'INTERNAL_ERROR'
        : 'VALIDATION_FAILED',
    PROBLEM_TEXT[first],
    correlationId,
    { reason: first, lines },
  );
}

// ---------------------------------------------------------------------------
// Void
// ---------------------------------------------------------------------------

/** `purchasing.bill.void` (`13` §6.1): draf, atau diposting tanpa pembayaran. */
export function voidSupplierBill(
  call: DomainCall,
  input: SupplierBillActionInput & { readonly reason: string },
): Promise<SupplierBillWriteResult> {
  const { idempotencyKey, ...payload } = input;
  let reason: string | null = null;
  return runMutation(
    call,
    {
      operation: 'purchasing.bill.void',
      permission: BILL_MANAGE,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapPurchasingError,
      validate: (errors) => {
        checkUuid(errors, 'supplierBillId', input.supplierBillId);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        reason = checkText(errors, 'reason', input.reason, { min: 3, max: 500, required: true });
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const h = await readBill(tx, scope, input.supplierBillId, true);
      if (h.status === 'PARTIALLY_PAID' || h.status === 'PAID') {
        throw new AppError(
          'INVALID_STATE_TRANSITION',
          'Balik semua pembayarannya lebih dulu',
          cid,
          { reason: 'BILL_HAS_PAYMENT' },
        );
      }
      if (h.status === 'VOID') throw invalidState(cid, 'Tagihan sudah dibatalkan');
      // Mengubah Ekuitas Saldo Awal: hanya pemegang izin pembayaran supplier (DEC-R1A-90).
      if (h.bill_type === 'OPENING') requirePermission(call.ctx, PAYMENT_RECORD);
      assertFresh(h.updated_at, input.expectedUpdatedAt, 'STALE_BILL', cid);
      const voidJournalId =
        h.status === 'DRAFT'
          ? null
          : h.bill_type === 'OPENING'
            ? await writeOffOpening(tx, scope, h)
            : await reversePosted(tx, scope, h);
      const { rows } = await tx.query<Written>(
        `UPDATE supplier_bills SET status = 'VOID', void_journal_id = $4, voided_by = $5,
            voided_at = now(), void_reason = $6, updated_at = ${NEXT_VERSION}
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3 ${RETURNING}`,
        [scope.tenantId, scope.companyId, h.id, voidJournalId, scope.userId, reason],
      );
      await audit(
        tx,
        scope,
        'supplier_bill.voided',
        { type: 'supplier_bill', id: h.id },
        { status: h.status },
        {
          status: 'VOID',
          total: h.total,
          journalEntryId: voidJournalId,
          reasonLength: [...(reason as string)].length,
        },
      );
      return {
        result: written(rows[0] as Written),
        events: h.status === 'DRAFT' ? [] : [billEvent('supplier_bill.voided', h)],
      };
    },
  );
}

/**
 * Utang saldo awal yang salah dikembalikan ke Ekuitas Saldo Awal dengan jurnal baru di periode
 * berjalan: satu jurnal P-16 dokumen tidak dapat dibalik sebagian (`14` §6).
 */
async function writeOffOpening(
  tx: PoolClient,
  scope: CompanyScope,
  h: BillHeader,
): Promise<string> {
  const period = await resolvePeriod(tx, scope, { mode: 'CURRENT' });
  await lockJournalMappings(tx, scope, [
    { purpose: 'ACCOUNTS_PAYABLE' },
    { purpose: 'OPENING_BALANCE_EQUITY' },
  ]);
  const journal = await postSystemJournal(tx, scope, {
    sourceType: 'SUPPLIER_BILL_VOID',
    sourceId: h.id,
    postingPurpose: 'P-16',
    documentDate: await companyToday(tx, scope),
    effectivePeriodId: period.periodId,
    description: `Pembatalan utang saldo awal ${h.bill_number}`,
    documentTotal: h.total,
    anchorSide: 'DEBIT',
    lines: [
      { purpose: 'ACCOUNTS_PAYABLE', side: 'DEBIT', amount: h.total },
      { purpose: 'OPENING_BALANCE_EQUITY', side: 'CREDIT', amount: h.total },
    ],
  });
  if (journal.status === 'SKIPPED')
    throw new AppError('INTERNAL_ERROR', 'Jurnal P-16 tidak terbentuk', scope.correlationId);
  return journal.journalEntryId;
}

/** Balik P-09, titipan, dan penutupan order yang titipannya dipakai bill ini. */
async function reversePosted(tx: PoolClient, scope: CompanyScope, h: BillHeader): Promise<string> {
  const rows = await readLines(tx, scope, h.id);
  const lines = rows.map((l) => ({
    billLineId: l.id,
    orderId: l.order_id,
    usedPassThrough: v4(l.pass_through_amount ?? '0') > 0n,
  }));
  const closures = await lockChargesForVoid(tx, scope, lines);
  const period = await resolvePeriod(tx, scope, { mode: 'CURRENT' });
  const purposes = new Set(['ACCOUNTS_PAYABLE']);
  if (lines.some((l) => l.usedPassThrough)) purposes.add('SHIPPING_PASS_THROUGH');
  if (rows.some((l) => v4(l.seller_amount ?? '0') > 0n)) purposes.add('SHIPPING_EXPENSE_SELLER');
  if (closures.length > 0) purposes.add('SHIPPING_PASS_THROUGH_SURPLUS');
  await lockJournalMappings(
    tx,
    scope,
    [...purposes].map((purpose) => ({ purpose })),
  );
  const journal = {
    documentDate: await companyToday(tx, scope),
    periodId: period.periodId,
    description: `Pembatalan tagihan kurir ${h.bill_number}`,
  };
  await voidCharges(tx, scope, lines, closures, journal);
  const reversal = await reverseSystemJournal(tx, scope, {
    journalEntryId: h.journal_entry_id as string,
    sourceType: 'SUPPLIER_BILL_VOID',
    sourceId: h.id,
    postingPurpose: 'P-09',
    documentDate: journal.documentDate,
    effectivePeriodId: journal.periodId,
    description: journal.description,
  });
  return reversal.journalEntryId;
}

// ---------------------------------------------------------------------------
// Tanda "tidak akan ditagih" (13 §7.2)
// ---------------------------------------------------------------------------

export interface WaiveBillingInput {
  readonly fulfillmentId: string;
  readonly reason: string;
  readonly idempotencyKey: string;
}

/** `purchasing.fulfillment.waiveBilling`; tidak dapat dicabut. */
export function waiveBilling(
  call: DomainCall,
  input: WaiveBillingInput,
): Promise<{ readonly fulfillmentId: string; readonly orderId: string }> {
  const { idempotencyKey, ...payload } = input;
  let reason: string | null = null;
  return runMutation(
    call,
    {
      operation: 'purchasing.fulfillment.waiveBilling',
      permission: PAYMENT_RECORD,
      idempotencyKey,
      payload,
      concurrency: 'inventory',
      mapError: mapPurchasingError,
      validate: (errors) => {
        checkUuid(errors, 'fulfillmentId', input.fulfillmentId);
        reason = checkText(errors, 'reason', input.reason, { min: 3, max: 500, required: true });
      },
    },
    async (tx, scope) => {
      const fulfillmentId = input.fulfillmentId.toLowerCase();
      const { waiverId, orderId } = await waiveFulfillmentBilling(tx, scope, {
        fulfillmentId,
        reason: reason as string,
      });
      await audit(
        tx,
        scope,
        'fulfillment.billing_waived',
        { type: 'fulfillment', id: fulfillmentId },
        null,
        { waiverId, orderId, reasonLength: [...(reason as string)].length },
      );
      return { result: { fulfillmentId, orderId } };
    },
  );
}
