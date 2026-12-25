/**
 * Dokumen saldo awal — kontrak R1a `14` §3, §5 (S10a; FR-121–FR-124, US-016, ADR-017).
 *
 * Modul orkestrasi: Inventory, Purchasing, Payment, dan Accounting dipanggil lewat layanannya,
 * tidak ada query ke tabel mereka (architecture 7.4).
 */
import type { PoolClient } from 'pg';
import { AppError, isUuid, uuidv7 } from '@solva/shared';
import {
  OPENING_BALANCE_SOURCE,
  OPENING_OTHER_PURPOSE,
  lockJournalMappings,
  postSystemJournal,
} from '../accounting/journal.js';
import type { SystemJournalLine } from '../accounting/journal.js';
import {
  alignFirstPeriod,
  countPostedManualJournals,
  hasOperationalJournal,
  isPeriodClosed,
  lockCompanyPostings,
  lockOpeningCashBanks,
  openingCalendar,
} from '../accounting/opening.js';
import { resolvePeriod } from '../accounting/periods.js';
import { assertPolicyApproved } from '../accounting/policy.js';
import { writeAudit } from '../audit/audit.js';
import type { AuditAction } from '../audit/audit.js';
import {
  FieldErrors,
  NEXT_VERSION,
  checkInstant,
  checkUuid,
  runMutation,
  runQuery,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall, MutationSpec, PendingEvent } from '../catalog/mutation.js';
import { VALUE_SCALE, formatScaled } from '../inventory/decimal.js';
import { invalidState, mapDocumentError, notFound } from '../inventory/doc-common.js';
import { hasOperationalStockPosting } from '../inventory/opening.js';
import { postInventory } from '../inventory/posting.js';
import { hasPaymentReceipt } from '../payment/payments.js';
import { checkDate, checkText } from '../purchasing/common.js';
import {
  createOpeningBills,
  createOpeningGrni,
  lockOpeningSuppliers,
} from '../purchasing/opening.js';
import { countActivePermissionHolders, userNames } from '../rbac/enforce.js';
import { OPENING_LINE_TYPES, OPENING_SPECS, readOpeningCsv } from './csv.js';
import type { OpeningLineType, RawRow, RowError } from './csv.js';
import {
  checkOpeningLines,
  openingCells,
  readOpeningLines,
  refsOfLines,
  replaceOpeningLines,
  resolveOpeningRows,
  sumOf,
} from './lines.js';
import type { OpeningLine } from './lines.js';

const READ = 'accounting.read';
const IMPORT = 'accounting.openingBalance.import';
const APPROVE = 'accounting.openingBalance.approve';
const POST = 'accounting.openingBalance.post';

/** Galat baris yang dikirim ke layar (`14` §3.4). */
const MAX_ROW_ERRORS = 100;
const MAX_CSV_CHARS = 1_000_000;

export const OPENING_STATUSES = [
  'DRAFT',
  'VALIDATED',
  'APPROVED',
  'POSTED',
  'REVERSED',
  'CANCELLED',
] as const;
export type OpeningStatus = (typeof OPENING_STATUSES)[number];

interface Row {
  readonly id: string;
  readonly cut_over_date: string;
  readonly status: OpeningStatus;
  readonly created_by: string;
  readonly created_at: Date;
  readonly validated_by: string | null;
  readonly validated_at: Date | null;
  readonly approved_by: string | null;
  readonly approved_at: Date | null;
  readonly self_approved: boolean;
  readonly posted_by: string | null;
  readonly posted_at: Date | null;
  readonly inventory_posting_id: string | null;
  readonly journal_entry_id: string | null;
  readonly cancel_reason: string | null;
  /** Bagian (`CUT_OVER` atau jenis baris) → pengubah terakhirnya. */
  readonly last_editors: Readonly<Record<string, string>>;
  readonly updated_at: Date;
}

const COLUMNS = `id, to_char(cut_over_date, 'YYYY-MM-DD') AS cut_over_date, status, created_by,
  created_at, validated_by, validated_at, approved_by, approved_at, self_approved, posted_by,
  posted_at, inventory_posting_id, journal_entry_id, cancel_reason, last_editors,
  updated_at`;

async function readDocument(
  tx: PoolClient,
  scope: CompanyScope,
  id: string,
  lock = false,
): Promise<Row> {
  const { rows } = await tx.query<Row>(
    `SELECT ${COLUMNS} FROM opening_balances
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`,
    [scope.tenantId, scope.companyId, id.toLowerCase()],
  );
  if (rows[0] === undefined) throw notFound(scope.correlationId, 'Saldo awal');
  return rows[0];
}

export interface OpeningBalanceWriteResult {
  readonly openingBalanceId: string;
  readonly status: OpeningStatus;
  readonly cutOverDate: string;
  readonly updatedAt: string;
}

const written = (r: Row): OpeningBalanceWriteResult => ({
  openingBalanceId: r.id,
  status: r.status,
  cutOverDate: r.cut_over_date,
  updatedAt: r.updated_at.toISOString(),
});

export interface OpeningActionInput {
  readonly openingBalanceId: string;
  readonly expectedUpdatedAt: string;
  readonly idempotencyKey: string;
}

