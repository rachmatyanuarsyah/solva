/**
 * Procedure akuntansi S6a — kontrak R1a `07-kontrak-trpc-akuntansi.md` §2.1,
 * ERD `06-erd-akuntansi.md` §1–§4.
 *
 *  - Akun (COA): baca, tambah akun detail, ganti nama/nonaktif. Akun bersaldo tidak
 *    dapat dinonaktifkan (DEF-R1A-40).
 *  - Kas/bank: baca, tambah (dengan usulan mapping `BANK`), ubah.
 *  - Mapping: baca, usulan → setujui/tolak/batal (maker-checker matriks R0 `05` §5;
 *    satu approver → `SELF_APPROVED`). Persetujuan memegang kunci mapping eksklusif
 *    (`lockMappingKeyForChange`) agar posting paralel tidak membaca keadaan antara.
 *  - Periode: baca.
 *  - Kebijakan posting: status + syarat sistem, pengesahan (`postingPolicy.approve`).
 *  - Jurnal: daftar + detail.
 *
 * Tanpa event outbox baru (kontrak R0 `04`: event baru butuh ADR, pola K-S3-8): jejak perubahan
 * ada di `account_mapping_change_requests` dan `company_policy_approvals`; audit log tenant = S10.
 *
 * Permission: `accounting.read`, `accounting.mapping.manage` (DEF-R1A-26),
 * `postingPolicy.approve` (Owner). Database menegakkan ulang aturan (0012).
 */
import type { PoolClient } from 'pg';
import { AppError, SOLVA_RELEASE, SOLVA_VERSION, forbidden, uuidv7 } from '@solva/shared';
import { auditStaff, selfApprovedFlags } from '../audit/audit.js';
import {
  type FieldErrors,
  checkInstant,
  iso,
  runMutation,
  runQuery,
  type CompanyScope,
  type DomainCall,
} from '../catalog/mutation.js';
import { countActivePermissionHolders } from '../rbac/enforce.js';
import { mapAccountingDbError } from './errors.js';
import { ACCOUNTING_PURPOSES, lockMappingKeyForChange } from './journal.js';
import { acceptedApprovalKinds, activePolicyVersion, type ApprovalKind } from './policy.js';

const READ = 'accounting.read';
const MANAGE = 'accounting.mapping.manage';
const POLICY_APPROVE = 'postingPolicy.approve';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNT_CODE_RE = /^[1-68]-[0-9]{4}$/;
const CASH_BANK_CODE_RE = /^[A-Z0-9][A-Z0-9_-]{0,31}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LIMIT = 100;
const TEMPLATE_BANK_NAME = 'Bank — (isi nama bank dan nomor rekening)';
const PURPOSE_SET: ReadonlySet<string> = new Set(ACCOUNTING_PURPOSES);

// ---------------------------------------------------------------------------
// Utilitas
// ---------------------------------------------------------------------------

export function mapAccountingError(error: unknown, correlationId: string): never {
  if (error instanceof AppError) throw error;
  const mapped = mapAccountingDbError(error, correlationId);
  if (mapped !== null) throw mapped;
  const pg = error as { code?: string };
  switch (pg.code) {
    case '23505':
      throw new AppError('CONFLICT', 'Data bentrok dengan data yang sudah ada', correlationId);
    case '23514':
    case '22003':
    case '22007':
    case '22008':
    case '22P02':
    case '22021':
    case '22P05':
      throw new AppError('VALIDATION_FAILED', 'Data tidak memenuhi aturan', correlationId);
    case '23503':
      throw new AppError('NOT_FOUND', 'Data rujukan tidak ditemukan', correlationId);
    case '40P01':
    case '40001':
    case '55P03':
      throw new AppError('CONFLICT', 'Bentrok dengan perubahan lain; ulangi', correlationId);
    case '42501':
      throw forbidden(correlationId, 'Tidak berhak melakukan tindakan ini');
    default:
      throw error;
  }
}

function conflict(cid: string, message: string): AppError {
  return new AppError('CONFLICT', message, cid);
}

function invalidState(cid: string, message: string, details?: Record<string, unknown>): AppError {
  return new AppError('INVALID_STATE_TRANSITION', message, cid, details);
}

function notFound(cid: string, what: string): AppError {
  return new AppError('NOT_FOUND', `${what} tidak ditemukan`, cid);
}

function checkVersion(cid: string, updatedAt: Date, expected: string, what: string): void {
  if ((iso(updatedAt) as string) !== new Date(expected).toISOString()) {
    throw conflict(cid, `${what} sudah diubah pengguna lain; muat ulang`);
  }
}

function checkText(
  errors: FieldErrors,
  field: string,
  value: unknown,
  max: number,
  required: boolean,
): void {
  if (value === undefined && !required) return;
  if (
    typeof value !== 'string' ||
    value.trim().length < 1 ||
    value.trim().length > max ||
    value.includes('\0')
  ) {
    errors.add(field, `Teks 1–${String(max)} karakter`);
  }
}

function checkOptionalText(errors: FieldErrors, field: string, value: unknown, max: number): void {
  if (value === undefined || value === null) return;
  checkText(errors, field, value, max, true);
}

function checkUuidField(
  errors: FieldErrors,
  field: string,
  value: unknown,
  required: boolean,
): void {
  if (value === undefined || value === null) {
    if (required) errors.add(field, 'UUID wajib');
    return;
  }
  if (typeof value !== 'string' || !UUID_RE.test(value)) errors.add(field, 'UUID tidak sah');
}

function checkStatus(errors: FieldErrors, value: unknown): void {
  if (value === undefined) return;
  if (value !== 'ACTIVE' && value !== 'INACTIVE') errors.add('status', 'ACTIVE atau INACTIVE');
}

function lc(value: string | null | undefined): string | null {
  return value === undefined || value === null ? null : value.toLowerCase();
}

function limitOf(errors: FieldErrors, value: unknown): number {
  if (value === undefined) return 50;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
    errors.add('limit', `Bilangan bulat 1–${String(MAX_LIMIT)}`);
    return 50;
  }
  return value;
}

function encodeCursor(parts: readonly string[]): string {
  return Buffer.from(JSON.stringify(parts), 'utf8').toString('base64url');
}

function decodeCursor(errors: FieldErrors, value: unknown, arity: number): string[] | null {
  if (value === undefined || value === null) return null;
  try {
    if (typeof value !== 'string' || value.length > 512) throw new Error('bentuk');
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (
      !Array.isArray(parsed) ||
      parsed.length !== arity ||
      !parsed.every((p) => typeof p === 'string')
    ) {
      throw new Error('isi');
    }
    return parsed as string[];
  } catch {
    errors.add('cursor', 'Cursor tidak sah');
    return null;
  }
}

// ---------------------------------------------------------------------------
// Akun
// ---------------------------------------------------------------------------

export interface Account {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly accountType: string;
  readonly normalBalance: 'DEBIT' | 'CREDIT' | 'BOTH' | null;
  readonly isContra: boolean;
  readonly isHeader: boolean;
  readonly parentId: string | null;
  readonly status: 'ACTIVE' | 'INACTIVE';
  readonly templateCode: string | null;
  readonly isControl: boolean;
  readonly mappedPurposes: readonly string[];
  readonly updatedAt: string;
}

interface AccountRow {
  id: string;
  code: string;
  name: string;
  account_type: string;
  normal_balance: Account['normalBalance'];
  is_contra: boolean;
  is_header: boolean;
  parent_id: string | null;
  status: Account['status'];
  template_code: string | null;
  is_control: boolean;
  mapped_purposes: string[];
  updated_at: Date;
}

const ACCOUNT_SELECT = `
  SELECT a.id, a.code, a.name, a.account_type, a.normal_balance, a.is_contra, a.is_header, a.parent_id,
         a.status, a.template_code, a.updated_at,
         coalesce(bool_or(p.is_control), false) AS is_control,
         coalesce(array_agg(DISTINCT m.purpose ORDER BY m.purpose) FILTER (WHERE m.purpose IS NOT NULL), '{}')
           AS mapped_purposes
    FROM accounts a
    LEFT JOIN account_mappings m
      ON m.tenant_id = a.tenant_id AND m.company_id = a.company_id AND m.account_id = a.id
     AND m.valid_to IS NULL
    LEFT JOIN accounting_purposes() p ON p.purpose = m.purpose`;

function toAccount(r: AccountRow): Account {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    accountType: r.account_type,
    normalBalance: r.normal_balance,
    isContra: r.is_contra,
    isHeader: r.is_header,
    parentId: r.parent_id,
    status: r.status,
    templateCode: r.template_code,
    isControl: r.is_control,
    mappedPurposes: r.mapped_purposes,
    updatedAt: iso(r.updated_at) as string,
  };
}

async function loadAccount(tx: PoolClient, scope: CompanyScope, id: string): Promise<Account> {
  const { rows } = await tx.query<AccountRow>(
    `${ACCOUNT_SELECT}
      WHERE a.tenant_id = $1 AND a.company_id = $2 AND a.id = $3
      GROUP BY a.id`,
    [scope.tenantId, scope.companyId, id],
  );
  const row = rows[0];
  if (row === undefined) throw notFound(scope.correlationId, 'Akun');
  return toAccount(row);
}

