/**
 * Jurnal `MANUAL` dan reversal manual — R1a S6b (kontrak R1a `06` §7, `07` §2.2;
 * 3.1.15.2, ADR-011, ADR-017, ADR-019; matriks R0 `05` §5).
 *
 *  - Draft: buat/ubah (baris pengganti penuh), batal (pembuat), ajukan (seimbang).
 *  - Keputusan: setujui → `POSTED` (nomor, periode `CURRENT`, `accounting_date` oleh trigger,
 *    outbox `journal.posted`/`journal.reversed`), tolak dengan alasan. Approver ≠ pengaju
 *    kecuali satu pemegang aktif (`SELF_APPROVED`).
 *  - Reversal manual: jurnal pembalik `PENDING_APPROVAL` (DRAFT → baris → PENDING dalam
 *    satu transaksi), diputuskan oleh pemegang `accounting.journal.reverse`.
 *  - Tanpa `assertPolicyApproved`: gerbang 3.1.15.11 hanya untuk checkout dan `SYSTEM`.
 *  - `accounting.manual_journal_requires_approval` = default `true` (DEC-R1A-14): `submit`
 *    selalu → `PENDING_APPROVAL`.
 *
 * Database menegakkan ulang (0012/0014): akun postable, control account, seimbang,
 * transisi status, header beku, satu reversal aktif.
 */
import type { PoolClient } from 'pg';
import { AppError, forbidden, uuidv7 } from '@solva/shared';
import { auditStaff, selfApprovedFlags } from '../audit/audit.js';
import type { AuditAction } from '../audit/audit.js';
import {
  type FieldErrors,
  requirePermission,
  runMutation,
  type CompanyScope,
  type DomainCall,
  type PendingEvent,
} from '../catalog/mutation.js';
import { countActivePermissionHolders } from '../rbac/enforce.js';
import { formatScaled, parseScaled, VALUE_SCALE } from '../inventory/decimal.js';
import { mapAccountingError, getJournalIn, type JournalEntry } from './admin.js';
import { nextJournalNumber } from './journal.js';
import { resolvePeriod } from './periods.js';

const CREATE = 'accounting.journal.createManual';
const APPROVE = 'accounting.journal.approve';
const REVERSE = 'accounting.journal.reverse';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LINES = 200;
const MAX_AMOUNT = 10n ** 19n;

export interface ManualLineInput {
  accountId: string;
  debit: string;
  credit: string;
  description?: string | null;
}

interface ParsedLine {
  readonly accountId: string;
  readonly debit: bigint;
  readonly credit: bigint;
  readonly description: string | null;
}

// ---------------------------------------------------------------------------
// Validasi
// ---------------------------------------------------------------------------

function checkText(errors: FieldErrors, field: string, value: unknown, required: boolean): void {
  if ((value === undefined || value === null) && !required) return;
  if (
    typeof value !== 'string' ||
    value.trim().length < 1 ||
    value.trim().length > 500 ||
    value.includes('\0')
  ) {
    errors.add(field, 'Teks 1–500 karakter');
  }
}

function checkUuid(errors: FieldErrors, field: string, value: unknown): void {
  if (typeof value !== 'string' || !UUID_RE.test(value)) errors.add(field, 'UUID tidak sah');
}

function checkDate(errors: FieldErrors, value: unknown): void {
  if (value === undefined || value === null) return;
  // Round-trip: menolak tanggal yang tidak ada di kalender (mis. 2026-02-30).
  if (
    typeof value !== 'string' ||
    !DATE_RE.test(value) ||
    Number.isNaN(Date.parse(`${value}T00:00:00Z`)) ||
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value
  ) {
    errors.add('documentDate', 'Tanggal YYYY-MM-DD yang sah');
  }
}

function checkVersionField(errors: FieldErrors, value: unknown): void {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    errors.add('expectedUpdatedAt', 'Waktu ISO wajib');
  }
}

function amount(errors: FieldErrors, field: string, value: unknown): bigint {
  if (typeof value !== 'string') {
    errors.add(field, 'String desimal wajib');
    return 0n;
  }
  const n = parseScaled(value, VALUE_SCALE);
  // NUMERIC(19,4): maksimal 15 digit di depan koma.
  if (n === null || n < 0n || n >= MAX_AMOUNT) {
    errors.add(field, `Desimal ≥ 0, maks ${String(VALUE_SCALE)} angka di belakang koma`);
    return 0n;
  }
  return n;
}