function mapError(error: unknown, correlationId: string): never {
  const constraint = (error as { constraint?: string }).constraint;
  if (constraint === 'opening_balances_open_uq')
    throw new AppError('CONFLICT', 'Masih ada dokumen saldo awal yang terbuka', correlationId, {
      reason: 'OPENING_BALANCE_OPEN',
    });
  if (constraint === 'opening_balances_guard' || constraint === 'opening_balance_lines_guard')
    throw invalidState(correlationId, 'Perubahan tidak diizinkan pada status dokumen saat ini');
  return mapDocumentError(error, correlationId);
}

/** Kerangka aksi atas satu dokumen: kunci, versi, lalu status asal. */
function onDocument<T>(
  call: DomainCall,
  input: OpeningActionInput,
  spec: Pick<MutationSpec, 'operation' | 'permission' | 'concurrency' | 'validate'> & {
    readonly from: readonly OpeningStatus[];
  },
  fn: (
    tx: PoolClient,
    scope: CompanyScope,
    doc: Row,
  ) => Promise<{ readonly result: T; readonly events?: readonly PendingEvent[] }>,
): Promise<T> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: spec.operation,
      permission: spec.permission,
      idempotencyKey,
      payload,
      mapError,
      ...(spec.concurrency === undefined ? {} : { concurrency: spec.concurrency }),
      validate: (errors) => {
        checkUuid(errors, 'openingBalanceId', input.openingBalanceId);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        spec.validate?.(errors);
      },
    },
    async (tx, scope) => {
      const doc = await readDocument(tx, scope, input.openingBalanceId, true);
      if (doc.updated_at.toISOString() !== new Date(input.expectedUpdatedAt).toISOString()) {
        throw new AppError(
          'CONFLICT',
          'Data sudah diubah pengguna lain; muat ulang',
          scope.correlationId,
          { reason: 'STALE_OPENING_BALANCE' },
        );
      }
      if (!spec.from.includes(doc.status))
        throw invalidState(scope.correlationId, 'Status dokumen tidak mengizinkan aksi ini');
      return fn(tx, scope, doc);
    },
  );
}

/** Catat pengubah terakhir bagian `$5` = pengguna `$6` (`14` §3.2). */
const EDITED = `last_editors = last_editors || jsonb_build_object($5::text, $6::uuid)`;

async function update(
  tx: PoolClient,
  scope: CompanyScope,
  id: string,
  set: string,
  params: readonly unknown[] = [],
): Promise<Row> {
  const { rows } = await tx.query<Row>(
    `UPDATE opening_balances SET ${set}, updated_at = ${NEXT_VERSION}
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3 RETURNING ${COLUMNS}`,
    [scope.tenantId, scope.companyId, id, ...params],
  );
  return rows[0] as Row;
}

function audit(
  tx: PoolClient,
  scope: CompanyScope,
  action: AuditAction,
  id: string,
  before: Readonly<Record<string, unknown>> | null,
  after: Readonly<Record<string, unknown>>,
  flags?: readonly string[],
): Promise<void> {
  return writeAudit(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    actorType: 'USER',
    actorId: scope.userId,
    action,
    resourceType: 'opening_balance',
    resourceId: id,
    before,
    after,
    ...(flags === undefined ? {} : { flags }),
    correlationId: scope.correlationId,
  });
}

// ---------------------------------------------------------------------------
// Saldo awal masih mungkin? (14 §3.3 butir 1, §7)
// ---------------------------------------------------------------------------

export type OpeningBlocker =
  'ALREADY_POSTED' | 'PAYMENT_RECEIPT' | 'STOCK_POSTING' | 'SYSTEM_JOURNAL';

/** Yang menutup saldo awal, atau `null` bila masih mungkin. */
export async function openingBlocker(
  tx: PoolClient,
  scope: Pick<CompanyScope, 'tenantId' | 'companyId'>,
): Promise<OpeningBlocker | null> {
  const { rows } = await tx.query(
    `SELECT 1 FROM opening_balances
      WHERE tenant_id = $1 AND company_id = $2 AND status = 'POSTED'`,
    [scope.tenantId, scope.companyId],
  );
  if (rows.length > 0) return 'ALREADY_POSTED';
  if (await hasPaymentReceipt(tx, scope)) return 'PAYMENT_RECEIPT';
  if (await hasOperationalStockPosting(tx, scope)) return 'STOCK_POSTING';
  return (await hasOperationalJournal(tx, scope)) ? 'SYSTEM_JOURNAL' : null;
}

const BLOCKED: Readonly<Record<OpeningBlocker, string>> = {
  ALREADY_POSTED: 'Saldo awal company ini sudah diposting',
  PAYMENT_RECEIPT: 'Sudah ada pembayaran customer yang dicatat',
  STOCK_POSTING: 'Sudah ada pergerakan stok',
  SYSTEM_JOURNAL: 'Sudah ada transaksi yang dijurnal',
};

async function requirePossible(tx: PoolClient, scope: CompanyScope): Promise<void> {
  const blocker = await openingBlocker(tx, scope);
  if (blocker !== null) {
    throw new AppError('OPENING_BALANCE_NOT_ALLOWED', BLOCKED[blocker], scope.correlationId, {
      reason: blocker,
    });
  }
}

// ---------------------------------------------------------------------------
// Draft
// ---------------------------------------------------------------------------