const ACCOUNT_TYPES = ['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'COGS', 'EXPENSE', 'OTHER'];

export function listAccounts(
  call: DomainCall,
  input: { includeInactive?: boolean; type?: string } = {},
): Promise<Account[]> {
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const { rows } = await tx.query<AccountRow>(
        `${ACCOUNT_SELECT}
          WHERE a.tenant_id = $1 AND a.company_id = $2
            AND ($3::boolean OR a.status = 'ACTIVE')
            AND ($4::text IS NULL OR a.account_type = $4)
          GROUP BY a.id
          ORDER BY a.code`,
        [scope.tenantId, scope.companyId, input.includeInactive === true, input.type ?? null],
      );
      return rows.map(toAccount);
    },
    (errors) => {
      if (input.includeInactive !== undefined && typeof input.includeInactive !== 'boolean') {
        errors.add('includeInactive', 'Boolean');
      }
      if (input.type !== undefined && !ACCOUNT_TYPES.includes(input.type))
        errors.add('type', 'Tipe akun tidak dikenal');
    },
  );
}

export interface AccountCreateInput {
  code: string;
  name: string;
  parentId: string;
  normalBalance?: 'DEBIT' | 'CREDIT' | 'BOTH';
  isContra?: boolean;
  idempotencyKey: string;
}

const NATURAL_DEBIT_GROUPS = new Set(['1', '5', '6']);
const GROUP_TYPE: Record<string, string> = {
  '1': 'ASSET',
  '2': 'LIABILITY',
  '3': 'EQUITY',
  '4': 'REVENUE',
  '5': 'COGS',
  '6': 'EXPENSE',
  '8': 'OTHER',
};

/** `accounting.account.create` — hanya akun detail di bawah header (06 §1.1). */
export function createAccount(call: DomainCall, input: AccountCreateInput): Promise<Account> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'accounting.account.create',
      permission: MANAGE,
      idempotencyKey,
      payload,
      mapError: mapAccountingError,
      validate: (errors) => {
        if (typeof input.code !== 'string' || !ACCOUNT_CODE_RE.test(input.code)) {
          errors.add('code', 'Format k-nnnn, kelompok 1–6 atau 8');
        } else if (input.code.endsWith('0000')) {
          errors.add('code', 'Akhiran 0000 khusus header');
        }
        checkText(errors, 'name', input.name, 120, true);
        checkUuidField(errors, 'parentId', input.parentId, true);
        if (input.isContra !== undefined && typeof input.isContra !== 'boolean')
          errors.add('isContra', 'Boolean');
        const group = typeof input.code === 'string' ? input.code[0] : undefined;
        if (
          input.normalBalance !== undefined &&
          !['DEBIT', 'CREDIT', 'BOTH'].includes(input.normalBalance)
        ) {
          errors.add('normalBalance', 'DEBIT, CREDIT, atau BOTH');
        }
        if (group === '8') {
          if (input.normalBalance === undefined)
            errors.add('normalBalance', 'Wajib untuk kelompok 8');
          if (input.isContra === true) errors.add('isContra', 'Kelompok 8 tidak boleh kontra');
        } else if (input.normalBalance === 'BOTH') {
          errors.add('normalBalance', 'BOTH hanya untuk kelompok 8');
        }
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const group = input.code[0] as string;
      const isContra = input.isContra === true;
      const natural = NATURAL_DEBIT_GROUPS.has(group) !== isContra ? 'DEBIT' : 'CREDIT';
      const normalBalance = group === '8' ? (input.normalBalance as string) : natural;
      if (group !== '8' && input.normalBalance !== undefined && input.normalBalance !== natural) {
        throw new AppError('VALIDATION_FAILED', 'Saldo normal tidak sesuai kelompok/kontra', cid, {
          fieldErrors: { normalBalance: [`Harus ${natural}`] },
        });
      }
      const { rows: parent } = await tx.query<{ code: string; is_header: boolean; status: string }>(
        `SELECT code, is_header, status FROM accounts WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
        [scope.tenantId, scope.companyId, input.parentId.toLowerCase()],
      );
      const p = parent[0];
      if (p === undefined) throw notFound(cid, 'Akun induk');
      if (!p.is_header || p.code[0] !== group || p.status !== 'ACTIVE') {
        throw new AppError('VALIDATION_FAILED', 'Induk harus header aktif berkelompok sama', cid, {
          fieldErrors: { parentId: ['Header aktif berkelompok sama'] },
        });
      }
      const dup = await tx.query(
        `SELECT 1 FROM accounts WHERE tenant_id = $1 AND company_id = $2 AND code = $3`,
        [scope.tenantId, scope.companyId, input.code],
      );
      if (dup.rowCount) throw conflict(cid, 'Kode akun sudah dipakai');
      const id = uuidv7();
      await tx.query(
        `INSERT INTO accounts (id, tenant_id, company_id, code, name, account_type, normal_balance,
                               is_contra, is_header, parent_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, $9, $10)`,
        [
          id,
          scope.tenantId,
          scope.companyId,
          input.code,
          input.name.trim(),
          GROUP_TYPE[group],
          normalBalance,
          isContra,
          input.parentId.toLowerCase(),
          scope.userId,
        ],
      );
      await auditStaff(
        tx,
        scope,
        'accounting.account.created',
        { type: 'account', id },
        { after: { code: input.code, accountType: GROUP_TYPE[group], status: 'ACTIVE' } },
      );
      return { result: await loadAccount(tx, scope, id) };
    },
  );
}

export interface AccountUpdateInput {
  accountId: string;
  name?: string;
  status?: 'ACTIVE' | 'INACTIVE';
  expectedUpdatedAt: string;
  idempotencyKey: string;
}

/** `accounting.account.update` — nama dan status saja; nonaktif dibatasi (DEF-R1A-40). */
export function updateAccount(call: DomainCall, input: AccountUpdateInput): Promise<Account> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'accounting.account.update',
      permission: MANAGE,
      idempotencyKey,
      payload,
      mapError: mapAccountingError,
      validate: (errors) => {
        checkUuidField(errors, 'accountId', input.accountId, true);
        checkText(errors, 'name', input.name, 120, false);
        checkStatus(errors, input.status);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const id = input.accountId.toLowerCase();
      const { rows } = await tx.query<{
        updated_at: Date;
        status: string;
        is_header: boolean;
        code: string;
        account_type: string;
        name: string;
      }>(
        `SELECT updated_at, status, is_header, code, account_type, name FROM accounts
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3 FOR UPDATE`,
        [scope.tenantId, scope.companyId, id],
      );
      const current = rows[0];
      if (current === undefined) throw notFound(cid, 'Akun');
      checkVersion(cid, current.updated_at, input.expectedUpdatedAt, 'Akun');
      if (input.status === 'INACTIVE' && current.status === 'ACTIVE' && !current.is_header) {
        // DEF-R1A-40: akun bersaldo tidak boleh nonaktif (reversal jurnal lama butuh akun aktif).
        const { rows: bal } = await tx.query<{ nonzero: boolean }>(
          `SELECT coalesce(sum(l.debit - l.credit), 0) <> 0 AS nonzero
             FROM journal_lines l JOIN journal_entries e
               ON e.tenant_id = l.tenant_id AND e.company_id = l.company_id AND e.id = l.journal_entry_id
            WHERE l.tenant_id = $1 AND l.company_id = $2 AND l.account_id = $3 AND e.status = 'POSTED'`,
          [scope.tenantId, scope.companyId, id],
        );
        if (bal[0]?.nonzero)
          throw invalidState(cid, 'Akun masih bersaldo dan tidak dapat dinonaktifkan');
      }
      await tx.query(
        `UPDATE accounts SET name = coalesce($4, name), status = coalesce($5, status), updated_at = now()
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
        [scope.tenantId, scope.companyId, id, input.name?.trim() ?? null, input.status ?? null],
      );
      const updated = await loadAccount(tx, scope, id);
      const changed = (['name', 'status'] as const).filter((k) => current[k] !== updated[k]);
      if (changed.length > 0) {
        const facts = { code: current.code, accountType: current.account_type };
        await auditStaff(
          tx,
          scope,
          'accounting.account.updated',
          { type: 'account', id },
          {
            before: { ...facts, status: current.status },
            after: { ...facts, status: updated.status, changed },
          },
        );
      }
      return { result: updated };
    },
  );
}

// ---------------------------------------------------------------------------
// Kas/bank
// ---------------------------------------------------------------------------

export interface CashBankAccount {
  readonly id: string;
  readonly code: string;
  readonly kind: 'CASH' | 'BANK';
  readonly name: string;
  readonly bankName: string | null;
  readonly accountNumber: string | null;
  /** Nama pemilik rekening untuk instruksi transfer (09 §2.8). */
  readonly accountHolder: string | null;
  /** Tampil di instruksi transfer checkout (09 §2.8). */
  readonly showForTransfer: boolean;
  readonly status: 'ACTIVE' | 'INACTIVE';
  readonly accountId: string | null;
  readonly accountCode: string | null;
  readonly pendingRequestId: string | null;
  readonly updatedAt: string;
}

interface CashBankRow {
  id: string;
  code: string;
  kind: CashBankAccount['kind'];
  name: string;
  bank_name: string | null;
  account_number: string | null;
  account_holder: string | null;
  show_for_transfer: boolean;
  status: CashBankAccount['status'];
  account_id: string | null;
  account_code: string | null;
  pending_request_id: string | null;
  updated_at: Date;
}

