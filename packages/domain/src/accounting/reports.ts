/**
 * Laporan dan ekspor akuntansi — R1a S6b (kontrak R1a `06` §8, `07` §2.2; FR-114, FR-119,
 * 3.1.15.1, 3.1.15.8, ADR-011, ADR-017).
 *
 *  - Dasar: baris jurnal `POSTED`; tanggal = `journal_entries.accounting_date` (0014);
 *    urutan `accounting_date, posted_at, journal_number, line_no`.
 *  - GL dan buku kas/bank: keyset cursor; saldo awal halaman = Σ sebelum `from` + Σ baris
 *    rentang sampai cursor. Jumlah dihitung di SQL (numeric) lalu bigint skala 4.
 *  - TB: saldo per akun detail s.d. `asOf`; total debit = total kredit.
 *  - Ekspor CSV unduh langsung (DEC-R1A-12): ≤ 366 hari, ≤ 50.000 baris, anti formula injection
 *    pada kolom teks. Audit `audit_logs` di S10 (DEF-R1A-46); pemanggil mencatat log server.
 */
import type { PoolClient } from 'pg';
import { AppError } from '@solva/shared';
import { runQuery, type CompanyScope, type DomainCall } from '../catalog/mutation.js';
import { formatScaled, parseScaled, VALUE_SCALE } from '../inventory/decimal.js';

const READ = 'accounting.read';
const EXPORT = 'accounting.export.create';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PAGE = 500;
/** Bentuk `posted_key` yang ditulis server (UTC, mikrodetik); bentuk lain ditolak. */
const POSTED_KEY_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const JOURNAL_NUMBER_RE = /^JU-\d{4}-\d{6}$/;
const MAX_EXPORT_DAYS = 366;
const MAX_EXPORT_ROWS = 50_000;

/** Label wajib 3.1.15.1. */
export const REPORT_LABEL =
  'Laporan operasional platform — tidak mencakup jurnal yang dibuat di luar platform';

type Errors = { add(field: string, message: string): void };

function isDate(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    DATE_RE.test(v) &&
    !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) &&
    new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v
  );
}

function checkRange(errors: Errors, from: unknown, to: unknown): void {
  if (!isDate(from)) errors.add('from', 'Tanggal YYYY-MM-DD yang sah');
  if (!isDate(to)) errors.add('to', 'Tanggal YYYY-MM-DD yang sah');
  if (isDate(from) && isDate(to) && from > to) errors.add('from', 'Tidak boleh setelah `to`');
}

function checkUuid(errors: Errors, field: string, value: unknown): void {
  if (typeof value !== 'string' || !UUID_RE.test(value)) errors.add(field, 'UUID tidak sah');
}

function limitOf(errors: Errors, value: unknown): number {
  if (value === undefined || value === null) return 100;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_PAGE) {
    errors.add('limit', `Bilangan bulat 1–${String(MAX_PAGE)}`);
    return 100;
  }
  return value;
}

const n4 = (v: string | null | undefined): bigint => parseScaled(v ?? '0', VALUE_SCALE) ?? 0n;
const f4 = (v: bigint): string => formatScaled(v, VALUE_SCALE);

// ---------------------------------------------------------------------------
// Cursor buku (GL dan buku kas/bank)
// ---------------------------------------------------------------------------

interface LedgerCursor {
  readonly date: string;
  readonly postedAt: string;
  readonly number: string;
  readonly line: number;
}

function encodeCursor(c: LedgerCursor): string {
  return Buffer.from(JSON.stringify([c.date, c.postedAt, c.number, c.line]), 'utf8').toString(
    'base64url',
  );
}