export interface OpeningProblem {
  readonly code:
    'NO_LINES' | 'TOTAL_TOO_LARGE' | 'CUT_OVER_IN_FUTURE' | 'BEFORE_FIRST_PERIOD' | 'PERIOD_CLOSED';
  readonly message: string;
}

/** Tanggal cut-over: ≤ hari ini, tidak sebelum tahun buku terkunci, periodenya terbuka (`14` §3.3). */
async function cutOverProblems(
  tx: PoolClient,
  scope: CompanyScope,
  date: string,
): Promise<OpeningProblem[]> {
  const c = await openingCalendar(tx, scope);
  const out: OpeningProblem[] = [];
  if (date > c.today)
    out.push({ code: 'CUT_OVER_IN_FUTURE', message: 'Tanggal cut-over di masa depan' });
  if (c.locked && date < c.firstPeriodStart)
    out.push({
      code: 'BEFORE_FIRST_PERIOD',
      message: `Tahun buku sudah terkunci; cut-over tidak boleh sebelum ${c.firstPeriodStart}`,
    });
  if (await isPeriodClosed(tx, scope, date))
    out.push({ code: 'PERIOD_CLOSED', message: 'Periode tanggal cut-over tidak terbuka' });
  return out;
}

function throwProblem(scope: CompanyScope, problems: readonly OpeningProblem[]): void {
  const p = problems[0];
  if (p !== undefined)
    throw new AppError('VALIDATION_FAILED', p.message, scope.correlationId, { reason: p.code });
}

/** Tanggal yang baru diisi juga paling lama 12 bulan (DEC-R1A-93). */
async function checkNewCutOver(tx: PoolClient, scope: CompanyScope, date: string): Promise<void> {
  throwProblem(scope, await cutOverProblems(tx, scope, date));
  const errors = new FieldErrors();
  if (date < (await openingCalendar(tx, scope)).oldest)
    errors.add('cutOverDate', 'Paling lama 12 bulan yang lalu');
  errors.throwIfAny(scope.correlationId);
}

/** `accounting.openingBalance.create`. */
export function createOpeningBalance(
  call: DomainCall,
  input: { readonly cutOverDate: string; readonly idempotencyKey: string },
): Promise<OpeningBalanceWriteResult> {
  const { idempotencyKey, ...payload } = input;
  let date: string | null = null;
  return runMutation(
    call,
    {
      operation: 'accounting.openingBalance.create',
      permission: IMPORT,
      idempotencyKey,
      payload,
      mapError,
      validate: (errors) => {
        date = checkDate(errors, 'cutOverDate', input.cutOverDate);
      },
    },
    async (tx, scope) => {
      await requirePossible(tx, scope);
      await checkNewCutOver(tx, scope, date as string);
      const { rows } = await tx.query<Row>(
        `INSERT INTO opening_balances (id, tenant_id, company_id, cut_over_date, last_editors,
            created_by)
         VALUES ($1, $2, $3, $4::date, jsonb_build_object('CUT_OVER', $5::uuid), $5)
         RETURNING ${COLUMNS}`,
        [uuidv7(), scope.tenantId, scope.companyId, date, scope.userId],
      );
      const doc = rows[0] as Row;
      await audit(tx, scope, 'opening_balance.created', doc.id, null, {
        status: doc.status,
        cutOverDate: doc.cut_over_date,
      });
      return { result: written(doc) };
    },
  );
}

/** `accounting.openingBalance.setCutOverDate`. */
export function setOpeningCutOverDate(
  call: DomainCall,
  input: OpeningActionInput & { readonly cutOverDate: string },
): Promise<OpeningBalanceWriteResult> {
  let date: string | null = null;
  return onDocument(
    call,
    input,
    {
      operation: 'accounting.openingBalance.setCutOverDate',
      permission: IMPORT,
      from: ['DRAFT'],
      validate: (errors) => {
        date = checkDate(errors, 'cutOverDate', input.cutOverDate);
      },
    },
    async (tx, scope, doc) => {
      await checkNewCutOver(tx, scope, date as string);
      const next = await update(tx, scope, doc.id, `cut_over_date = $4::date, ${EDITED}`, [
        date,
        'CUT_OVER',
        scope.userId,
      ]);
      await audit(
        tx,
        scope,
        'opening_balance.updated',
        doc.id,
        { cutOverDate: doc.cut_over_date },
        { cutOverDate: next.cut_over_date },
      );
      return { result: written(next) };
    },
  );
}

function rowErrors(
  correlationId: string,
  message: string,
  reason: 'IMPORT_ERRORS' | 'OPENING_LINES_INVALID',
  errors: readonly RowError[],
): AppError {
  return new AppError('VALIDATION_FAILED', message, correlationId, {
    reason,
    errorCount: errors.length,
    rowErrors: errors.slice(0, MAX_ROW_ERRORS),
  });
}

export interface ReplaceLinesResult extends OpeningBalanceWriteResult {
  readonly lineType: OpeningLineType;
  readonly lineCount: number;
}