const CASH_BANK_SELECT = `
  SELECT cb.id, cb.code, cb.kind, cb.name, cb.bank_name, cb.account_number, cb.account_holder,
         cb.show_for_transfer, cb.status, cb.updated_at,
         m.account_id, a.code AS account_code,
         (SELECT r.id FROM account_mapping_change_requests r
           WHERE r.tenant_id = cb.tenant_id AND r.company_id = cb.company_id
             AND r.cash_bank_account_id = cb.id AND r.status = 'PENDING') AS pending_request_id
    FROM cash_bank_accounts cb
    LEFT JOIN account_mappings m
      ON m.tenant_id = cb.tenant_id AND m.company_id = cb.company_id AND m.cash_bank_account_id = cb.id
     AND m.purpose = 'BANK' AND m.valid_to IS NULL
    LEFT JOIN accounts a ON a.tenant_id = m.tenant_id AND a.company_id = m.company_id AND a.id = m.account_id`;

function toCashBank(r: CashBankRow): CashBankAccount {
  return {
    id: r.id,
    code: r.code,
    kind: r.kind,
    name: r.name,
    bankName: r.bank_name,
    accountNumber: r.account_number,
    accountHolder: r.account_holder,
    showForTransfer: r.show_for_transfer,
    status: r.status,
    accountId: r.account_id,
    accountCode: r.account_code,
    pendingRequestId: r.pending_request_id,
    updatedAt: iso(r.updated_at) as string,
  };
}

async function loadCashBank(
  tx: PoolClient,
  scope: CompanyScope,
  id: string,
): Promise<CashBankAccount> {
  const { rows } = await tx.query<CashBankRow>(
    `${CASH_BANK_SELECT} WHERE cb.tenant_id = $1 AND cb.company_id = $2 AND cb.id = $3`,
    [scope.tenantId, scope.companyId, id],
  );
  const row = rows[0];
  if (row === undefined) throw notFound(scope.correlationId, 'Kas/bank');
  return toCashBank(row);
}

export function listCashBankAccounts(
  call: DomainCall,
  input: { includeInactive?: boolean } = {},
): Promise<CashBankAccount[]> {
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const { rows } = await tx.query<CashBankRow>(
        `${CASH_BANK_SELECT}
          WHERE cb.tenant_id = $1 AND cb.company_id = $2 AND ($3::boolean OR cb.status = 'ACTIVE')
          ORDER BY cb.code`,
        [scope.tenantId, scope.companyId, input.includeInactive === true],
      );
      return rows.map(toCashBank);
    },
    (errors) => {
      if (input.includeInactive !== undefined && typeof input.includeInactive !== 'boolean') {
        errors.add('includeInactive', 'Boolean');
      }
    },
  );
}

/** Validasi akun untuk purpose + dimensi (sama untuk usulan dan persetujuan). */
async function checkMappingTarget(
  tx: PoolClient,
  scope: CompanyScope,
  key: {
    purpose: string;
    accountId: string;
    warehouseId: string | null;
    cashBankAccountId: string | null;
  },
  onApprove = false,
): Promise<void> {
  const cid = scope.correlationId;
  // Saat approve, validasi ulang yang gagal = keadaan berubah sejak usulan (07 §2.1).
  const reject = (message: string, field: Record<string, string[]>) =>
    onApprove
      ? invalidState(cid, message)
      : new AppError('VALIDATION_FAILED', message, cid, { fieldErrors: field });
  const { rows } = await tx.query<{
    is_header: boolean;
    status: string;
    account_type: string;
    is_contra: boolean;
    want_type: string;
    want_contra: boolean;
    want_control: boolean;
    required_r1a: boolean;
  }>(
    `SELECT a.is_header, a.status, a.account_type, a.is_contra,
            p.account_type AS want_type, p.is_contra AS want_contra, p.is_control AS want_control,
            p.required_r1a
       FROM accounts a, accounting_purposes() p
      WHERE a.tenant_id = $1 AND a.company_id = $2 AND a.id = $3 AND p.purpose = $4`,
    [scope.tenantId, scope.companyId, key.accountId, key.purpose],
  );
  const a = rows[0];
  if (a === undefined) throw notFound(cid, 'Akun');
  // 06 §3: purpose di luar R1a (R1b dst.) tidak dipetakan di R1a.
  if (!a.required_r1a) {
    throw reject(`Purpose ${key.purpose} belum dipakai di rilis ini`, {
      purpose: ['Belum tersedia (R1b)'],
    });
  }
  if (
    a.is_header ||
    a.status !== 'ACTIVE' ||
    a.account_type !== a.want_type ||
    a.is_contra !== a.want_contra
  ) {
    throw reject(`Purpose ${key.purpose} butuh akun detail aktif bertipe ${a.want_type}`, {
      accountId: [`Akun detail aktif ${a.want_type}${a.want_contra ? ' (kontra)' : ''}`],
    });
  }
  const { rows: clash } = await tx.query<{ purpose: string; is_control: boolean }>(
    `SELECT m.purpose, p.is_control FROM account_mappings m JOIN accounting_purposes() p ON p.purpose = m.purpose
      WHERE m.tenant_id = $1 AND m.company_id = $2 AND m.account_id = $3 AND m.valid_to IS NULL
        AND NOT (m.purpose = $4 AND m.warehouse_id IS NOT DISTINCT FROM $5::uuid
                 AND m.cash_bank_account_id IS NOT DISTINCT FROM $6::uuid)`,
    [
      scope.tenantId,
      scope.companyId,
      key.accountId,
      key.purpose,
      key.warehouseId,
      key.cashBankAccountId,
    ],
  );
  for (const c of clash) {
    if (c.is_control !== a.want_control || (a.want_control && c.purpose !== key.purpose)) {
      throw invalidState(
        cid,
        `Akun sudah dipakai purpose ${c.purpose}; control account tidak boleh dicampur`,
      );
    }
    if (key.purpose === 'BANK' && c.purpose === 'BANK') {
      throw conflict(cid, 'Akun sudah dipakai kas/bank lain');
    }
  }
}

async function insertChangeRequest(
  tx: PoolClient,
  scope: CompanyScope,
  key: {
    purpose: string;
    accountId: string;
    warehouseId: string | null;
    cashBankAccountId: string | null;
  },
  reason: string,
): Promise<string> {
  const pending = await tx.query(
    `SELECT 1 FROM account_mapping_change_requests
      WHERE tenant_id = $1 AND company_id = $2 AND status = 'PENDING' AND purpose = $3
        AND warehouse_id IS NOT DISTINCT FROM $4::uuid AND cash_bank_account_id IS NOT DISTINCT FROM $5::uuid`,
    [scope.tenantId, scope.companyId, key.purpose, key.warehouseId, key.cashBankAccountId],
  );
  if (pending.rowCount)
    throw conflict(scope.correlationId, 'Sudah ada usulan yang menunggu persetujuan');
  const id = uuidv7();
  await tx.query(
    `INSERT INTO account_mapping_change_requests (id, tenant_id, company_id, purpose, warehouse_id,
       cash_bank_account_id, account_id, reason, requested_by, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
    [
      id,
      scope.tenantId,
      scope.companyId,
      key.purpose,
      key.warehouseId,
      key.cashBankAccountId,
      key.accountId,
      reason.trim(),
      scope.userId,
    ],
  );
  await auditStaff(
    tx,
    scope,
    'accounting.mapping.proposed',
    { type: 'account_mapping_change_request', id },
    await mappingAudit(tx, scope, key, 'PENDING'),
  );
  return id;
}

/** Akun lama (versi aktif) dan akun usulan untuk snapshot audit (`16` §2.2). */
async function mappingAudit(
  tx: PoolClient,
  scope: CompanyScope,
  key: {
    readonly purpose: string;
    readonly accountId: string;
    readonly warehouseId: string | null;
    readonly cashBankAccountId: string | null;
  },
  status: string,
) {
  const { rows } = await tx.query<{ old_code: string | null; new_code: string | null }>(
    `SELECT (SELECT a.code FROM account_mappings m
               JOIN accounts a ON a.tenant_id = m.tenant_id AND a.company_id = m.company_id
                              AND a.id = m.account_id
              WHERE m.tenant_id = $1 AND m.company_id = $2 AND m.purpose = $3 AND m.valid_to IS NULL
                AND m.warehouse_id IS NOT DISTINCT FROM $4::uuid
                AND m.cash_bank_account_id IS NOT DISTINCT FROM $5::uuid) AS old_code,
            (SELECT code FROM accounts
              WHERE tenant_id = $1 AND company_id = $2 AND id = $6) AS new_code`,
    [
      scope.tenantId,
      scope.companyId,
      key.purpose,
      key.warehouseId,
      key.cashBankAccountId,
      key.accountId,
    ],
  );
  const r = rows[0] as { old_code: string | null; new_code: string | null };
  return {
    before: { accountCode: r.old_code },
    after: {
      status,
      purpose: key.purpose,
      accountCode: r.new_code,
      warehouseId: key.warehouseId,
      cashBankAccountId: key.cashBankAccountId,
    },
  };
}

const CASH_BANK_FIELDS = [
  'name',
  'bankName',
  'accountNumber',
  'accountHolder',
  'showForTransfer',
  'status',
] as const;

const last4 = (v: string | null): string | null =>
  v === null ? null : v.replace(/\D/g, '').slice(-4);

/** Snapshot kas/bank: nomor rekening 4 digit terakhir, tanpa nama pemilik (`16` §2.2). */
const cashBankAudit = (c: CashBankAccount) => ({
  code: c.code,
  kind: c.kind,
  status: c.status,
  showForTransfer: c.showForTransfer,
  accountNumberLast4: last4(c.accountNumber),
});

export interface CashBankCreateInput {
  code: string;
  kind: 'CASH' | 'BANK';
  name: string;
  bankName?: string | null;
  accountNumber?: string | null;
  accountId: string;
  reason: string;
  idempotencyKey: string;
}

/** `accounting.cashBank.create` — kas/bank + usulan mapping `BANK` (`PENDING`). */
export function createCashBankAccount(
  call: DomainCall,
  input: CashBankCreateInput,
): Promise<CashBankAccount> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'accounting.cashBank.create',
      permission: MANAGE,
      idempotencyKey,
      payload,
      mapError: mapAccountingError,
      validate: (errors) => {
        if (typeof input.code !== 'string' || !CASH_BANK_CODE_RE.test(input.code)) {
          errors.add('code', 'Huruf besar/angka/_/-, maks 32');
        }
        if (input.kind !== 'CASH' && input.kind !== 'BANK') errors.add('kind', 'CASH atau BANK');
        checkText(errors, 'name', input.name, 120, true);
        checkOptionalText(errors, 'bankName', input.bankName, 120);
        checkOptionalText(errors, 'accountNumber', input.accountNumber, 64);
        if (input.kind === 'CASH' && (input.bankName || input.accountNumber)) {
          errors.add('bankName', 'Hanya untuk BANK');
        }
        checkUuidField(errors, 'accountId', input.accountId, true);
        checkText(errors, 'reason', input.reason, 500, true);
      },
    },
    async (tx, scope) => {
      const accountId = input.accountId.toLowerCase();
      const dup = await tx.query(
        `SELECT 1 FROM cash_bank_accounts WHERE tenant_id = $1 AND company_id = $2 AND code = $3`,
        [scope.tenantId, scope.companyId, input.code],
      );
      if (dup.rowCount) throw conflict(scope.correlationId, 'Kode kas/bank sudah dipakai');
      const id = uuidv7();
      await tx.query(
        `INSERT INTO cash_bank_accounts (id, tenant_id, company_id, code, kind, name, bank_name,
                                         account_number, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id,
          scope.tenantId,
          scope.companyId,
          input.code,
          input.kind,
          input.name.trim(),
          input.bankName?.trim() || null,
          input.accountNumber?.trim() || null,
          scope.userId,
        ],
      );
      const key = { purpose: 'BANK', accountId, warehouseId: null, cashBankAccountId: id };
      await checkMappingTarget(tx, scope, key);
      await insertChangeRequest(tx, scope, key, input.reason);
      const created = await loadCashBank(tx, scope, id);
      await auditStaff(
        tx,
        scope,
        'accounting.cash_bank.created',
        { type: 'cash_bank_account', id },
        { after: cashBankAudit(created) },
      );
      return { result: created };
    },
  );
}