function decodeCursor(errors: Errors, value: unknown): LedgerCursor | null {
  if (value === undefined || value === null) return null;
  try {
    if (typeof value !== 'string' || value.length > 512) throw new Error('bentuk');
    const p: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (
      !Array.isArray(p) ||
      p.length !== 4 ||
      !isDate(p[0]) ||
      typeof p[1] !== 'string' ||
      !POSTED_KEY_RE.test(p[1]) ||
      typeof p[2] !== 'string' ||
      !JOURNAL_NUMBER_RE.test(p[2]) ||
      !Number.isInteger(p[3]) ||
      (p[3] as number) < 1 ||
      (p[3] as number) > 2_147_483_647
    ) {
      throw new Error('isi');
    }
    return { date: p[0], postedAt: p[1], number: p[2], line: p[3] as number };
  } catch {
    errors.add('cursor', 'Cursor tidak sah');
    return null;
  }
}

export interface LedgerLine {
  readonly journalEntryId: string;
  readonly journalNumber: string;
  readonly entryType: 'SYSTEM' | 'MANUAL';
  readonly accountingDate: string;
  readonly postedAt: string;
  readonly documentDate: string;
  readonly description: string;
  readonly lineDescription: string | null;
  readonly debit: string;
  readonly credit: string;
  readonly runningBalance: string;
}

export interface LedgerPage {
  readonly label: string;
  readonly openingBalance: string;
  readonly lines: readonly LedgerLine[];
  readonly closingBalance: string | null;
  readonly nextCursor: string | null;
}

interface LedgerRow {
  journal_entry_id: string;
  journal_number: string;
  entry_type: 'SYSTEM' | 'MANUAL';
  accounting_date: string;
  posted_at: Date;
  /** Presisi penuh (mikrodetik) untuk cursor; ISO milidetik dari Date memotongnya. */
  posted_key: string;
  document_date: string;
  description: string;
  line_description: string | null;
  line_no: number;
  debit: string;
  credit: string;
}

/** Filter baris: satu akun (`account_id`) atau satu kas/bank (`cash_bank_account_id`). */
type LedgerFilter = { kind: 'account'; id: string } | { kind: 'cashBank'; id: string };

const KEY = `(e.accounting_date, e.posted_at, e.journal_number, l.line_no)`;
const CURSOR_KEY = `($5::date, $6::timestamptz, $7::text, $8::int)`;

function filterSql(f: LedgerFilter): string {
  return f.kind === 'account' ? 'l.account_id = $3' : 'l.cash_bank_account_id = $3';
}

/**
 * Satu halaman buku. `sign` = 1 (debit − kredit) atau −1 (kredit − debit, akun saldo normal
 * kredit). Saldo awal halaman dihitung server dari posisi cursor (06 §8).
 */