function replaceLines(
  call: DomainCall,
  input: OpeningActionInput & { readonly lineType: OpeningLineType },
  operation: string,
  validate: (errors: FieldErrors) => void,
  read: () => { readonly rows: readonly RawRow[]; readonly errors: readonly RowError[] },
): Promise<ReplaceLinesResult> {
  return onDocument(
    call,
    input,
    {
      operation,
      permission: IMPORT,
      from: ['DRAFT'],
      validate: (errors) => {
        if (!OPENING_LINE_TYPES.includes(input.lineType))
          errors.add('lineType', 'Jenis baris tidak dikenal');
        else validate(errors);
      },
    },
    async (tx, scope, doc) => {
      const raw = read();
      const { lines, errors } = await resolveOpeningRows(
        tx,
        scope,
        input.lineType,
        raw.rows,
        doc.cut_over_date,
      );
      const all = [...raw.errors, ...errors].sort((a, b) => a.row - b.row);
      if (all.length > 0)
        throw rowErrors(
          scope.correlationId,
          'Ada baris yang salah; tidak ada yang disimpan',
          'IMPORT_ERRORS',
          all,
        );
      await replaceOpeningLines(tx, scope, doc.id, input.lineType, lines);
      const next = await update(tx, scope, doc.id, `status = $4, ${EDITED}`, [
        doc.status,
        input.lineType,
        scope.userId,
      ]);
      await audit(tx, scope, 'opening_balance.updated', doc.id, null, {
        lineType: input.lineType,
        lineCount: lines.length,
        total: formatScaled(
          sumOf(lines, () => true),
          VALUE_SCALE,
        ),
      });
      return { result: { ...written(next), lineType: input.lineType, lineCount: lines.length } };
    },
  );
}

/** Impor CSV satu jenis baris; mengganti semua baris jenis itu, semua atau tidak sama sekali. */
export const importOpeningLines = (
  call: DomainCall,
  input: OpeningActionInput & { readonly lineType: OpeningLineType; readonly content: string },
): Promise<ReplaceLinesResult> =>
  replaceLines(
    call,
    input,
    'accounting.openingBalance.import',
    (errors) => {
      if (typeof input.content !== 'string' || input.content.trim() === '')
        errors.add('content', 'Berkas kosong');
      else if (input.content.length > MAX_CSV_CHARS) errors.add('content', 'Berkas terlalu besar');
      else if (input.content.includes('\uFFFD') || input.content.includes('\0'))
        errors.add('content', 'Berkas bukan teks UTF-8');
    },
    () => readOpeningCsv(input.lineType, input.content),
  );

/** `accounting.openingBalance.setLines` — isian dari layar dengan kolom yang sama; `[]` mengosongkan. */
export const setOpeningLines = (
  call: DomainCall,
  input: OpeningActionInput & {
    readonly lineType: OpeningLineType;
    readonly rows: readonly Readonly<Record<string, string>>[];
  },
): Promise<ReplaceLinesResult> =>
  replaceLines(
    call,
    input,
    'accounting.openingBalance.setLines',
    (errors) => {
      const { max, columns } = OPENING_SPECS[input.lineType];
      if (!Array.isArray(input.rows) || input.rows.length > max)
        return errors.add('rows', `Maksimal ${String(max)} baris`);
      input.rows.forEach((r: unknown, i) => {
        const ok =
          typeof r === 'object' &&
          r !== null &&
          Object.entries(r).every(([k, v]) => columns.includes(k) && typeof v === 'string');
        if (!ok) errors.add(`rows.${String(i)}`, 'Kolom teks sesuai jenis baris');
      });
    },
    () => ({ rows: input.rows.map((cells, i) => ({ row: i + 1, cells })), errors: [] }),
  );

// ---------------------------------------------------------------------------
// Pemeriksaan dan pratinjau (14 §3.3)
// ---------------------------------------------------------------------------

export interface OpeningTypeTotal {
  readonly lineType: OpeningLineType;
  readonly lineCount: number;
  readonly debit: string;
  readonly credit: string;
}

export type OpeningWarning = 'MANUAL_JOURNALS' | 'ZERO_UNIT_COST';

export interface OpeningPreview {
  readonly totals: readonly OpeningTypeTotal[];
  readonly debit: string;
  readonly credit: string;
  /** Ekuitas Saldo Awal: kredit bila > 0, debit bila < 0. */
  readonly equity: string;
  readonly blocker: OpeningBlocker | null;
  /** Galat dokumen; galat per baris di `errors`. */
  readonly problems: readonly OpeningProblem[];
  readonly errorCount: number;
  readonly errors: readonly RowError[];
  readonly warnings: readonly { readonly code: OpeningWarning; readonly count: number }[];
}

const m4 = (n: bigint): string => formatScaled(n, VALUE_SCALE);

function totalsOf(lines: readonly OpeningLine[]): {
  readonly totals: OpeningTypeTotal[];
  readonly debit: bigint;
  readonly credit: bigint;
} {
  const totals = OPENING_LINE_TYPES.map((lineType) => {
    const mine = lines.filter((l) => l.lineType === lineType);
    return {
      lineType,
      lineCount: mine.length,
      debit: m4(sumOf(mine, (l) => l.side === 'DR')),
      credit: m4(sumOf(mine, (l) => l.side === 'CR')),
    };
  });
  return {
    totals,
    debit: sumOf(lines, (l) => l.side === 'DR'),
    credit: sumOf(lines, (l) => l.side === 'CR'),
  };
}