export interface CashBankUpdateInput {
  cashBankAccountId: string;
  name?: string;
  bankName?: string | null;
  accountNumber?: string | null;
  accountHolder?: string | null;
  showForTransfer?: boolean;
  status?: 'ACTIVE' | 'INACTIVE';
  expectedUpdatedAt: string;
  idempotencyKey: string;
}

/**
 * `accounting.cashBank.update`. Menonaktifkan rekening sekaligus mengosongkan
 * `show_for_transfer` (09 §2.8). Tanda transfer hanya untuk rekening BANK ACTIVE dengan
 * nama bank, nomor, dan nama pemilik (CHECK 0016). Perubahannya diaudit (`16` §2.2).
 */
export function updateCashBankAccount(
  call: DomainCall,
  input: CashBankUpdateInput,
): Promise<CashBankAccount> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'accounting.cashBank.update',
      permission: MANAGE,
      idempotencyKey,
      payload,
      mapError: mapAccountingError,
      validate: (errors) => {
        checkUuidField(errors, 'cashBankAccountId', input.cashBankAccountId, true);
        checkText(errors, 'name', input.name, 120, false);
        checkOptionalText(errors, 'bankName', input.bankName, 120);
        checkOptionalText(errors, 'accountNumber', input.accountNumber, 64);
        checkOptionalText(errors, 'accountHolder', input.accountHolder, 120);
        if (input.showForTransfer !== undefined && typeof input.showForTransfer !== 'boolean') {
          errors.add('showForTransfer', 'Boolean');
        }
        checkStatus(errors, input.status);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const id = input.cashBankAccountId.toLowerCase();
      const { rows } = await tx.query<{ updated_at: Date; kind: string; status: string }>(
        `SELECT updated_at, kind, status FROM cash_bank_accounts
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3 FOR UPDATE`,
        [scope.tenantId, scope.companyId, id],
      );
      const current = rows[0];
      if (current === undefined) throw notFound(cid, 'Kas/bank');
      checkVersion(cid, current.updated_at, input.expectedUpdatedAt, 'Kas/bank');
      if (current.kind === 'CASH') {
        const bankOnly = (['bankName', 'accountNumber', 'accountHolder'] as const).filter((k) =>
          Boolean(input[k]),
        );
        if (bankOnly.length > 0) {
          throw new AppError('VALIDATION_FAILED', 'Data rekening hanya untuk BANK', cid, {
            fieldErrors: Object.fromEntries(bankOnly.map((k) => [k, ['Hanya untuk BANK']])),
          });
        }
      }
      if (input.showForTransfer === true && (input.status ?? current.status) === 'INACTIVE') {
        throw new AppError('VALIDATION_FAILED', 'Rekening nonaktif tidak dapat ditampilkan', cid, {
          fieldErrors: { showForTransfer: ['Rekening nonaktif tidak dapat ditampilkan'] },
        });
      }
      const before = await loadCashBank(tx, scope, id);
      const has = (k: keyof CashBankUpdateInput) => Object.prototype.hasOwnProperty.call(input, k);
      try {
        await tx.query(
          `UPDATE cash_bank_accounts
              SET name = coalesce($4, name),
                  bank_name = CASE WHEN $5 THEN $6 ELSE bank_name END,
                  account_number = CASE WHEN $7 THEN $8 ELSE account_number END,
                  account_holder = CASE WHEN $10 THEN $11 ELSE account_holder END,
                  status = coalesce($9, status),
                  show_for_transfer = CASE
                    WHEN coalesce($9, status) = 'INACTIVE' THEN false
                    ELSE coalesce($12, show_for_transfer) END,
                  updated_at = now()
            WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
          [
            scope.tenantId,
            scope.companyId,
            id,
            input.name?.trim() ?? null,
            has('bankName'),
            input.bankName?.trim() || null,
            has('accountNumber'),
            input.accountNumber?.trim() || null,
            input.status ?? null,
            has('accountHolder'),
            input.accountHolder?.trim() || null,
            input.showForTransfer ?? null,
          ],
        );
      } catch (error) {
        if ((error as { constraint?: string }).constraint === 'cash_bank_accounts_transfer_ck') {
          throw new AppError('VALIDATION_FAILED', 'Rekening belum dapat ditampilkan', cid, {
            fieldErrors: {
              showForTransfer: ['Hanya rekening BANK aktif dengan nama bank, nomor, dan pemilik'],
            },
          });
        }
        throw error;
      }
      const after = await loadCashBank(tx, scope, id);
      const changed = CASH_BANK_FIELDS.filter((k) => before[k] !== after[k]);
      if (changed.length > 0) {
        await auditStaff(
          tx,
          scope,
          'accounting.cash_bank.updated',
          { type: 'cash_bank_account', id },
          { before: cashBankAudit(before), after: { ...cashBankAudit(after), changed } },
        );
      }
      return { result: after };
    },
  );
}

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

export interface Mapping {
  readonly id: string;
  readonly purpose: string;
  readonly warehouseId: string | null;
  readonly cashBankAccountId: string | null;
  readonly accountId: string;
  readonly accountCode: string;
  readonly accountName: string;
  readonly version: number;
  readonly validFrom: string;
  readonly validTo: string | null;
  readonly isControl: boolean;
  readonly requiredR1a: boolean;
}

export interface MappingChangeRequest {
  readonly id: string;
  readonly purpose: string;
  readonly warehouseId: string | null;
  readonly cashBankAccountId: string | null;
  readonly accountId: string;
  readonly accountCode: string;
  readonly reason: string;
  readonly status: 'PENDING' | 'APPLIED' | 'REJECTED' | 'CANCELLED';
  readonly requestedBy: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionReason: string | null;
  readonly approvalFlag: 'SELF_APPROVED' | null;
  readonly appliedMappingId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface MappingRow {
  id: string;
  purpose: string;
  warehouse_id: string | null;
  cash_bank_account_id: string | null;
  account_id: string;
  account_code: string;
  account_name: string;
  version: number;
  valid_from: Date;
  valid_to: Date | null;
  is_control: boolean;
  required_r1a: boolean;
}

interface RequestRow {
  id: string;
  purpose: string;
  warehouse_id: string | null;
  cash_bank_account_id: string | null;
  account_id: string;
  account_code: string;
  reason: string;
  status: MappingChangeRequest['status'];
  requested_by: string;
  decided_by: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
  approval_flag: 'SELF_APPROVED' | null;
  applied_mapping_id: string | null;
  created_at: Date;
  updated_at: Date;
}

function toMapping(r: MappingRow): Mapping {
  return {
    id: r.id,
    purpose: r.purpose,
    warehouseId: r.warehouse_id,
    cashBankAccountId: r.cash_bank_account_id,
    accountId: r.account_id,
    accountCode: r.account_code,
    accountName: r.account_name,
    version: r.version,
    validFrom: iso(r.valid_from) as string,
    validTo: iso(r.valid_to),
    isControl: r.is_control,
    requiredR1a: r.required_r1a,
  };
}

function toRequest(r: RequestRow): MappingChangeRequest {
  return {
    id: r.id,
    purpose: r.purpose,
    warehouseId: r.warehouse_id,
    cashBankAccountId: r.cash_bank_account_id,
    accountId: r.account_id,
    accountCode: r.account_code,
    reason: r.reason,
    status: r.status,
    requestedBy: r.requested_by,
    decidedBy: r.decided_by,
    decidedAt: iso(r.decided_at),
    decisionReason: r.decision_reason,
    approvalFlag: r.approval_flag,
    appliedMappingId: r.applied_mapping_id,
    createdAt: iso(r.created_at) as string,
    updatedAt: iso(r.updated_at) as string,
  };
}

const MAPPING_SELECT = `
  SELECT m.id, m.purpose, m.warehouse_id, m.cash_bank_account_id, m.account_id, a.code AS account_code,
         a.name AS account_name, m.version, m.valid_from, m.valid_to, p.is_control, p.required_r1a
    FROM account_mappings m
    JOIN accounts a ON a.tenant_id = m.tenant_id AND a.company_id = m.company_id AND a.id = m.account_id
    JOIN accounting_purposes() p ON p.purpose = m.purpose`;

const REQUEST_SELECT = `
  SELECT r.id, r.purpose, r.warehouse_id, r.cash_bank_account_id, r.account_id, a.code AS account_code,
         r.reason, r.status, r.requested_by, r.decided_by, r.decided_at, r.decision_reason, r.approval_flag,
         r.applied_mapping_id, r.created_at, r.updated_at
    FROM account_mapping_change_requests r
    JOIN accounts a ON a.tenant_id = r.tenant_id AND a.company_id = r.company_id AND a.id = r.account_id`;

async function loadRequest(
  tx: PoolClient,
  scope: CompanyScope,
  id: string,
): Promise<MappingChangeRequest> {
  const { rows } = await tx.query<RequestRow>(
    `${REQUEST_SELECT} WHERE r.tenant_id = $1 AND r.company_id = $2 AND r.id = $3`,
    [scope.tenantId, scope.companyId, id],
  );
  const row = rows[0];
  if (row === undefined) throw notFound(scope.correlationId, 'Usulan mapping');
  return toRequest(row);
}

export function listMappings(
  call: DomainCall,
  input: { includeHistory?: boolean } = {},
): Promise<{ mappings: Mapping[]; pendingRequests: MappingChangeRequest[] }> {
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const { rows } = await tx.query<MappingRow>(
        `${MAPPING_SELECT}
          WHERE m.tenant_id = $1 AND m.company_id = $2 AND ($3::boolean OR m.valid_to IS NULL)
          ORDER BY m.purpose, m.warehouse_id NULLS FIRST, m.cash_bank_account_id NULLS FIRST, m.version DESC`,
        [scope.tenantId, scope.companyId, input.includeHistory === true],
      );
      const { rows: req } = await tx.query<RequestRow>(
        `${REQUEST_SELECT}
          WHERE r.tenant_id = $1 AND r.company_id = $2 AND r.status = 'PENDING'
          ORDER BY r.created_at`,
        [scope.tenantId, scope.companyId],
      );
      return { mappings: rows.map(toMapping), pendingRequests: req.map(toRequest) };
    },
    (errors) => {
      if (input.includeHistory !== undefined && typeof input.includeHistory !== 'boolean') {
        errors.add('includeHistory', 'Boolean');
      }
    },
  );
}

export interface MappingProposeInput {
  purpose: string;
  accountId: string;
  warehouseId?: string | null;
  cashBankAccountId?: string | null;
  reason: string;
  idempotencyKey: string;
}

function checkKeyInput(errors: FieldErrors, input: MappingProposeInput): void {
  if (typeof input.purpose !== 'string' || !PURPOSE_SET.has(input.purpose)) {
    errors.add('purpose', 'Purpose tidak dikenal');
  }
  checkUuidField(errors, 'accountId', input.accountId, true);
  checkUuidField(errors, 'warehouseId', input.warehouseId, false);
  checkUuidField(errors, 'cashBankAccountId', input.cashBankAccountId, false);
  if (input.warehouseId && input.purpose !== 'INVENTORY')
    errors.add('warehouseId', 'Hanya untuk INVENTORY');
  if (input.purpose === 'BANK' && !input.cashBankAccountId)
    errors.add('cashBankAccountId', 'Wajib untuk BANK');
  if (input.purpose !== 'BANK' && input.cashBankAccountId)
    errors.add('cashBankAccountId', 'Hanya untuk BANK');
  checkText(errors, 'reason', input.reason, 500, true);
}

/** `accounting.mapping.propose` — usulan `PENDING`; diterapkan lewat approve. */
export function proposeMapping(
  call: DomainCall,
  input: MappingProposeInput,
): Promise<MappingChangeRequest> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'accounting.mapping.propose',
      permission: MANAGE,
      idempotencyKey,
      payload,
      mapError: mapAccountingError,
      validate: (errors) => checkKeyInput(errors, input),
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const key = {
        purpose: input.purpose,
        accountId: input.accountId.toLowerCase(),
        warehouseId: lc(input.warehouseId),
        cashBankAccountId: lc(input.cashBankAccountId),
      };
      if (key.warehouseId !== null) {
        const wh = await tx.query(
          `SELECT 1 FROM warehouses WHERE tenant_id = $1 AND company_id = $2 AND id = $3 AND warehouse_type = 'PHYSICAL'`,
          [scope.tenantId, scope.companyId, key.warehouseId],
        );
        if (!wh.rowCount) throw notFound(cid, 'Gudang');
      }
      if (key.cashBankAccountId !== null) {
        const cb = await tx.query(
          `SELECT 1 FROM cash_bank_accounts WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
          [scope.tenantId, scope.companyId, key.cashBankAccountId],
        );
        if (!cb.rowCount) throw notFound(cid, 'Kas/bank');
      }
      await checkMappingTarget(tx, scope, key);
      const id = await insertChangeRequest(tx, scope, key, input.reason);
      return { result: await loadRequest(tx, scope, id) };
    },
  );
}