async function ledgerPage(
  tx: PoolClient,
  scope: CompanyScope,
  filter: LedgerFilter,
  from: string,
  to: string,
  cursor: LedgerCursor | null,
  limit: number,
  sign: 1n | -1n,
): Promise<LedgerPage> {
  const where = `l.tenant_id = $1 AND l.company_id = $2 AND ${filterSql(filter)}`;
  const { rows: open } = await tx.query<{ d: string; c: string }>(
    `SELECT coalesce(sum(l.debit), 0)::text AS d, coalesce(sum(l.credit), 0)::text AS c
       FROM journal_lines l
       JOIN journal_entries e ON e.tenant_id = l.tenant_id AND e.company_id = l.company_id
                             AND e.id = l.journal_entry_id
      WHERE ${where} AND e.status = 'POSTED'
        AND (e.accounting_date < $4::date
             OR ($5::date IS NOT NULL AND e.accounting_date <= $9::date AND ${KEY} <= ${CURSOR_KEY}))`,
    [
      scope.tenantId,
      scope.companyId,
      filter.id,
      from,
      cursor?.date ?? null,
      cursor?.postedAt ?? null,
      cursor?.number ?? null,
      cursor?.line ?? null,
      to,
    ],
  );
  const o = open[0] ?? { d: '0', c: '0' };
  const opening = sign * (n4(o.d) - n4(o.c));
  const { rows } = await tx.query<LedgerRow>(
    `SELECT e.id AS journal_entry_id, e.journal_number, e.entry_type,
            to_char(e.accounting_date, 'YYYY-MM-DD') AS accounting_date, e.posted_at,
            to_char(e.posted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS posted_key,
            to_char(e.document_date, 'YYYY-MM-DD') AS document_date, e.description,
            l.description AS line_description, l.line_no, l.debit::text, l.credit::text
       FROM journal_lines l
       JOIN journal_entries e ON e.tenant_id = l.tenant_id AND e.company_id = l.company_id
                             AND e.id = l.journal_entry_id
      WHERE ${where} AND e.status = 'POSTED'
        AND e.accounting_date BETWEEN $4::date AND $9::date
        AND ($5::date IS NULL OR ${KEY} > ${CURSOR_KEY})
      ORDER BY e.accounting_date, e.posted_at, e.journal_number, l.line_no
      LIMIT $10`,
    [
      scope.tenantId,
      scope.companyId,
      filter.id,
      from,
      cursor?.date ?? null,
      cursor?.postedAt ?? null,
      cursor?.number ?? null,
      cursor?.line ?? null,
      to,
      limit + 1,
    ],
  );
  const page = rows.slice(0, limit);
  let running = opening;
  const lines = page.map((r) => {
    running += sign * (n4(r.debit) - n4(r.credit));
    return {
      journalEntryId: r.journal_entry_id,
      journalNumber: r.journal_number,
      entryType: r.entry_type,
      accountingDate: r.accounting_date,
      postedAt: r.posted_at.toISOString(),
      documentDate: r.document_date,
      description: r.description,
      lineDescription: r.line_description,
      debit: r.debit,
      credit: r.credit,
      runningBalance: f4(running),
    };
  });
  const last = page[page.length - 1];
  const more = rows.length > limit && last !== undefined;
  return {
    label: REPORT_LABEL,
    openingBalance: f4(opening),
    lines,
    closingBalance: more ? null : f4(running),
    nextCursor: more
      ? encodeCursor({
          date: last.accounting_date,
          postedAt: last.posted_key,
          number: last.journal_number,
          line: last.line_no,
        })
      : null,
  };
}

interface AccountInfo {
  id: string;
  code: string;
  name: string;
  normal_balance: string | null;
  is_header: boolean;
}