/** Jumlah satu sisi harus muat di jurnal `NUMERIC(19,4)`. */
const MAX_TOTAL = 10n ** BigInt(15 + VALUE_SCALE);

async function documentProblems(
  tx: PoolClient,
  scope: CompanyScope,
  doc: Row,
  lines: readonly OpeningLine[],
): Promise<OpeningProblem[]> {
  const out = await cutOverProblems(tx, scope, doc.cut_over_date);
  const { debit, credit } = totalsOf(lines);
  if (lines.length === 0) out.push({ code: 'NO_LINES', message: 'Isi minimal satu baris' });
  if (debit >= MAX_TOTAL || credit >= MAX_TOTAL)
    out.push({ code: 'TOTAL_TOO_LARGE', message: 'Jumlah seluruh dokumen terlalu besar' });
  return out;
}

/** `accounting.openingBalance.preview` — tanpa menulis. */
export function previewOpeningBalance(
  call: DomainCall,
  input: { readonly openingBalanceId: string },
): Promise<OpeningPreview> {
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const doc = await readDocument(tx, scope, input.openingBalanceId);
      const lines = await readOpeningLines(tx, scope, doc.id);
      const { totals, debit, credit } = totalsOf(lines);
      const open = ['DRAFT', 'VALIDATED', 'APPROVED'].includes(doc.status);
      const errors = open
        ? checkOpeningLines(lines, await refsOfLines(tx, scope, lines), doc.cut_over_date)
        : [];
      const free = lines.filter((l) => l.lineType === 'STOCK' && Number(l.unitCost) === 0).length;
      const manual = open ? await countPostedManualJournals(tx, scope) : 0;
      return {
        totals,
        debit: m4(debit),
        credit: m4(credit),
        equity: m4(debit - credit),
        blocker: open ? await openingBlocker(tx, scope) : null,
        problems: open ? await documentProblems(tx, scope, doc, lines) : [],
        errorCount: errors.length,
        errors: errors.slice(0, MAX_ROW_ERRORS),
        warnings: [
          { code: 'MANUAL_JOURNALS' as const, count: manual },
          { code: 'ZERO_UNIT_COST' as const, count: free },
        ].filter((w) => w.count > 0),
      };
    },
    (errors) => checkUuid(errors, 'openingBalanceId', input.openingBalanceId),
  );
}

/** Semua pemeriksaan §3.3; dipakai validasi dan diulang di bawah lock saat posting. */
async function requireValid(tx: PoolClient, scope: CompanyScope, doc: Row): Promise<OpeningLine[]> {
  await requirePossible(tx, scope);
  const lines = await readOpeningLines(tx, scope, doc.id);
  throwProblem(scope, await documentProblems(tx, scope, doc, lines));
  const errors = checkOpeningLines(lines, await refsOfLines(tx, scope, lines), doc.cut_over_date);
  if (errors.length > 0)
    throw rowErrors(
      scope.correlationId,
      'Ada baris yang belum benar',
      'OPENING_LINES_INVALID',
      errors,
    );
  return lines;
}

/** Ringkasan untuk audit: jumlah baris dan total per jenis, tanpa rincian. */
const summary = (lines: readonly OpeningLine[]): Record<string, unknown> =>
  Object.fromEntries(
    totalsOf(lines)
      .totals.filter((t) => t.lineCount > 0)
      .map((t) => [t.lineType, { lines: t.lineCount, debit: t.debit, credit: t.credit }]),
  );

// ---------------------------------------------------------------------------
// Transisi (14 §3.1–§3.2)
// ---------------------------------------------------------------------------

/** `accounting.openingBalance.validate`. */
export const validateOpeningBalance = (
  call: DomainCall,
  input: OpeningActionInput,
): Promise<OpeningBalanceWriteResult> =>
  onDocument(
    call,
    input,
    { operation: 'accounting.openingBalance.validate', permission: IMPORT, from: ['DRAFT'] },
    async (tx, scope, doc) => {
      const lines = await requireValid(tx, scope, doc);
      const next = await update(
        tx,
        scope,
        doc.id,
        `status = 'VALIDATED', validated_by = $4, validated_at = now()`,
        [scope.userId],
      );
      await audit(
        tx,
        scope,
        'opening_balance.validated',
        doc.id,
        { status: doc.status },
        { status: next.status, cutOverDate: next.cut_over_date, ...summary(lines) },
      );
      return { result: written(next) };
    },
  );

/** `accounting.openingBalance.reopen` — `.import` atau `.approve`; persetujuan hilang. */
export function reopenOpeningBalance(
  call: DomainCall,
  input: OpeningActionInput,
): Promise<OpeningBalanceWriteResult> {
  const holds = (key: string): boolean =>
    call.ctx.permissions.has(`${key}@TENANT`) || call.ctx.permissions.has(`${key}@COMPANY`);
  return onDocument(
    call,
    input,
    {
      operation: 'accounting.openingBalance.reopen',
      permission: holds(APPROVE) ? APPROVE : IMPORT,
      from: ['VALIDATED', 'APPROVED'],
    },
    async (tx, scope, doc) => {
      const next = await update(
        tx,
        scope,
        doc.id,
        `status = 'DRAFT', validated_by = NULL, validated_at = NULL, approved_by = NULL,
         approved_at = NULL, self_approved = false`,
      );
      await audit(
        tx,
        scope,
        'opening_balance.reopened',
        doc.id,
        { status: doc.status },
        { status: next.status },
      );
      return { result: written(next) };
    },
  );
}