/** Baris draft: 1–200, tepat satu sisi > 0. Keseimbangan diperiksa saat `submit`. */
function parseLines(errors: FieldErrors, value: unknown): ParsedLine[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_LINES) {
    errors.add('lines', `1–${String(MAX_LINES)} baris`);
    return [];
  }
  return value.map((raw: unknown, i) => {
    const f = (k: string): string => `lines.${String(i)}.${k}`;
    const l = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<ManualLineInput>;
    checkUuid(errors, f('accountId'), l.accountId);
    const debit = amount(errors, f('debit'), l.debit);
    const credit = amount(errors, f('credit'), l.credit);
    if (debit > 0n === credit > 0n) errors.add(f('debit'), 'Isi tepat satu sisi > 0');
    checkText(errors, f('description'), l.description, false);
    return {
      accountId: typeof l.accountId === 'string' ? l.accountId.toLowerCase() : '',
      debit,
      credit,
      description:
        typeof l.description === 'string' && l.description.trim() !== ''
          ? l.description.trim()
          : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Akun, tanggal, baris
// ---------------------------------------------------------------------------

interface AccountCheck {
  id: string;
  ok: boolean;
  control: boolean;
  cash_bank_account_id: string | null;
}

/**
 * Akun detail ACTIVE company, bukan control account (ADR-019). Dimensi kas/bank dari mapping
 * `BANK` aktif akun itu (06 §7.2). `FOR SHARE` menahan nonaktif/hapus sampai commit.
 */
async function checkAccounts(
  tx: PoolClient,
  scope: CompanyScope,
  lines: readonly { accountId: string }[],
): Promise<Map<string, string | null>> {
  const ids = [...new Set(lines.map((l) => l.accountId))].sort();
  const { rows } = await tx.query<AccountCheck>(
    `SELECT a.id,
            (NOT a.is_header AND a.status = 'ACTIVE') AS ok,
            EXISTS (SELECT 1 FROM account_mappings m JOIN accounting_purposes() p ON p.purpose = m.purpose
                     WHERE m.tenant_id = a.tenant_id AND m.company_id = a.company_id
                       AND m.account_id = a.id AND m.valid_to IS NULL AND p.is_control) AS control,
            (SELECT m.cash_bank_account_id FROM account_mappings m
              WHERE m.tenant_id = a.tenant_id AND m.company_id = a.company_id AND m.account_id = a.id
                AND m.purpose = 'BANK' AND m.valid_to IS NULL
              LIMIT 1) AS cash_bank_account_id
       FROM accounts a
      WHERE a.tenant_id = $1 AND a.company_id = $2 AND a.id = ANY ($3::uuid[])
      ORDER BY a.id
      FOR SHARE OF a`,
    [scope.tenantId, scope.companyId, ids],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const bad: Record<string, string[]> = {};
  const locked: string[] = [];
  lines.forEach((l, i) => {
    const a = byId.get(l.accountId);
    if (a === undefined || !a.ok) {
      (bad[`lines.${String(i)}.accountId`] ??= []).push('Akun detail aktif company wajib');
    } else if (a.control) {
      locked.push(`lines.${String(i)}.accountId`);
    }
  });
  if (Object.keys(bad).length > 0) {
    throw new AppError('VALIDATION_FAILED', 'Akun tidak dapat dipakai', scope.correlationId, {
      fieldErrors: bad,
    });
  }
  if (locked.length > 0) {
    throw new AppError(
      'CONTROL_ACCOUNT_LOCKED',
      'Jurnal manual tidak boleh menyentuh control account; koreksi lewat dokumen subledger',
      scope.correlationId,
      { fields: locked },
    );
  }
  return new Map(rows.map((r) => [r.id, r.cash_bank_account_id]));
}

/**
 * Tanggal dokumen: default hari ini (zona waktu company), tidak di masa depan, tidak sebelum
 * `first_period_start`; company tanpa akuntansi → ACCOUNT_MAPPING_MISSING.
 */
async function resolveDocumentDate(
  tx: PoolClient,
  scope: CompanyScope,
  value: string | null | undefined,
): Promise<string> {
  const { rows } = await tx.query<{
    today: string;
    first: string | null;
  }>(
    `SELECT to_char((now() AT TIME ZONE c.timezone)::date, 'YYYY-MM-DD') AS today,
            to_char(c.first_period_start, 'YYYY-MM-DD') AS first
       FROM companies c WHERE c.tenant_id = $1 AND c.id = $2`,
    [scope.tenantId, scope.companyId],
  );
  const c = rows[0];
  if (c === undefined)
    throw new AppError('NOT_FOUND', 'Company tidak ditemukan', scope.correlationId);
  if (c.first === null) {
    throw new AppError(
      'ACCOUNT_MAPPING_MISSING',
      'Akuntansi company belum disiapkan',
      scope.correlationId,
      {
        reason: 'ACCOUNTING_NOT_PROVISIONED',
      },
    );
  }
  const date = value ?? c.today;
  if (date > c.today) {
    throw new AppError(
      'VALIDATION_FAILED',
      'Tanggal dokumen tidak boleh di masa depan',
      scope.correlationId,
      {
        fieldErrors: { documentDate: ['Tidak boleh di masa depan'] },
      },
    );
  }
  if (date < c.first) {
    throw new AppError(
      'VALIDATION_FAILED',
      'Tanggal sebelum periode pertama company',
      scope.correlationId,
      {
        reason: 'BEFORE_FIRST_PERIOD',
        firstPeriodStart: c.first,
      },
    );
  }
  return date;
}

async function insertLines(
  tx: PoolClient,
  scope: CompanyScope,
  entryId: string,
  lines: readonly ParsedLine[],
  cashBank: Map<string, string | null>,
): Promise<void> {
  let n = 1;
  for (const l of lines) {
    await tx.query(
      `INSERT INTO journal_lines (id, tenant_id, company_id, journal_entry_id, line_no, account_id,
         debit, credit, description, cash_bank_account_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        uuidv7(),
        scope.tenantId,
        scope.companyId,
        entryId,
        n++,
        l.accountId,
        formatScaled(l.debit, VALUE_SCALE),
        formatScaled(l.credit, VALUE_SCALE),
        l.description,
        cashBank.get(l.accountId) ?? null,
        scope.userId,
      ],
    );
  }
}

interface EntryRow {
  id: string;
  entry_type: 'SYSTEM' | 'MANUAL';
  status: string;
  created_by: string;
  submitted_by: string | null;
  reversal_of_entry_id: string | null;
  updated_at: Date;
}

/** Kunci header (FOR UPDATE); tidak ada → NOT_FOUND; versi basi → CONFLICT. */
async function lockEntry(
  tx: PoolClient,
  scope: CompanyScope,
  id: string,
  expectedUpdatedAt?: string,
): Promise<EntryRow> {
  const { rows } = await tx.query<EntryRow>(
    `SELECT id, entry_type, status, created_by, submitted_by, reversal_of_entry_id, updated_at
       FROM journal_entries WHERE tenant_id = $1 AND company_id = $2 AND id = $3 FOR UPDATE`,
    [scope.tenantId, scope.companyId, id.toLowerCase()],
  );
  const e = rows[0];
  if (e === undefined)
    throw new AppError('NOT_FOUND', 'Jurnal tidak ditemukan', scope.correlationId);
  if (
    expectedUpdatedAt !== undefined &&
    e.updated_at.toISOString() !== new Date(expectedUpdatedAt).toISOString()
  ) {
    throw new AppError(
      'CONFLICT',
      'Jurnal sudah diubah pengguna lain; muat ulang',
      scope.correlationId,
    );
  }
  return e;
}

function requireOwnDraft(scope: CompanyScope, e: EntryRow): void {
  if (e.entry_type !== 'MANUAL' || e.status !== 'DRAFT') {
    throw new AppError(
      'INVALID_STATE_TRANSITION',
      'Hanya draft jurnal manual',
      scope.correlationId,
    );
  }
  if (e.created_by !== scope.userId) throw forbidden(scope.correlationId, 'Hanya pembuat draft');
}

/** Jurnal tidak ada → NOT_FOUND sebelum validasi input lain (kontrak 07 §2). */
function existsAuthorize(input: { journalEntryId?: unknown }) {
  return async (tx: PoolClient, scope: CompanyScope): Promise<void> => {
    if (typeof input.journalEntryId !== 'string' || !UUID_RE.test(input.journalEntryId)) return;
    const { rows } = await tx.query(
      `SELECT 1 FROM journal_entries WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
      [scope.tenantId, scope.companyId, input.journalEntryId.toLowerCase()],
    );
    if (rows.length === 0) {
      throw new AppError('NOT_FOUND', 'Jurnal tidak ditemukan', scope.correlationId);
    }
  };
}

const reload = (tx: PoolClient, scope: CompanyScope, id: string): Promise<JournalEntry> =>
  getJournalIn(tx, scope, id);

// ---------------------------------------------------------------------------
// Draft
// ---------------------------------------------------------------------------

export interface ManualCreateInput {
  description: string;
  documentDate?: string | null;
  lines: ManualLineInput[];
  idempotencyKey: string;
}

/** `accounting.journal.createManual` — DRAFT tanpa nomor. */
export function createManualJournal(
  call: DomainCall,
  input: ManualCreateInput,
): Promise<JournalEntry> {
  const { idempotencyKey, ...payload } = input;
  let lines: ParsedLine[] = [];
  return runMutation(
    call,
    {
      operation: CREATE,
      permission: CREATE,
      idempotencyKey,
      payload,
      mapError: mapAccountingError,
      validate: (errors) => {
        checkText(errors, 'description', input.description, true);
        checkDate(errors, input.documentDate);
        lines = parseLines(errors, input.lines);
      },
    },
    async (tx, scope) => {
      const date = await resolveDocumentDate(tx, scope, input.documentDate);
      const cashBank = await checkAccounts(tx, scope, lines);
      const id = uuidv7();
      await tx.query(
        `INSERT INTO journal_entries (id, tenant_id, company_id, entry_type, status, document_date,
           description, correlation_id, created_by)
         VALUES ($1, $2, $3, 'MANUAL', 'DRAFT', $4::date, $5, $6, $7)`,
        [
          id,
          scope.tenantId,
          scope.companyId,
          date,
          input.description.trim(),
          scope.correlationId,
          scope.userId,
        ],
      );
      await insertLines(tx, scope, id, lines, cashBank);
      return { result: await reload(tx, scope, id) };
    },
  );
}

export interface ManualUpdateInput {
  journalEntryId: string;
  description?: string;
  documentDate?: string | null;
  lines?: ManualLineInput[];
  expectedUpdatedAt: string;
  idempotencyKey: string;
}

/** `accounting.journal.updateDraft` — hanya pembuat, hanya DRAFT; `lines` pengganti penuh. */
export function updateManualDraft(
  call: DomainCall,
  input: ManualUpdateInput,
): Promise<JournalEntry> {
  const { idempotencyKey, ...payload } = input;
  let lines: ParsedLine[] | null = null;
  return runMutation(
    call,
    {
      operation: 'accounting.journal.updateDraft',
      permission: CREATE,
      authorize: existsAuthorize(input),
      idempotencyKey,
      payload,
      mapError: mapAccountingError,
      validate: (errors) => {
        checkUuid(errors, 'journalEntryId', input.journalEntryId);
        checkVersionField(errors, input.expectedUpdatedAt);
        checkText(errors, 'description', input.description, false);
        checkDate(errors, input.documentDate);
        if (input.lines !== undefined) lines = parseLines(errors, input.lines);
      },
    },
    async (tx, scope) => {
      const e = await lockEntry(tx, scope, input.journalEntryId, input.expectedUpdatedAt);
      requireOwnDraft(scope, e);
      const date =
        input.documentDate === undefined
          ? null
          : await resolveDocumentDate(tx, scope, input.documentDate);
      if (lines !== null) {
        const cashBank = await checkAccounts(tx, scope, lines);
        await tx.query(
          `DELETE FROM journal_lines WHERE tenant_id = $1 AND company_id = $2 AND journal_entry_id = $3`,
          [scope.tenantId, scope.companyId, e.id],
        );
        await insertLines(tx, scope, e.id, lines, cashBank);
      }
      await tx.query(
        `UPDATE journal_entries
            SET description = coalesce($4, description), document_date = coalesce($5::date, document_date),
                updated_at = now()
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
        [scope.tenantId, scope.companyId, e.id, input.description?.trim() ?? null, date],
      );
      return { result: await reload(tx, scope, e.id) };
    },
  );
}

export interface ManualDecisionInput {
  journalEntryId: string;
  expectedUpdatedAt: string;
  idempotencyKey: string;
}

interface LineRow {
  line_no: number;
  account_id: string;
  debit: string;
  credit: string;
  description: string | null;
  cash_bank_account_id: string | null;
}

async function linesOf(tx: PoolClient, scope: CompanyScope, id: string): Promise<LineRow[]> {
  const { rows } = await tx.query<LineRow>(
    `SELECT line_no, account_id, debit::text, credit::text, description, cash_bank_account_id
       FROM journal_lines WHERE tenant_id = $1 AND company_id = $2 AND journal_entry_id = $3
      ORDER BY line_no`,
    [scope.tenantId, scope.companyId, id],
  );
  return rows;
}

/** Audit transisi (`16` §2.2): total debit, tanpa keterangan jurnal. */
async function auditManual(
  tx: PoolClient,
  scope: CompanyScope,
  e: { readonly id: string; readonly reversalOf: string | null; readonly from: string },
  action: AuditAction,
  status: string,
  extra: { readonly number?: string; readonly self?: boolean } = {},
): Promise<void> {
  const { rows } = await tx.query<{ total: string }>(
    `SELECT coalesce(sum(debit), 0)::text AS total FROM journal_lines
      WHERE tenant_id = $1 AND company_id = $2 AND journal_entry_id = $3`,
    [scope.tenantId, scope.companyId, e.id],
  );
  await auditStaff(
    tx,
    scope,
    action,
    { type: 'journal_entry', id: e.id },
    {
      before: { status: e.from },
      after: {
        status,
        total: (rows[0] as { total: string }).total,
        ...(extra.number === undefined ? {} : { number: extra.number }),
        ...(e.reversalOf === null ? {} : { reversalOfEntryId: e.reversalOf }),
      },
      flags: selfApprovedFlags(extra.self === true),
    },
  );
}

const auditRow = (e: EntryRow) => ({
  id: e.id,
  reversalOf: e.reversal_of_entry_id,
  from: e.status,
});

/** `accounting.journal.submit` — seimbang, ≥ 2 baris, akun divalidasi ulang → PENDING_APPROVAL. */
export function submitManualJournal(
  call: DomainCall,
  input: ManualDecisionInput,
): Promise<JournalEntry> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'accounting.journal.submit',
      permission: CREATE,
      authorize: existsAuthorize(input),
      idempotencyKey,
      payload,
      mapError: mapAccountingError,
      validate: (errors) => {
        checkUuid(errors, 'journalEntryId', input.journalEntryId);
        checkVersionField(errors, input.expectedUpdatedAt);
      },
    },
    async (tx, scope) => {
      const e = await lockEntry(tx, scope, input.journalEntryId, input.expectedUpdatedAt);
      requireOwnDraft(scope, e);
      const rows = await linesOf(tx, scope, e.id);
      let d = 0n;
      let c = 0n;
      for (const r of rows) {
        d += parseScaled(r.debit, VALUE_SCALE) ?? 0n;
        c += parseScaled(r.credit, VALUE_SCALE) ?? 0n;
      }
      if (rows.length < 2 || d !== c || d === 0n) {
        throw new AppError('VALIDATION_FAILED', 'Jurnal belum seimbang', scope.correlationId, {
          fieldErrors: { lines: ['Minimal 2 baris dengan total debit = total kredit > 0'] },
          totalDebit: formatScaled(d, VALUE_SCALE),
          totalCredit: formatScaled(c, VALUE_SCALE),
        });
      }
      // Dimensi kas/bank dihitung ulang sebelum baris dibekukan (06 §7.2).
      const cashBank = await checkAccounts(
        tx,
        scope,
        rows.map((r) => ({ accountId: r.account_id })),
      );
      for (const r of rows) {
        const dim = cashBank.get(r.account_id) ?? null;
        if (dim !== r.cash_bank_account_id) {
          await tx.query(
            `UPDATE journal_lines SET cash_bank_account_id = $5
              WHERE tenant_id = $1 AND company_id = $2 AND journal_entry_id = $3 AND line_no = $4`,
            [scope.tenantId, scope.companyId, e.id, r.line_no, dim],
          );
        }
      }
      await tx.query(
        `UPDATE journal_entries SET status = 'PENDING_APPROVAL', submitted_by = $4, submitted_at = now(),
                updated_at = now()
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
        [scope.tenantId, scope.companyId, e.id, scope.userId],
      );
      await auditManual(tx, scope, auditRow(e), 'journal.manual.submitted', 'PENDING_APPROVAL');
      return { result: await reload(tx, scope, e.id) };
    },
  );
}

/** `accounting.journal.cancel` — hanya pembuat, hanya DRAFT, alasan wajib. */
export function cancelManualJournal(
  call: DomainCall,
  input: ManualDecisionInput & { reason: string },
): Promise<JournalEntry> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'accounting.journal.cancel',
      permission: CREATE,
      authorize: existsAuthorize(input),
      idempotencyKey,
      payload,
      mapError: mapAccountingError,
      validate: (errors) => {
        checkUuid(errors, 'journalEntryId', input.journalEntryId);
        checkVersionField(errors, input.expectedUpdatedAt);
        checkText(errors, 'reason', input.reason, true);
      },
    },
    async (tx, scope) => {
      const e = await lockEntry(tx, scope, input.journalEntryId, input.expectedUpdatedAt);
      requireOwnDraft(scope, e);
      await tx.query(
        `UPDATE journal_entries SET status = 'CANCELLED', decided_by = $4, decided_at = now(),
                decision_reason = $5, updated_at = now()
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
        [scope.tenantId, scope.companyId, e.id, scope.userId, input.reason.trim()],
      );
      await auditManual(tx, scope, auditRow(e), 'journal.manual.cancelled', 'CANCELLED');
      return { result: await reload(tx, scope, e.id) };
    },
  );
}

// ---------------------------------------------------------------------------
// Keputusan
// ---------------------------------------------------------------------------

function hasPermission(call: DomainCall, key: string): boolean {
  try {
    requirePermission(call.ctx, key);
    return true;
  } catch {
    return false;
  }
}

/**
 * Permission keputusan: jurnal biasa `accounting.journal.approve`, jurnal pembalik
 * `accounting.journal.reverse` (06 §7.3). Tanpa keduanya → FORBIDDEN sebelum keberadaan
 * jurnal terungkap; jurnal tidak ada → NOT_FOUND.
 */
function decisionAuthorize(call: DomainCall, input: ManualDecisionInput) {
  return async (tx: PoolClient, scope: CompanyScope): Promise<void> => {
    if (!hasPermission(call, APPROVE) && !hasPermission(call, REVERSE)) {
      throw forbidden(scope.correlationId, 'Tidak berhak memutuskan jurnal');
    }
    if (typeof input.journalEntryId !== 'string' || !UUID_RE.test(input.journalEntryId)) return;
    const { rows } = await tx.query<{ reversal_of_entry_id: string | null }>(
      `SELECT reversal_of_entry_id FROM journal_entries
        WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
      [scope.tenantId, scope.companyId, input.journalEntryId.toLowerCase()],
    );
    const e = rows[0];
    if (e === undefined)
      throw new AppError('NOT_FOUND', 'Jurnal tidak ditemukan', scope.correlationId);
    requirePermission(call.ctx, e.reversal_of_entry_id === null ? APPROVE : REVERSE);
  };
}

async function lockPending(
  tx: PoolClient,
  scope: CompanyScope,
  input: ManualDecisionInput,
): Promise<{ e: EntryRow; permission: string; flag: 'SELF_APPROVED' | null }> {
  const e = await lockEntry(tx, scope, input.journalEntryId, input.expectedUpdatedAt);
  if (e.entry_type !== 'MANUAL' || e.status !== 'PENDING_APPROVAL') {
    throw new AppError(
      'INVALID_STATE_TRANSITION',
      'Hanya jurnal manual yang menunggu persetujuan',
      scope.correlationId,
    );
  }
  const permission = e.reversal_of_entry_id === null ? APPROVE : REVERSE;
  let flag: 'SELF_APPROVED' | null = null;
  if (e.submitted_by === scope.userId) {
    if ((await countActivePermissionHolders(tx, scope.tenantId, scope.companyId, permission)) > 1) {
      throw forbidden(scope.correlationId, 'Jurnal harus diputuskan pengguna lain');
    }
    flag = 'SELF_APPROVED';
  }
  return { e, permission, flag };
}

const checkDecision = (input: ManualDecisionInput) => (errors: FieldErrors) => {
  checkUuid(errors, 'journalEntryId', input.journalEntryId);
  checkVersionField(errors, input.expectedUpdatedAt);
};

/** `accounting.journal.approve` — PENDING_APPROVAL → POSTED. */
export function approveManualJournal(
  call: DomainCall,
  input: ManualDecisionInput,
): Promise<JournalEntry> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'accounting.journal.approve',
      permission: null,
      authorize: decisionAuthorize(call, input),
      idempotencyKey,
      payload,
      mapError: mapAccountingError,
      validate: checkDecision(input),
    },
    async (tx, scope) => {
      const { e, flag } = await lockPending(tx, scope, input);
      const rows = await linesOf(tx, scope, e.id);
      // Pesan jelas sebelum trigger: akun masih aktif dan bukan control (06 §7.2–§7.3).
      await checkAccounts(
        tx,
        scope,
        rows.map((r) => ({ accountId: r.account_id })),
      );
      // Waktu posting diambil sesudah akunnya terkunci, sehingga urutannya terhadap perubahan
      // mapping pasti (`15` §3.1). Periode memakai waktu yang sama; `text` menjaga mikrodetiknya.
      const { rows: clock } = await tx.query<{ at: Date; text: string }>(
        `SELECT at, at::text AS text FROM (SELECT clock_timestamp() AS at) t`,
      );
      const postedAt = clock[0] as { at: Date; text: string };
      const period = await resolvePeriod(tx, scope, { mode: 'CURRENT', postedAt: postedAt.at });
      const number = await nextJournalNumber(tx, scope, period.fiscalYear);
      await tx.query(
        `UPDATE journal_entries
            SET status = 'POSTED', approved_by = $4, approval_flag = $5, decided_by = $4,
                decided_at = now(), journal_number = $6, effective_period_id = $7,
                posted_at = $8::timestamptz,
                updated_at = now()
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
        [
          scope.tenantId,
          scope.companyId,
          e.id,
          scope.userId,
          flag,
          number,
          period.periodId,
          postedAt.text,
        ],
      );
      const event: PendingEvent = {
        eventName: e.reversal_of_entry_id === null ? 'journal.posted' : 'journal.reversed',
        aggregateType: 'journal_entry',
        aggregateId: e.id,
        payload: {
          journalEntryId: e.id,
          journalNumber: number,
          entryType: 'MANUAL',
          sourceType: null,
          sourceId: null,
          postingPurpose: null,
          effectivePeriodId: period.periodId,
          reversalOfEntryId: e.reversal_of_entry_id,
        },
      };
      await auditManual(
        tx,
        scope,
        auditRow(e),
        e.reversal_of_entry_id === null ? 'journal.manual.approved' : 'journal.manual.reversed',
        'POSTED',
        { number, self: flag !== null },
      );
      return { result: await reload(tx, scope, e.id), events: [event] };
    },
  );
}

/** `accounting.journal.reject` — PENDING_APPROVAL → REJECTED, alasan wajib. */
export function rejectManualJournal(
  call: DomainCall,
  input: ManualDecisionInput & { reason: string },
): Promise<JournalEntry> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'accounting.journal.reject',
      permission: null,
      authorize: decisionAuthorize(call, input),
      idempotencyKey,
      payload,
      mapError: mapAccountingError,
      validate: (errors) => {
        checkDecision(input)(errors);
        checkText(errors, 'reason', input.reason, true);
      },
    },
    async (tx, scope) => {
      const { e, flag } = await lockPending(tx, scope, input);
      await tx.query(
        `UPDATE journal_entries SET status = 'REJECTED', decided_by = $4, decided_at = now(),
                decision_reason = $5, approval_flag = $6, updated_at = now()
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
        [scope.tenantId, scope.companyId, e.id, scope.userId, input.reason.trim(), flag],
      );
      await auditManual(tx, scope, auditRow(e), 'journal.manual.rejected', 'REJECTED');
      return { result: await reload(tx, scope, e.id) };
    },
  );
}