async function loadAccount(tx: PoolClient, scope: CompanyScope, id: string): Promise<AccountInfo> {
  const { rows } = await tx.query<AccountInfo>(
    `SELECT id, code, name, normal_balance, is_header FROM accounts
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
    [scope.tenantId, scope.companyId, id.toLowerCase()],
  );
  const a = rows[0];
  if (a === undefined) throw new AppError('NOT_FOUND', 'Akun tidak ditemukan', scope.correlationId);
  if (a.is_header) {
    throw new AppError('VALIDATION_FAILED', 'Pilih akun detail', scope.correlationId, {
      fieldErrors: { accountId: ['Akun header tidak punya baris jurnal'] },
    });
  }
  return a;
}

/** Tanda saldo menurut `normal_balance`: CREDIT = kredit − debit; DEBIT/BOTH = debit − kredit. */
const signOf = (a: AccountInfo): 1n | -1n => (a.normal_balance === 'CREDIT' ? -1n : 1n);

// ---------------------------------------------------------------------------
// GL, buku kas/bank, TB
// ---------------------------------------------------------------------------

export interface GeneralLedgerInput {
  accountId: string;
  from: string;
  to: string;
  cursor?: string;
  limit?: number;
}

/** `accounting.report.generalLedger`. */
export function generalLedger(
  call: DomainCall,
  input: GeneralLedgerInput,
): Promise<
  LedgerPage & { account: { id: string; code: string; name: string; normalBalance: string | null } }
> {
  let cursor: LedgerCursor | null = null;
  let limit = 100;
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const a = await loadAccount(tx, scope, input.accountId);
      const page = await ledgerPage(
        tx,
        scope,
        { kind: 'account', id: a.id },
        input.from,
        input.to,
        cursor,
        limit,
        signOf(a),
      );
      return {
        ...page,
        account: { id: a.id, code: a.code, name: a.name, normalBalance: a.normal_balance },
      };
    },
    (errors) => {
      checkUuid(errors, 'accountId', input.accountId);
      checkRange(errors, input.from, input.to);
      limit = limitOf(errors, input.limit);
      cursor = decodeCursor(errors, input.cursor);
    },
  );
}

export interface CashBookInput {
  cashBankAccountId: string;
  from: string;
  to: string;
  cursor?: string;
  limit?: number;
}

/** `accounting.report.cashBook` — baris berdimensi kas/bank itu; saldo debit − kredit. */
export function cashBook(
  call: DomainCall,
  input: CashBookInput,
): Promise<LedgerPage & { cashBankAccount: { id: string; code: string; name: string } }> {
  let cursor: LedgerCursor | null = null;
  let limit = 100;
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const { rows } = await tx.query<{ id: string; code: string; name: string }>(
        `SELECT id, code, name FROM cash_bank_accounts
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
        [scope.tenantId, scope.companyId, input.cashBankAccountId.toLowerCase()],
      );
      const cb = rows[0];
      if (cb === undefined) {
        throw new AppError('NOT_FOUND', 'Kas/bank tidak ditemukan', scope.correlationId);
      }
      const page = await ledgerPage(
        tx,
        scope,
        { kind: 'cashBank', id: cb.id },
        input.from,
        input.to,
        cursor,
        limit,
        1n,
      );
      return { ...page, cashBankAccount: cb };
    },
    (errors) => {
      checkUuid(errors, 'cashBankAccountId', input.cashBankAccountId);
      checkRange(errors, input.from, input.to);
      limit = limitOf(errors, input.limit);
      cursor = decodeCursor(errors, input.cursor);
    },
  );
}

export interface TrialBalanceRow {
  readonly accountId: string;
  readonly code: string;
  readonly name: string;
  readonly type: string;
  readonly debitBalance: string;
  readonly creditBalance: string;
}

export interface TrialBalance {
  readonly label: string;
  readonly asOf: string;
  readonly rows: readonly TrialBalanceRow[];
  readonly totalDebit: string;
  readonly totalCredit: string;
}

/** `accounting.report.trialBalance` — saldo per akun detail s.d. `asOf`. */
export function trialBalance(
  call: DomainCall,
  input: { asOf: string; includeZero?: boolean },
): Promise<TrialBalance> {
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const { rows } = await tx.query<{
        id: string;
        code: string;
        name: string;
        account_type: string;
        d: string;
        c: string;
      }>(
        `SELECT a.id, a.code, a.name, a.account_type,
                coalesce(sum(l.debit), 0)::text AS d, coalesce(sum(l.credit), 0)::text AS c
           FROM accounts a
           LEFT JOIN journal_lines l
             ON l.tenant_id = a.tenant_id AND l.company_id = a.company_id AND l.account_id = a.id
            AND EXISTS (SELECT 1 FROM journal_entries e
                         WHERE e.tenant_id = l.tenant_id AND e.company_id = l.company_id
                           AND e.id = l.journal_entry_id AND e.status = 'POSTED'
                           AND e.accounting_date <= $3::date)
          WHERE a.tenant_id = $1 AND a.company_id = $2 AND NOT a.is_header
          GROUP BY a.id, a.code, a.name, a.account_type
          ORDER BY a.code`,
        [scope.tenantId, scope.companyId, input.asOf],
      );
      let td = 0n;
      let tc = 0n;
      const out: TrialBalanceRow[] = [];
      for (const r of rows) {
        const net = n4(r.d) - n4(r.c);
        if (net === 0n && input.includeZero !== true) continue;
        const debit = net > 0n ? net : 0n;
        const credit = net < 0n ? -net : 0n;
        td += debit;
        tc += credit;
        out.push({
          accountId: r.id,
          code: r.code,
          name: r.name,
          type: r.account_type,
          debitBalance: f4(debit),
          creditBalance: f4(credit),
        });
      }
      return {
        label: REPORT_LABEL,
        asOf: input.asOf,
        rows: out,
        totalDebit: f4(td),
        totalCredit: f4(tc),
      };
    },
    (errors) => {
      if (!isDate(input.asOf)) errors.add('asOf', 'Tanggal YYYY-MM-DD yang sah');
      if (input.includeZero !== undefined && typeof input.includeZero !== 'boolean') {
        errors.add('includeZero', 'Boolean');
      }
    },
  );
}