/** Semua pembuat (`14` §3.2) dan bagian yang terakhir mereka ubah. */
function makersOf(doc: Row): Map<string, string[]> {
  const out = new Map<string, string[]>([[doc.created_by, []]]);
  if (doc.validated_by !== null) out.set(doc.validated_by, []);
  for (const [part, user] of Object.entries(doc.last_editors).sort())
    out.set(user, [...(out.get(user) ?? []), part]);
  return out;
}

/** `accounting.openingBalance.approve` — bukan pembuat, kecuali satu-satunya pemegang izin. */
export const approveOpeningBalance = (
  call: DomainCall,
  input: OpeningActionInput,
): Promise<OpeningBalanceWriteResult> =>
  onDocument(
    call,
    input,
    { operation: 'accounting.openingBalance.approve', permission: APPROVE, from: ['VALIDATED'] },
    async (tx, scope, doc) => {
      const makers = makersOf(doc);
      const self = makers.has(scope.userId);
      if (self) {
        const others = await countActivePermissionHolders(
          tx,
          scope.tenantId,
          scope.companyId,
          APPROVE,
          [scope.userId],
        );
        if (others > 0) {
          const names = await userNames(tx, [...makers.keys()]);
          throw new AppError(
            'FORBIDDEN',
            'Pembuat dokumen tidak boleh menyetujuinya; minta pemegang izin lain',
            scope.correlationId,
            {
              reason: 'MAKER_CHECKER',
              makers: [...makers].map(([id, parts]) => ({
                name: names.get(id) ?? null,
                parts,
              })),
            },
          );
        }
      }
      const next = await update(
        tx,
        scope,
        doc.id,
        `status = 'APPROVED', approved_by = $4, approved_at = now(), self_approved = $5`,
        [scope.userId, self],
      );
      await audit(
        tx,
        scope,
        'opening_balance.approved',
        doc.id,
        { status: doc.status },
        { status: next.status, cutOverDate: next.cut_over_date },
        self ? ['SELF_APPROVED'] : undefined,
      );
      return { result: written(next) };
    },
  );

/** `accounting.openingBalance.cancel`. */
export function cancelOpeningBalance(
  call: DomainCall,
  input: OpeningActionInput & { readonly reason: string },
): Promise<OpeningBalanceWriteResult> {
  let reason: string | null = null;
  return onDocument(
    call,
    input,
    {
      operation: 'accounting.openingBalance.cancel',
      permission: IMPORT,
      from: ['DRAFT', 'VALIDATED', 'APPROVED'],
      validate: (errors) => {
        reason = checkText(errors, 'reason', input.reason, { min: 3, max: 500, required: true });
      },
    },
    async (tx, scope, doc) => {
      const next = await update(
        tx,
        scope,
        doc.id,
        `status = 'CANCELLED', cancelled_by = $4, cancelled_at = now(), cancel_reason = $5`,
        [scope.userId, reason],
      );
      await audit(
        tx,
        scope,
        'opening_balance.cancelled',
        doc.id,
        { status: doc.status },
        { status: next.status, reasonLength: [...(reason as string)].length },
      );
      return { result: written(next) };
    },
  );
}

// ---------------------------------------------------------------------------
// Posting (14 §5)
// ---------------------------------------------------------------------------

export interface OpeningPostResult extends OpeningBalanceWriteResult {
  readonly inventoryPostingId: string | null;
  readonly journalEntryId: string | null;
}

/** Baris jurnal P-16 selain stok, tanpa penyeimbang. */
function journalLines(lines: readonly OpeningLine[]): SystemJournalLine[] {
  const side = (l: OpeningLine) => (l.side === 'DR' ? ('DEBIT' as const) : ('CREDIT' as const));
  const total = (lineType: OpeningLineType, purpose: string): SystemJournalLine[] => {
    const sum = sumOf(lines, (l) => l.lineType === lineType);
    return sum === 0n ? [] : [{ purpose, side: 'CREDIT', amount: m4(sum) }];
  };
  return [
    ...lines.flatMap((l): SystemJournalLine[] =>
      l.cashBankAccountId !== null
        ? [
            {
              purpose: 'BANK',
              side: side(l),
              amount: l.amount,
              cashBankAccountId: l.cashBankAccountId,
            },
          ]
        : l.accountId !== null
          ? [
              {
                purpose: OPENING_OTHER_PURPOSE,
                side: side(l),
                amount: l.amount,
                accountId: l.accountId,
              },
            ]
          : [],
    ),
    ...total('AP_OPEN', 'ACCOUNTS_PAYABLE'),
    ...total('GRNI_OPEN', 'GRNI'),
  ];
}

/** Akhir hari cut-over di zona waktu company, atau sekarang bila itu lebih awal. */
async function occurredAt(tx: PoolClient, date: string, timezone: string): Promise<string> {
  const { rows } = await tx.query<{ at: Date }>(
    `SELECT least((($1::date + 1)::timestamp AT TIME ZONE $2) - interval '1 second', now()) AS at`,
    [date, timezone],
  );
  return (rows[0] as { at: Date }).at.toISOString();
}