interface DecideInput {
  requestId: string;
  expectedUpdatedAt: string;
  idempotencyKey: string;
}

async function lockPendingRequest(
  tx: PoolClient,
  scope: CompanyScope,
  input: DecideInput,
): Promise<{
  purpose: string;
  warehouse_id: string | null;
  cash_bank_account_id: string | null;
  account_id: string;
  requested_by: string;
}> {
  const cid = scope.correlationId;
  const { rows } = await tx.query<{
    status: string;
    updated_at: Date;
    purpose: string;
    warehouse_id: string | null;
    cash_bank_account_id: string | null;
    account_id: string;
    requested_by: string;
  }>(
    `SELECT status, updated_at, purpose, warehouse_id, cash_bank_account_id, account_id, requested_by
       FROM account_mapping_change_requests
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3 FOR UPDATE`,
    [scope.tenantId, scope.companyId, input.requestId.toLowerCase()],
  );
  const r = rows[0];
  if (r === undefined) throw notFound(cid, 'Usulan mapping');
  checkVersion(cid, r.updated_at, input.expectedUpdatedAt, 'Usulan mapping');
  if (r.status !== 'PENDING') throw invalidState(cid, 'Usulan sudah diputuskan');
  return r;
}

function checkDecide(errors: FieldErrors, input: DecideInput): void {
  checkUuidField(errors, 'requestId', input.requestId, true);
  checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
}