// ---------------------------------------------------------------------------
// Ekspor CSV
// ---------------------------------------------------------------------------

/** Sel teks: anti formula injection (06 §8) lalu kutip RFC 4180. */
function text(v: string | null | undefined): string {
  let s = v ?? '';
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Sel angka/tanggal: apa adanya (saldo boleh negatif). */
const raw = (v: string | number | null | undefined): string =>
  v === null || v === undefined ? '' : String(v);

function csv(header: readonly string[], rows: readonly string[][]): string {
  const lines = [text(REPORT_LABEL), header.join(','), ...rows.map((r) => r.join(','))];
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export interface ExportInput {
  kind: 'JOURNAL' | 'GENERAL_LEDGER';
  from: string;
  to: string;
  accountId?: string;
}

export interface ExportResult {
  readonly filename: string;
  readonly contentType: 'text/csv';
  readonly rowCount: number;
  readonly content: string;
}

function tooLarge(scope: CompanyScope, detail: Record<string, unknown>): AppError {
  return new AppError(
    'VALIDATION_FAILED',
    `Ekspor terlalu besar: maksimal ${String(MAX_EXPORT_DAYS)} hari dan ${String(MAX_EXPORT_ROWS)} baris`,
    scope.correlationId,
    { reason: 'EXPORT_TOO_LARGE', ...detail },
  );
}

const JOURNAL_HEADER = [
  'accounting_date',
  'journal_number',
  'entry_type',
  'posting_purpose',
  'document_date',
  'posted_at',
  'description',
  'line_no',
  'account_code',
  'account_name',
  'debit',
  'credit',
  'line_description',
  'warehouse_code',
  'cash_bank_code',
  'reversal_of_journal_number',
];

const GL_HEADER = [
  'account_code',
  'account_name',
  'row_type',
  'accounting_date',
  'journal_number',
  'entry_type',
  'description',
  'line_description',
  'debit',
  'credit',
  'balance',
];

async function exportJournal(
  tx: PoolClient,
  scope: CompanyScope,
  from: string,
  to: string,
): Promise<{ rows: string[][] }> {
  const { rows } = await tx.query<{
    accounting_date: string;
    journal_number: string;
    entry_type: string;
    posting_purpose: string | null;
    document_date: string;
    posted_at: Date;
    description: string;
    line_no: number;
    account_code: string;
    account_name: string;
    debit: string;
    credit: string;
    line_description: string | null;
    warehouse_code: string | null;
    cash_bank_code: string | null;
    reversal_of: string | null;
  }>(
    `SELECT to_char(e.accounting_date, 'YYYY-MM-DD') AS accounting_date, e.journal_number,
            e.entry_type, e.posting_purpose, to_char(e.document_date, 'YYYY-MM-DD') AS document_date,
            e.posted_at, e.description, l.line_no, a.code AS account_code, a.name AS account_name,
            l.debit::text, l.credit::text, l.description AS line_description,
            w.code AS warehouse_code, cb.code AS cash_bank_code, o.journal_number AS reversal_of
       FROM journal_entries e
       JOIN journal_lines l ON l.tenant_id = e.tenant_id AND l.company_id = e.company_id
                           AND l.journal_entry_id = e.id
       JOIN accounts a ON a.tenant_id = l.tenant_id AND a.company_id = l.company_id AND a.id = l.account_id
       LEFT JOIN warehouses w ON w.tenant_id = l.tenant_id AND w.company_id = l.company_id
                             AND w.id = l.warehouse_id
       LEFT JOIN cash_bank_accounts cb ON cb.tenant_id = l.tenant_id AND cb.company_id = l.company_id
                                      AND cb.id = l.cash_bank_account_id
       LEFT JOIN journal_entries o ON o.tenant_id = e.tenant_id AND o.company_id = e.company_id
                                  AND o.id = e.reversal_of_entry_id
      WHERE e.tenant_id = $1 AND e.company_id = $2 AND e.status = 'POSTED'
        AND e.accounting_date BETWEEN $3::date AND $4::date
      ORDER BY e.accounting_date, e.posted_at, e.journal_number, l.line_no
      LIMIT $5`,
    [scope.tenantId, scope.companyId, from, to, MAX_EXPORT_ROWS + 1],
  );
  if (rows.length > MAX_EXPORT_ROWS) throw tooLarge(scope, { maxRows: MAX_EXPORT_ROWS });
  return {
    rows: rows.map((r) => [
      raw(r.accounting_date),
      text(r.journal_number),
      text(r.entry_type),
      text(r.posting_purpose),
      raw(r.document_date),
      raw(r.posted_at.toISOString()),
      text(r.description),
      raw(r.line_no),
      text(r.account_code),
      text(r.account_name),
      raw(r.debit),
      raw(r.credit),
      text(r.line_description),
      text(r.warehouse_code),
      text(r.cash_bank_code),
      text(r.reversal_of),
    ]),
  };
}

async function exportGeneralLedger(
  tx: PoolClient,
  scope: CompanyScope,
  from: string,
  to: string,
  accountId: string | null,
): Promise<{ rows: string[][] }> {
  // Akun dengan saldo awal ≠ 0 atau mutasi dalam rentang.
  const { rows: accounts } = await tx.query<AccountInfo & { od: string; oc: string }>(
    `SELECT a.id, a.code, a.name, a.normal_balance, a.is_header,
            coalesce(sum(l.debit) FILTER (WHERE e.accounting_date < $3::date), 0)::text AS od,
            coalesce(sum(l.credit) FILTER (WHERE e.accounting_date < $3::date), 0)::text AS oc
       FROM accounts a
       LEFT JOIN (journal_lines l
                  JOIN journal_entries e ON e.tenant_id = l.tenant_id AND e.company_id = l.company_id
                                        AND e.id = l.journal_entry_id AND e.status = 'POSTED'
                                        AND e.accounting_date <= $4::date)
         ON l.tenant_id = a.tenant_id AND l.company_id = a.company_id AND l.account_id = a.id
      WHERE a.tenant_id = $1 AND a.company_id = $2 AND NOT a.is_header
        AND ($5::uuid IS NULL OR a.id = $5::uuid)
        AND ($5::uuid IS NOT NULL OR l.id IS NOT NULL)
      GROUP BY a.id, a.code, a.name, a.normal_balance, a.is_header
      ORDER BY a.code`,
    [scope.tenantId, scope.companyId, from, to, accountId],
  );
  const { rows: lines } = await tx.query<Omit<LedgerRow, 'posted_key'> & { account_id: string }>(
    `SELECT l.account_id, e.id AS journal_entry_id, e.journal_number, e.entry_type,
            to_char(e.accounting_date, 'YYYY-MM-DD') AS accounting_date, e.posted_at,
            to_char(e.document_date, 'YYYY-MM-DD') AS document_date, e.description,
            l.description AS line_description, l.line_no, l.debit::text, l.credit::text
       FROM journal_lines l
       JOIN journal_entries e ON e.tenant_id = l.tenant_id AND e.company_id = l.company_id
                             AND e.id = l.journal_entry_id
      WHERE l.tenant_id = $1 AND l.company_id = $2 AND e.status = 'POSTED'
        AND e.accounting_date BETWEEN $3::date AND $4::date
        AND ($5::uuid IS NULL OR l.account_id = $5::uuid)
      ORDER BY l.account_id, e.accounting_date, e.posted_at, e.journal_number, l.line_no
      LIMIT $6`,
    [scope.tenantId, scope.companyId, from, to, accountId, MAX_EXPORT_ROWS + 1],
  );
  if (lines.length > MAX_EXPORT_ROWS) throw tooLarge(scope, { maxRows: MAX_EXPORT_ROWS });
  const byAccount = new Map<string, (Omit<LedgerRow, 'posted_key'> & { account_id: string })[]>();
  for (const l of lines) {
    const list = byAccount.get(l.account_id) ?? [];
    list.push(l);
    byAccount.set(l.account_id, list);
  }
  const out: string[][] = [];
  for (const a of accounts) {
    const sign = signOf(a);
    let bal = sign * (n4(a.od) - n4(a.oc));
    const mov = byAccount.get(a.id) ?? [];
    if (bal === 0n && mov.length === 0 && accountId === null) continue;
    const head = [text(a.code), text(a.name)];
    out.push([...head, text('OPENING'), raw(from), '', '', '', '', '', '', raw(f4(bal))]);
    for (const m of mov) {
      bal += sign * (n4(m.debit) - n4(m.credit));
      out.push([
        ...head,
        text('LINE'),
        raw(m.accounting_date),
        text(m.journal_number),
        text(m.entry_type),
        text(m.description),
        text(m.line_description),
        raw(m.debit),
        raw(m.credit),
        raw(f4(bal)),
      ]);
    }
    out.push([...head, text('CLOSING'), raw(to), '', '', '', '', '', '', raw(f4(bal))]);
  }
  if (out.length > MAX_EXPORT_ROWS) throw tooLarge(scope, { maxRows: MAX_EXPORT_ROWS });
  return { rows: out };
}

/** `accounting.export.create` — CSV jurnal atau GL, unduh langsung (DEC-R1A-12). */
export function exportAccounting(call: DomainCall, input: ExportInput): Promise<ExportResult> {
  return runQuery(
    call,
    EXPORT,
    async (tx, scope) => {
      const days =
        (Date.parse(`${input.to}T00:00:00Z`) - Date.parse(`${input.from}T00:00:00Z`)) / 86_400_000 +
        1;
      if (days > MAX_EXPORT_DAYS) throw tooLarge(scope, { maxDays: MAX_EXPORT_DAYS });
      let accountId: string | null = null;
      if (input.kind === 'GENERAL_LEDGER' && input.accountId !== undefined) {
        accountId = (await loadAccount(tx, scope, input.accountId)).id;
      }
      const { rows } =
        input.kind === 'JOURNAL'
          ? await exportJournal(tx, scope, input.from, input.to)
          : await exportGeneralLedger(tx, scope, input.from, input.to, accountId);
      const header = input.kind === 'JOURNAL' ? JOURNAL_HEADER : GL_HEADER;
      const name = input.kind === 'JOURNAL' ? 'jurnal' : 'buku-besar';
      return {
        filename: `${name}_${input.from}_${input.to}.csv`,
        contentType: 'text/csv' as const,
        rowCount: rows.length,
        content: csv(header, rows),
      };
    },
    (errors) => {
      if (input.kind !== 'JOURNAL' && input.kind !== 'GENERAL_LEDGER') {
        errors.add('kind', 'JOURNAL atau GENERAL_LEDGER');
      }
      checkRange(errors, input.from, input.to);
      if (input.accountId !== undefined) {
        if (input.kind !== 'GENERAL_LEDGER') errors.add('accountId', 'Hanya untuk GENERAL_LEDGER');
        else checkUuid(errors, 'accountId', input.accountId);
      }
    },
  );
}