/** `accounting.openingBalance.post` — satu transaksi, periode dan tanggal cut-over (ADR-017). */
export const postOpeningBalance = (
  call: DomainCall,
  input: OpeningActionInput,
): Promise<OpeningPostResult> =>
  onDocument(
    call,
    input,
    {
      operation: 'accounting.openingBalance.post',
      permission: POST,
      from: ['APPROVED'],
      concurrency: 'inventory',
    },
    async (tx, scope, doc) => {
      await assertPolicyApproved(tx, scope);
      await lockCompanyPostings(tx, scope);
      // Referensi dikunci sebelum diperiksa, supaya statusnya tidak berubah sesudahnya.
      const refs = await readOpeningLines(tx, scope, doc.id);
      await lockOpeningSuppliers(
        tx,
        scope,
        refs.flatMap((l) => l.supplierId ?? []),
      );
      await lockOpeningCashBanks(
        tx,
        scope,
        refs.flatMap((l) => l.cashBankAccountId ?? []),
      );
      const lines = await requireValid(tx, scope, doc);
      await alignFirstPeriod(tx, scope, doc.cut_over_date);

      const stock = lines.filter((l) => l.lineType === 'STOCK');
      const other = journalLines(lines);
      // Semua mapping dikunci sebelum counter jurnal pertama (`11` §1.2 butir 6).
      await lockJournalMappings(tx, scope, [
        { purpose: 'OPENING_BALANCE_EQUITY' },
        ...[...new Set(stock.map((l) => l.warehouseId as string))].map((warehouseId) => ({
          purpose: 'INVENTORY',
          warehouseId,
        })),
        ...other.map((l) => ({
          purpose: l.purpose,
          cashBankAccountId: l.cashBankAccountId ?? null,
          accountId: l.accountId ?? null,
        })),
      ]);

      let inventoryPostingId: string | null = null;
      if (stock.length > 0) {
        const { timezone } = await openingCalendar(tx, scope);
        const posted = await postInventory(tx, scope, {
          postingType: 'OPENING_BALANCE',
          sourceType: OPENING_BALANCE_SOURCE,
          sourceId: doc.id,
          idempotencyKey: `opening-balance:${doc.id}`,
          documentDate: doc.cut_over_date,
          occurredAt: await occurredAt(tx, doc.cut_over_date, timezone),
          lines: stock.map((l) => ({
            sourceLineId: l.id,
            warehouseId: l.warehouseId as string,
            locationId: l.locationId as string,
            skuId: l.skuId as string,
            movementType: 'OPENING_IN' as const,
            quantity: l.qty as string,
            inValue: l.amount,
          })),
        });
        inventoryPostingId = posted.postingId;
      }

      let journalEntryId: string | null = null;
      if (other.length > 0) {
        const rest = lines.filter((l) => l.lineType !== 'STOCK');
        const debit = sumOf(rest, (l) => l.side === 'DR');
        const credit = sumOf(rest, (l) => l.side === 'CR');
        const gap = debit - credit;
        const period = await resolvePeriod(tx, scope, {
          mode: 'OPENING_BALANCE',
          documentDate: doc.cut_over_date,
        });
        const journal = await postSystemJournal(tx, scope, {
          sourceType: OPENING_BALANCE_SOURCE,
          sourceId: doc.id,
          postingPurpose: 'P-16',
          documentDate: doc.cut_over_date,
          accountingDate: doc.cut_over_date,
          effectivePeriodId: period.periodId,
          description: 'Saldo awal',
          documentTotal: m4(debit > credit ? debit : credit),
          anchorSide: 'DEBIT',
          lines: [
            ...other,
            ...(gap === 0n
              ? []
              : [
                  {
                    purpose: 'OPENING_BALANCE_EQUITY',
                    side: gap > 0n ? ('CREDIT' as const) : ('DEBIT' as const),
                    amount: m4(gap > 0n ? gap : -gap),
                  },
                ]),
          ],
        });
        if (journal.status === 'SKIPPED')
          throw new AppError('INTERNAL_ERROR', 'Jurnal P-16 tidak terbentuk', scope.correlationId);
        journalEntryId = journal.journalEntryId;
        await createOpeningBills(
          tx,
          scope,
          lines
            .filter((l) => l.lineType === 'AP_OPEN')
            .map((l) => ({
              supplierId: l.supplierId as string,
              supplierType: l.supplierType as 'GOODS' | 'COURIER',
              billNumber: l.externalRef as string,
              billDate: l.documentDate as string,
              dueDate: l.dueDate as string,
              amount: l.amount,
            })),
          journalEntryId,
        );
        await createOpeningGrni(tx, scope, {
          openingBalanceId: doc.id,
          cutOverDate: doc.cut_over_date,
          items: lines
            .filter((l) => l.lineType === 'GRNI_OPEN')
            .map((l) => ({
              supplierId: l.supplierId as string,
              reference: l.externalRef as string,
              amount: l.amount,
            })),
        });
      }

      const next = await update(
        tx,
        scope,
        doc.id,
        `status = 'POSTED', posted_by = $4, posted_at = now(), inventory_posting_id = $5,
         journal_entry_id = $6`,
        [scope.userId, inventoryPostingId, journalEntryId],
      );
      await audit(
        tx,
        scope,
        'opening_balance.posted',
        doc.id,
        { status: doc.status },
        { status: next.status, cutOverDate: next.cut_over_date, ...summary(lines) },
      );
      return {
        result: { ...written(next), inventoryPostingId, journalEntryId },
        events: [
          {
            eventName: 'opening_balance.posted',
            aggregateType: 'opening_balance',
            aggregateId: doc.id,
            payload: { openingBalanceId: doc.id, cutOverDate: doc.cut_over_date },
          },
        ],
      };
    },
  );