/** `accounting.mapping.approve` — tutup versi aktif, tulis versi baru (06 §1.3, §1.10). */
export function approveMapping(call: DomainCall, input: DecideInput): Promise<Mapping> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'accounting.mapping.approve',
      permission: MANAGE,
      idempotencyKey,
      payload,
      mapError: mapAccountingError,
      validate: (errors) => checkDecide(errors, input),
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const r = await lockPendingRequest(tx, scope, input);
      let flag: 'SELF_APPROVED' | null = null;
      if (r.requested_by === scope.userId) {
        if ((await countActivePermissionHolders(tx, scope.tenantId, scope.companyId, MANAGE)) > 1) {
          throw forbidden(cid, 'Usulan harus disetujui pengguna lain');
        }
        flag = 'SELF_APPROVED';
      }
      // Kunci eksklusif kunci mapping (review #114): posting paralel menunggu commit ini.
      await lockMappingKeyForChange(tx, scope.companyId, {
        purpose: r.purpose,
        warehouseId: r.warehouse_id,
        cashBankAccountId: r.cash_bank_account_id,
      });
      const key = {
        purpose: r.purpose,
        accountId: r.account_id,
        warehouseId: r.warehouse_id,
        cashBankAccountId: r.cash_bank_account_id,
      };
      // Akun lama dan baru dikunci sebelum waktu berlaku diambil: jurnal manual ke akun itu
      // tercatat pasti sebelum atau sesudah perubahan ini (`15` §3.1).
      await tx.query(
        `SELECT a.id FROM accounts a
          WHERE a.tenant_id = $1 AND a.company_id = $2 AND (a.id = $3 OR a.id IN (
            SELECT m.account_id FROM account_mappings m
             WHERE m.tenant_id = $1 AND m.company_id = $2 AND m.purpose = $4 AND m.valid_to IS NULL
               AND m.warehouse_id IS NOT DISTINCT FROM $5::uuid
               AND m.cash_bank_account_id IS NOT DISTINCT FROM $6::uuid))
          ORDER BY a.id FOR NO KEY UPDATE OF a`,
        [
          scope.tenantId,
          scope.companyId,
          r.account_id,
          r.purpose,
          r.warehouse_id,
          r.cash_bank_account_id,
        ],
      );
      const { rows: clock } = await tx.query<{ at: string }>(
        `SELECT clock_timestamp()::text AS at`,
      );
      const effectiveAt = (clock[0] as { at: string }).at;
      await checkMappingTarget(tx, scope, key, true);
      const snapshot = await mappingAudit(tx, scope, key, 'APPLIED');
      const { rows: closed } = await tx.query<{ version: number }>(
        `UPDATE account_mappings SET valid_to = $6::timestamptz
          WHERE tenant_id = $1 AND company_id = $2 AND purpose = $3 AND valid_to IS NULL
            AND warehouse_id IS NOT DISTINCT FROM $4::uuid AND cash_bank_account_id IS NOT DISTINCT FROM $5::uuid
          RETURNING version`,
        [
          scope.tenantId,
          scope.companyId,
          r.purpose,
          r.warehouse_id,
          r.cash_bank_account_id,
          effectiveAt,
        ],
      );
      const { rows: maxv } = await tx.query<{ v: number }>(
        `SELECT coalesce(max(version), 0)::int AS v FROM account_mappings
          WHERE tenant_id = $1 AND company_id = $2 AND purpose = $3
            AND warehouse_id IS NOT DISTINCT FROM $4::uuid AND cash_bank_account_id IS NOT DISTINCT FROM $5::uuid`,
        [scope.tenantId, scope.companyId, r.purpose, r.warehouse_id, r.cash_bank_account_id],
      );
      void closed;
      const mappingId = uuidv7();
      await tx.query(
        `INSERT INTO account_mappings (id, tenant_id, company_id, purpose, warehouse_id, cash_bank_account_id,
                                       account_id, version, created_by, valid_from)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz)`,
        [
          mappingId,
          scope.tenantId,
          scope.companyId,
          r.purpose,
          r.warehouse_id,
          r.cash_bank_account_id,
          r.account_id,
          (maxv[0]?.v ?? 0) + 1,
          scope.userId,
          effectiveAt,
        ],
      );
      await tx.query(
        `UPDATE account_mapping_change_requests
            SET status = 'APPLIED', decided_by = $4, decided_at = now(), approval_flag = $5,
                applied_mapping_id = $6, updated_at = now()
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
        [
          scope.tenantId,
          scope.companyId,
          input.requestId.toLowerCase(),
          scope.userId,
          flag,
          mappingId,
        ],
      );
      await auditStaff(
        tx,
        scope,
        'accounting.mapping.approved',
        { type: 'account_mapping_change_request', id: input.requestId.toLowerCase() },
        { ...snapshot, flags: selfApprovedFlags(flag !== null) },
      );
      const { rows } = await tx.query<MappingRow>(
        `${MAPPING_SELECT} WHERE m.tenant_id = $1 AND m.company_id = $2 AND m.id = $3`,
        [scope.tenantId, scope.companyId, mappingId],
      );
      const mapping = toMapping(rows[0] as MappingRow);
      return { result: mapping };
    },
  );
}

/** `accounting.mapping.reject` (pemegang permission, termasuk pengusul) dan `.cancel` (hanya pengusul). */
export function decideMappingRequest(
  call: DomainCall,
  decision: 'REJECTED' | 'CANCELLED',
  input: DecideInput & { reason: string },
): Promise<MappingChangeRequest> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation:
        decision === 'REJECTED' ? 'accounting.mapping.reject' : 'accounting.mapping.cancel',
      permission: MANAGE,
      idempotencyKey,
      payload,
      mapError: mapAccountingError,
      validate: (errors) => {
        checkDecide(errors, input);
        checkText(errors, 'reason', input.reason, 500, true);
      },
    },
    async (tx, scope) => {
      const r = await lockPendingRequest(tx, scope, input);
      if (decision === 'CANCELLED' && r.requested_by !== scope.userId) {
        throw forbidden(scope.correlationId, 'Hanya pengusul yang dapat membatalkan');
      }
      await tx.query(
        `UPDATE account_mapping_change_requests
            SET status = $4, decided_by = $5, decided_at = now(), decision_reason = $6, updated_at = now()
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
        [
          scope.tenantId,
          scope.companyId,
          input.requestId.toLowerCase(),
          decision,
          scope.userId,
          input.reason.trim(),
        ],
      );
      await auditStaff(
        tx,
        scope,
        decision === 'REJECTED' ? 'accounting.mapping.rejected' : 'accounting.mapping.cancelled',
        { type: 'account_mapping_change_request', id: input.requestId.toLowerCase() },
        await mappingAudit(
          tx,
          scope,
          {
            purpose: r.purpose,
            accountId: r.account_id,
            warehouseId: r.warehouse_id,
            cashBankAccountId: r.cash_bank_account_id,
          },
          decision,
        ),
      );
      return { result: await loadRequest(tx, scope, input.requestId.toLowerCase()) };
    },
  );
}

export const rejectMapping = (call: DomainCall, input: DecideInput & { reason: string }) =>
  decideMappingRequest(call, 'REJECTED', input);
export const cancelMapping = (call: DomainCall, input: DecideInput & { reason: string }) =>
  decideMappingRequest(call, 'CANCELLED', input);

// ---------------------------------------------------------------------------
// Periode
// ---------------------------------------------------------------------------

export interface Period {
  readonly id: string;
  readonly fiscalYear: number;
  readonly periodNo: number;
  readonly startDate: string;
  readonly endDate: string;
  readonly status: 'OPEN' | 'CLOSING' | 'CLOSED';
}

export function listPeriods(
  call: DomainCall,
  input: { fiscalYear?: number } = {},
): Promise<Period[]> {
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const { rows } = await tx.query<{
        id: string;
        fiscal_year: number;
        period_no: number;
        start_date: string;
        end_date: string;
        status: Period['status'];
      }>(
        `SELECT id, fiscal_year, period_no, to_char(start_date, 'YYYY-MM-DD') AS start_date,
                to_char(end_date, 'YYYY-MM-DD') AS end_date, status
           FROM accounting_periods
          WHERE tenant_id = $1 AND company_id = $2 AND ($3::int IS NULL OR fiscal_year = $3)
          ORDER BY start_date`,
        [scope.tenantId, scope.companyId, input.fiscalYear ?? null],
      );
      return rows.map((r) => ({
        id: r.id,
        fiscalYear: r.fiscal_year,
        periodNo: r.period_no,
        startDate: r.start_date,
        endDate: r.end_date,
        status: r.status,
      }));
    },
    (errors) => {
      if (
        input.fiscalYear !== undefined &&
        (!Number.isInteger(input.fiscalYear) || input.fiscalYear < 2000 || input.fiscalYear > 2999)
      ) {
        errors.add('fiscalYear', 'Tahun 2000–2999');
      }
    },
  );
}

// ---------------------------------------------------------------------------
// Kebijakan posting
// ---------------------------------------------------------------------------

export interface PolicyApproval {
  readonly policyVersionId: string;
  readonly approvalKind: ApprovalKind;
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly signerTitle: string;
  readonly buildRef: string;
  readonly checklistRef: string;
  readonly aiReviewRef: string | null;
}

export interface PolicyStatus {
  readonly activeVersion: { id: string; versionNo: number; effectiveFrom: string };
  readonly upcomingVersions: readonly { id: string; versionNo: number; effectiveFrom: string }[];
  readonly reviewStatus: 'NOT_REVIEWED' | 'ACCOUNTANT_REVIEWED';
  readonly approvals: readonly PolicyApproval[];
  readonly approved: boolean;
  readonly acceptedApprovalKinds: readonly ApprovalKind[];
  readonly missingRequirements: readonly { code: string; detail?: string }[];
}

/** Syarat sistem pengesahan (06 §4). */
async function missingRequirements(
  tx: PoolClient,
  scope: CompanyScope,
): Promise<{ code: string; detail?: string }[]> {
  const out: { code: string; detail?: string }[] = [];
  const { rows: unmapped } = await tx.query<{ purpose: string }>(
    `SELECT p.purpose FROM accounting_purposes() p
      WHERE p.required_r1a AND p.purpose <> 'BANK' AND NOT EXISTS (
        SELECT 1 FROM account_mappings m
         WHERE m.tenant_id = $1 AND m.company_id = $2 AND m.purpose = p.purpose
           AND m.warehouse_id IS NULL AND m.valid_to IS NULL)
      ORDER BY p.purpose`,
    [scope.tenantId, scope.companyId],
  );
  for (const u of unmapped) out.push({ code: 'MAPPING_MISSING', detail: u.purpose });
  const { rows: bank } = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM account_mappings m
       JOIN cash_bank_accounts cb ON cb.tenant_id = m.tenant_id AND cb.company_id = m.company_id
        AND cb.id = m.cash_bank_account_id AND cb.status = 'ACTIVE'
      WHERE m.tenant_id = $1 AND m.company_id = $2 AND m.purpose = 'BANK' AND m.valid_to IS NULL`,
    [scope.tenantId, scope.companyId],
  );
  if ((bank[0]?.n ?? 0) === 0) out.push({ code: 'MAPPING_MISSING', detail: 'BANK' });
  const { rows: pending } = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM account_mapping_change_requests
      WHERE tenant_id = $1 AND company_id = $2 AND status = 'PENDING'`,
    [scope.tenantId, scope.companyId],
  );
  if ((pending[0]?.n ?? 0) > 0)
    out.push({ code: 'MAPPING_REQUEST_PENDING', detail: String(pending[0]?.n) });
  const { rows: tpl } = await tx.query<{ code: string }>(
    `SELECT a.code FROM accounts a
      WHERE a.tenant_id = $1 AND a.company_id = $2 AND a.template_code = '1-1201' AND a.name = $3`,
    [scope.tenantId, scope.companyId, TEMPLATE_BANK_NAME],
  );
  if (tpl.length > 0) out.push({ code: 'BANK_ACCOUNT_NOT_RENAMED', detail: '1-1201' });
  return out;
}