// ---------------------------------------------------------------------------
// Reversal manual
// ---------------------------------------------------------------------------

export interface ManualReverseInput {
  journalEntryId: string;
  description: string;
  idempotencyKey: string;
}

/**
 * `accounting.journal.reverse` — pengajuan jurnal pembalik untuk MANUAL POSTED yang bukan
 * pembalik dan belum punya reversal aktif. DRAFT → baris dibalik → PENDING_APPROVAL.
 */
export function reverseManualJournal(
  call: DomainCall,
  input: ManualReverseInput,
): Promise<JournalEntry> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: REVERSE,
      permission: REVERSE,
      authorize: existsAuthorize(input),
      idempotencyKey,
      payload,
      mapError: mapAccountingError,
      validate: (errors) => {
        checkUuid(errors, 'journalEntryId', input.journalEntryId);
        checkText(errors, 'description', input.description, true);
      },
    },
    async (tx, scope) => {
      const o = await lockEntry(tx, scope, input.journalEntryId);
      const notAllowed = (msg: string): AppError =>
        new AppError('REVERSAL_NOT_ALLOWED', msg, scope.correlationId);
      if (o.entry_type !== 'MANUAL')
        throw notAllowed('Jurnal sistem hanya dibalik modul pemiliknya');
      if (o.status !== 'POSTED') throw notAllowed('Hanya jurnal yang sudah diposting');
      if (o.reversal_of_entry_id !== null) throw notAllowed('Jurnal pembalik tidak dapat dibalik');
      const { rows: active } = await tx.query(
        `SELECT 1 FROM journal_entries
          WHERE tenant_id = $1 AND company_id = $2 AND reversal_of_entry_id = $3
            AND status NOT IN ('REJECTED', 'CANCELLED')`,
        [scope.tenantId, scope.companyId, o.id],
      );
      if (active.length > 0) throw notAllowed('Jurnal sudah punya reversal aktif');
      const date = await resolveDocumentDate(tx, scope, null);
      const src = await linesOf(tx, scope, o.id);
      const lines: ParsedLine[] = src.map((r) => ({
        accountId: r.account_id,
        debit: parseScaled(r.credit, VALUE_SCALE) ?? 0n,
        credit: parseScaled(r.debit, VALUE_SCALE) ?? 0n,
        description: r.description,
      }));
      await checkAccounts(tx, scope, lines);
      const id = uuidv7();
      await tx.query(
        `INSERT INTO journal_entries (id, tenant_id, company_id, entry_type, status, document_date,
           description, reversal_of_entry_id, correlation_id, created_by)
         VALUES ($1, $2, $3, 'MANUAL', 'DRAFT', $4::date, $5, $6, $7, $8)`,
        [
          id,
          scope.tenantId,
          scope.companyId,
          date,
          input.description.trim(),
          o.id,
          scope.correlationId,
          scope.userId,
        ],
      );
      // Dimensi kas/bank disalin dari baris asal (06 §7.3).
      await insertLinesWithDims(tx, scope, id, lines, src);
      await tx.query(
        `UPDATE journal_entries SET status = 'PENDING_APPROVAL', submitted_by = $4, submitted_at = now(),
                updated_at = now()
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
        [scope.tenantId, scope.companyId, id, scope.userId],
      );
      await auditManual(
        tx,
        scope,
        { id, reversalOf: o.id, from: 'DRAFT' },
        'journal.manual.reversal_submitted',
        'PENDING_APPROVAL',
      );
      return { result: await reload(tx, scope, id) };
    },
  );
}

async function insertLinesWithDims(
  tx: PoolClient,
  scope: CompanyScope,
  entryId: string,
  lines: readonly ParsedLine[],
  src: readonly LineRow[],
): Promise<void> {
  for (const [i, l] of lines.entries()) {
    await tx.query(
      `INSERT INTO journal_lines (id, tenant_id, company_id, journal_entry_id, line_no, account_id,
         debit, credit, description, cash_bank_account_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        uuidv7(),
        scope.tenantId,
        scope.companyId,
        entryId,
        i + 1,
        l.accountId,
        formatScaled(l.debit, VALUE_SCALE),
        formatScaled(l.credit, VALUE_SCALE),
        l.description,
        src[i]?.cash_bank_account_id ?? null,
        scope.userId,
      ],
    );
  }
}