// ---------------------------------------------------------------------------
// Baca
// ---------------------------------------------------------------------------

export interface OpeningBalance extends OpeningBalanceWriteResult {
  readonly createdAt: string;
  readonly createdByName: string | null;
  readonly validatedAt: string | null;
  readonly validatedByName: string | null;
  readonly approvedAt: string | null;
  readonly approvedByName: string | null;
  readonly selfApproved: boolean;
  readonly postedAt: string | null;
  readonly postedByName: string | null;
  readonly inventoryPostingId: string | null;
  readonly journalEntryId: string | null;
  readonly cancelReason: string | null;
}

async function describe(tx: PoolClient, rows: readonly Row[]): Promise<OpeningBalance[]> {
  const names = await userNames(
    tx,
    rows.flatMap((r) =>
      [r.created_by, r.validated_by, r.approved_by, r.posted_by].flatMap((x) => x ?? []),
    ),
  );
  const name = (id: string | null): string | null => (id === null ? null : (names.get(id) ?? null));
  const at = (d: Date | null): string | null => d?.toISOString() ?? null;
  return rows.map((r) => ({
    ...written(r),
    createdAt: r.created_at.toISOString(),
    createdByName: name(r.created_by),
    validatedAt: at(r.validated_at),
    validatedByName: name(r.validated_by),
    approvedAt: at(r.approved_at),
    approvedByName: name(r.approved_by),
    selfApproved: r.self_approved,
    postedAt: at(r.posted_at),
    postedByName: name(r.posted_by),
    inventoryPostingId: r.inventory_posting_id,
    journalEntryId: r.journal_entry_id,
    cancelReason: r.cancel_reason,
  }));
}

/** `accounting.openingBalance.list` — terbaru dulu; paling banyak 50. */
export const listOpeningBalances = (
  call: DomainCall,
): Promise<{
  readonly items: readonly OpeningBalance[];
  readonly blocker: OpeningBlocker | null;
}> =>
  runQuery(call, READ, async (tx, scope) => {
    const { rows } = await tx.query<Row>(
      `SELECT ${COLUMNS} FROM opening_balances WHERE tenant_id = $1 AND company_id = $2
        ORDER BY id DESC LIMIT 50`,
      [scope.tenantId, scope.companyId],
    );
    return { items: await describe(tx, rows), blocker: await openingBlocker(tx, scope) };
  });

/** `accounting.openingBalance.get`. */
export const getOpeningBalance = (
  call: DomainCall,
  input: { readonly openingBalanceId: string },
): Promise<OpeningBalance> =>
  runQuery(
    call,
    READ,
    async (tx, scope) => {
      const doc = await readDocument(tx, scope, input.openingBalanceId);
      return (await describe(tx, [doc]))[0] as OpeningBalance;
    },
    (errors) => checkUuid(errors, 'openingBalanceId', input.openingBalanceId),
  );

export interface OpeningLineView {
  readonly row: number;
  /** Kunci = kolom CSV jenis itu. */
  readonly cells: Readonly<Record<string, string>>;
  readonly amount: string;
}

/** `accounting.openingBalance.lines` — satu jenis, urut baris; `cursor` = nomor baris terakhir. */
export function listOpeningLines(
  call: DomainCall,
  input: {
    readonly openingBalanceId: string;
    readonly lineType: OpeningLineType;
    readonly cursor?: number | null;
    readonly limit?: number;
  },
): Promise<{ readonly items: readonly OpeningLineView[]; readonly nextCursor: number | null }> {
  const limit = input.limit ?? 100;
  const after = input.cursor ?? 0;
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const doc = await readDocument(tx, scope, input.openingBalanceId);
      const page = { lineType: input.lineType, after, limit: limit + 1 };
      const rows = await readOpeningLines(tx, scope, doc.id, page);
      const shown = rows.slice(0, limit);
      const refs = await refsOfLines(tx, scope, shown);
      return {
        items: shown.map((l) => ({ row: l.row, cells: openingCells(l, refs), amount: l.amount })),
        nextCursor: rows.length > limit ? (shown.at(-1)?.row ?? null) : null,
      };
    },
    (errors) => {
      if (!isUuid(input.openingBalanceId)) errors.add('openingBalanceId', 'UUID tidak sah');
      if (!OPENING_LINE_TYPES.includes(input.lineType))
        errors.add('lineType', 'Jenis baris tidak dikenal');
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) errors.add('limit', '1–500');
      if (!Number.isInteger(after) || after < 0 || after > 100_000)
        errors.add('cursor', 'Cursor tidak sah');
    },
  );
}