interface ApprovalRow {
  policy_version_id: string;
  approval_kind: ApprovalKind;
  approved_by: string;
  approved_at: Date;
  signer_title: string;
  build_ref: string;
  checklist_ref: string;
  ai_review_ref: string | null;
}

function toApproval(r: ApprovalRow): PolicyApproval {
  return {
    policyVersionId: r.policy_version_id,
    approvalKind: r.approval_kind,
    approvedBy: r.approved_by,
    approvedAt: iso(r.approved_at) as string,
    signerTitle: r.signer_title,
    buildRef: r.build_ref,
    checklistRef: r.checklist_ref,
    aiReviewRef: r.ai_review_ref,
  };
}

export function getPolicyStatus(call: DomainCall): Promise<PolicyStatus> {
  return runQuery(call, READ, async (tx, scope) => {
    const active = await activePolicyVersion(tx, scope.correlationId);
    const { rows: upcoming } = await tx.query<{
      id: string;
      version_no: number;
      effective_from: Date;
    }>(
      `SELECT id, version_no, effective_from FROM posting_policy_versions
        WHERE effective_from > now() ORDER BY version_no`,
    );
    const { rows: approvals } = await tx.query<ApprovalRow>(
      `SELECT policy_version_id, approval_kind, approved_by, approved_at, signer_title, build_ref,
              checklist_ref, ai_review_ref
         FROM company_policy_approvals
        WHERE tenant_id = $1 AND company_id = $2 AND policy_version_id = ANY ($3::uuid[])
        ORDER BY approved_at`,
      [scope.tenantId, scope.companyId, [active.id, ...upcoming.map((u) => u.id)]],
    );
    const kinds = acceptedApprovalKinds();
    return {
      activeVersion: {
        id: active.id,
        versionNo: active.versionNo,
        effectiveFrom: iso(active.effectiveFrom) as string,
      },
      upcomingVersions: upcoming.map((u) => ({
        id: u.id,
        versionNo: u.version_no,
        effectiveFrom: iso(u.effective_from) as string,
      })),
      reviewStatus: active.reviewStatus,
      approvals: approvals.map(toApproval),
      approved: approvals.some(
        (a) => a.policy_version_id === active.id && kinds.includes(a.approval_kind),
      ),
      acceptedApprovalKinds: kinds,
      missingRequirements: await missingRequirements(tx, scope),
    };
  });
}

export interface PolicyApproveInput {
  policyVersionId: string;
  approvalKind: ApprovalKind;
  signerTitle: string;
  checklistRef: string;
  aiReviewRef?: string | null;
  idempotencyKey: string;
}

/** `accounting.policy.approve` — pengesahan internal (ADR-026, 06 §4); `buildRef` dari server. */
export function approvePolicy(
  call: DomainCall,
  input: PolicyApproveInput,
): Promise<PolicyApproval> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'accounting.policy.approve',
      permission: POLICY_APPROVE,
      idempotencyKey,
      payload,
      mapError: mapAccountingError,
      validate: (errors) => {
        checkUuidField(errors, 'policyVersionId', input.policyVersionId, true);
        if (input.approvalKind !== 'INTERNAL' && input.approvalKind !== 'PRE_SIGNOFF_TEST') {
          errors.add('approvalKind', 'INTERNAL atau PRE_SIGNOFF_TEST');
        } else if (!acceptedApprovalKinds().includes(input.approvalKind)) {
          errors.add('approvalKind', 'PRE_SIGNOFF_TEST tidak diizinkan di lingkungan ini');
        }
        checkText(errors, 'signerTitle', input.signerTitle, 120, true);
        checkText(errors, 'checklistRef', input.checklistRef, 200, true);
        checkOptionalText(errors, 'aiReviewRef', input.aiReviewRef, 200);
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const versionId = input.policyVersionId.toLowerCase();
      const { rows } = await tx.query<{ version_no: number; effective_from: Date }>(
        `SELECT version_no, effective_from FROM posting_policy_versions WHERE id = $1`,
        [versionId],
      );
      const v = rows[0];
      if (v === undefined) throw notFound(cid, 'Versi kebijakan');
      const active = await activePolicyVersion(tx, cid);
      if (v.version_no < active.versionNo)
        throw invalidState(cid, 'Versi kebijakan sudah tidak berlaku');
      const missing = await missingRequirements(tx, scope);
      if (missing.length > 0) {
        throw invalidState(cid, 'Syarat pengesahan belum terpenuhi', {
          missingRequirements: missing,
        });
      }
      const dup = await tx.query(
        `SELECT 1 FROM company_policy_approvals
          WHERE tenant_id = $1 AND company_id = $2 AND policy_version_id = $3 AND approval_kind = $4`,
        [scope.tenantId, scope.companyId, versionId, input.approvalKind],
      );
      if (dup.rowCount) throw conflict(cid, 'Pengesahan jenis ini sudah dicatat untuk versi ini');
      const { rows: ins } = await tx.query<ApprovalRow>(
        `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id, approval_kind,
           approved_by, signer_title, build_ref, checklist_ref, ai_review_ref, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $6)
         RETURNING policy_version_id, approval_kind, approved_by, approved_at, signer_title, build_ref,
                   checklist_ref, ai_review_ref`,
        [
          uuidv7(),
          scope.tenantId,
          scope.companyId,
          versionId,
          input.approvalKind,
          scope.userId,
          input.signerTitle.trim(),
          `${SOLVA_VERSION}+${SOLVA_RELEASE}`,
          input.checklistRef.trim(),
          input.aiReviewRef?.trim() || null,
        ],
      );
      const approval = toApproval(ins[0] as ApprovalRow);
      await auditStaff(
        tx,
        scope,
        'accounting.policy.approved',
        { type: 'posting_policy_version', id: versionId },
        { after: { versionNo: v.version_no, approvalKind: input.approvalKind } },
      );
      return { result: approval };
    },
  );
}

// ---------------------------------------------------------------------------
// Jurnal (baca)
// ---------------------------------------------------------------------------

export interface JournalSummary {
  readonly id: string;
  readonly journalNumber: string | null;
  readonly entryType: 'SYSTEM' | 'MANUAL';
  readonly status: string;
  readonly documentDate: string;
  readonly postedAt: string | null;
  readonly description: string;
  readonly sourceType: string | null;
  readonly sourceId: string | null;
  readonly postingPurpose: string | null;
  readonly reversalOfEntryId: string | null;
  readonly reversedByEntryId: string | null;
  readonly totalDebit: string;
  readonly periodStart: string | null;
  readonly accountingDate: string | null;
  readonly createdBy: string;
  readonly updatedAt: string;
  readonly submittedBy: string | null;
  readonly submittedAt: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionReason: string | null;
  readonly approvalFlag: string | null;
}

export interface JournalLine {
  readonly lineNo: number;
  readonly accountId: string;
  readonly accountCode: string;
  readonly accountName: string;
  readonly debit: string;
  readonly credit: string;
  readonly description: string | null;
  readonly warehouseId: string | null;
  readonly cashBankAccountId: string | null;
  readonly postingPurpose: string | null;
}

export interface JournalEntry extends JournalSummary {
  readonly policyVersionId: string | null;
  readonly lines: readonly JournalLine[];
}

interface SummaryRow {
  id: string;
  journal_number: string | null;
  entry_type: JournalSummary['entryType'];
  status: string;
  document_date: string;
  posted_at: Date | null;
  description: string;
  source_type: string | null;
  source_id: string | null;
  posting_purpose: string | null;
  reversal_of_entry_id: string | null;
  reversed_by_entry_id: string | null;
  total_debit: string;
  period_start: string | null;
  created_at: Date;
  accounting_date: string | null;
  created_by: string;
  updated_at: Date;
  submitted_by: string | null;
  submitted_at: Date | null;
  decided_by: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
  approval_flag: string | null;
}

const SUMMARY_SELECT = `
  SELECT e.id, e.journal_number, e.entry_type, e.status, to_char(e.document_date, 'YYYY-MM-DD') AS document_date,
         e.posted_at, e.description, e.source_type, e.source_id, e.posting_purpose, e.reversal_of_entry_id,
         (SELECT r.id FROM journal_entries r
           WHERE r.tenant_id = e.tenant_id AND r.company_id = e.company_id AND r.reversal_of_entry_id = e.id
             AND r.status NOT IN ('REJECTED', 'CANCELLED'))
           AS reversed_by_entry_id,
         (SELECT coalesce(sum(l.debit), 0)::text FROM journal_lines l
           WHERE l.tenant_id = e.tenant_id AND l.company_id = e.company_id AND l.journal_entry_id = e.id)
           AS total_debit,
         (SELECT to_char(p.start_date, 'YYYY-MM-DD') FROM accounting_periods p
           WHERE p.tenant_id = e.tenant_id AND p.company_id = e.company_id AND p.id = e.effective_period_id)
           AS period_start,
         e.created_at, to_char(e.accounting_date, 'YYYY-MM-DD') AS accounting_date, e.created_by,
         e.updated_at, e.submitted_by, e.submitted_at, e.decided_by, e.decided_at, e.decision_reason,
         e.approval_flag
    FROM journal_entries e`;

function toSummary(r: SummaryRow): JournalSummary {
  return {
    id: r.id,
    journalNumber: r.journal_number,
    entryType: r.entry_type,
    status: r.status,
    documentDate: r.document_date,
    postedAt: iso(r.posted_at),
    description: r.description,
    sourceType: r.source_type,
    sourceId: r.source_id,
    postingPurpose: r.posting_purpose,
    reversalOfEntryId: r.reversal_of_entry_id,
    reversedByEntryId: r.reversed_by_entry_id,
    totalDebit: r.total_debit,
    periodStart: r.period_start,
    accountingDate: r.accounting_date,
    createdBy: r.created_by,
    updatedAt: iso(r.updated_at) as string,
    submittedBy: r.submitted_by,
    submittedAt: iso(r.submitted_at),
    decidedBy: r.decided_by,
    decidedAt: iso(r.decided_at),
    decisionReason: r.decision_reason,
    approvalFlag: r.approval_flag,
  };
}

const JOURNAL_STATUSES = ['DRAFT', 'PENDING_APPROVAL', 'POSTED', 'REJECTED', 'CANCELLED'];

export interface JournalListInput {
  entryType?: 'SYSTEM' | 'MANUAL';
  status?: string;
  createdBy?: 'me';
  sourceType?: string;
  from?: string;
  to?: string;
  cursor?: string;
  limit?: number;
}

/**
 * `accounting.journal.list` — terbaru dulu. Keyset `id` (uuidv7, urut waktu); cursor waktu
 * milidetik melompati jurnal satu transaksi (review #115 B2). Cursor base64url.
 */
export function listJournals(
  call: DomainCall,
  input: JournalListInput = {},
): Promise<{ items: JournalSummary[]; nextCursor: string | null }> {
  let cursor: string[] | null = null;
  let limit = 50;
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const { rows } = await tx.query<SummaryRow>(
        `${SUMMARY_SELECT}
          WHERE e.tenant_id = $1 AND e.company_id = $2
            AND ($3::text IS NULL OR e.entry_type = $3)
            AND ($4::text IS NULL OR e.source_type = $4)
            AND ($5::date IS NULL OR e.document_date >= $5::date)
            AND ($6::date IS NULL OR e.document_date <= $6::date)
            AND ($7::uuid IS NULL OR e.id < $7::uuid)
            AND ($9::text IS NULL OR e.status = $9)
            AND ($10::uuid IS NULL OR e.created_by = $10::uuid)
          ORDER BY e.id DESC
          LIMIT $8`,
        [
          scope.tenantId,
          scope.companyId,
          input.entryType ?? null,
          input.sourceType ?? null,
          input.from ?? null,
          input.to ?? null,
          cursor?.[0] ?? null,
          limit + 1,
          input.status ?? null,
          input.createdBy === 'me' ? scope.userId : null,
        ],
      );
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page.map(toSummary),
        nextCursor: rows.length > limit && last !== undefined ? encodeCursor([last.id]) : null,
      };
    },
    (errors) => {
      if (
        input.entryType !== undefined &&
        input.entryType !== 'SYSTEM' &&
        input.entryType !== 'MANUAL'
      ) {
        errors.add('entryType', 'SYSTEM atau MANUAL');
      }
      if (
        input.sourceType !== undefined &&
        (typeof input.sourceType !== 'string' || input.sourceType.length > 64)
      ) {
        errors.add('sourceType', 'Maks 64 karakter');
      }
      for (const f of ['from', 'to'] as const) {
        const v = input[f];
        if (
          v !== undefined &&
          (typeof v !== 'string' || !DATE_RE.test(v) || Number.isNaN(Date.parse(v)))
        ) {
          errors.add(f, 'YYYY-MM-DD');
        }
      }
      if (input.status !== undefined && !JOURNAL_STATUSES.includes(input.status)) {
        errors.add('status', JOURNAL_STATUSES.join('/'));
      }
      if (input.createdBy !== undefined && input.createdBy !== 'me')
        errors.add('createdBy', "'me'");
      limit = limitOf(errors, input.limit);
      cursor = decodeCursor(errors, input.cursor, 1);
      if (cursor !== null && !UUID_RE.test(cursor[0] as string)) {
        errors.add('cursor', 'Cursor tidak sah');
        cursor = null;
      }
    },
  );
}

/** Header + baris + akun dalam transaksi yang sudah terbuka (dipakai juga oleh jurnal manual). */
export async function getJournalIn(
  tx: PoolClient,
  scope: CompanyScope,
  journalEntryId: string,
): Promise<JournalEntry> {
  const id = journalEntryId.toLowerCase();
  const { rows } = await tx.query<SummaryRow & { policy_version_id: string | null }>(
    `SELECT s.*, e.policy_version_id FROM (${SUMMARY_SELECT}
         WHERE e.tenant_id = $1 AND e.company_id = $2 AND e.id = $3) s
         JOIN journal_entries e ON e.id = s.id`,
    [scope.tenantId, scope.companyId, id],
  );
  const head = rows[0];
  if (head === undefined) throw notFound(scope.correlationId, 'Jurnal');
  const { rows: lines } = await tx.query<{
    line_no: number;
    account_id: string;
    account_code: string;
    account_name: string;
    debit: string;
    credit: string;
    description: string | null;
    warehouse_id: string | null;
    cash_bank_account_id: string | null;
    posting_purpose_line: string | null;
  }>(
    `SELECT l.line_no, l.account_id, a.code AS account_code, a.name AS account_name,
              l.debit::text, l.credit::text, l.description, l.warehouse_id, l.cash_bank_account_id,
              l.posting_purpose_line
         FROM journal_lines l
         JOIN accounts a ON a.tenant_id = l.tenant_id AND a.company_id = l.company_id AND a.id = l.account_id
        WHERE l.tenant_id = $1 AND l.company_id = $2 AND l.journal_entry_id = $3
        ORDER BY l.line_no`,
    [scope.tenantId, scope.companyId, id],
  );
  return {
    ...toSummary(head),
    policyVersionId: head.policy_version_id,
    lines: lines.map((l) => ({
      lineNo: l.line_no,
      accountId: l.account_id,
      accountCode: l.account_code,
      accountName: l.account_name,
      debit: l.debit,
      credit: l.credit,
      description: l.description,
      warehouseId: l.warehouse_id,
      cashBankAccountId: l.cash_bank_account_id,
      postingPurpose: l.posting_purpose_line,
    })),
  };
}

/** `accounting.journal.get` — header + baris + akun. */
export function getJournal(
  call: DomainCall,
  input: { journalEntryId: string },
): Promise<JournalEntry> {
  return runQuery(
    call,
    READ,
    (tx, scope) => getJournalIn(tx, scope, input.journalEntryId),
    (errors) => checkUuidField(errors, 'journalEntryId', input.journalEntryId, true),
  );
}

// ---------------------------------------------------------------------------
// Rekening transfer untuk instruksi bayar checkout (kontrak R1a `09` §4.3)
// ---------------------------------------------------------------------------

export interface TransferAccount {
  readonly bankName: string;
  readonly accountNumber: string;
  readonly accountHolder: string;
}

/**
 * Rekening `show_for_transfer` company konteks (RLS). Dipanggil dari transaksi checkout
 * berkonteks storefront; tanpa aktor dan tanpa permission (data publik untuk pembeli).
 */
export async function listTransferAccounts(tx: PoolClient): Promise<TransferAccount[]> {
  const { rows } = await tx.query<{
    bank_name: string;
    account_number: string;
    account_holder: string;
  }>(
    `SELECT bank_name, account_number, account_holder FROM cash_bank_accounts
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND show_for_transfer AND status = 'ACTIVE' AND kind = 'BANK'
      ORDER BY code`,
  );
  return rows.map((r) => ({
    bankName: r.bank_name,
    accountNumber: r.account_number,
    accountHolder: r.account_holder,
  }));
}

/** Rekening kas/bank company konteks (untuk receipt pembayaran, kontrak R1a `10` §2.3). */
export async function getCashBankAccount(
  tx: PoolClient,
  id: string,
): Promise<{ id: string; kind: string; status: string; name: string } | null> {
  const { rows } = await tx.query<{ id: string; kind: string; status: string; name: string }>(
    `SELECT id, kind, status, name FROM cash_bank_accounts
      WHERE id = $1 AND company_id = nullif(current_setting('app.company_id', true), '')::uuid`,
    [id],
  );
  return rows[0] ?? null;
}

export interface ReceiptBankAccount {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly bankName: string | null;
  /** Hanya 4 digit terakhir (form receipt tidak butuh nomor lengkap). */
  readonly accountNumberLast4: string | null;
}

/** Rekening tujuan receipt (kontrak `10` §2.3): BANK aktif company, untuk form receipt S5a. */
export async function listReceiptBankAccounts(tx: PoolClient): Promise<ReceiptBankAccount[]> {
  const { rows } = await tx.query<{
    id: string;
    code: string;
    name: string;
    bank_name: string | null;
    account_number: string | null;
  }>(
    `SELECT id, code, name, bank_name, account_number FROM cash_bank_accounts
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND kind = 'BANK' AND status = 'ACTIVE'
      ORDER BY code`,
  );
  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    name: r.name,
    bankName: r.bank_name,
    // Nomor ≤ 4 digit tidak dipotong apa pun: tidak dikirim.
    accountNumberLast4:
      r.account_number === null || r.account_number.length <= 4 ? null : r.account_number.slice(-4),
  }));
}
