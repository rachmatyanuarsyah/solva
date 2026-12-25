/**
 * Supplier — kontrak R1a `13` §2.1, §4 (FR-098, DEC-R1A-69). Nomor rekening hanya keluar di
 * `getSupplier` untuk pemegang `purchasing.payment.record`; tidak pernah ditulis ke audit,
 * outbox, atau `idempotency_records`.
 */
import type { PoolClient } from 'pg';
import { uuidv7 } from '@solva/shared';
import {
  FieldErrors,
  NEXT_VERSION,
  checkInstant,
  checkUuid,
  requireCompanyScope,
  requirePermission,
  runMutation,
  runQuery,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import { withResolvedContext } from '../context/resolve.js';
import { notFound, pageArgs } from '../inventory/doc-common.js';
import type { Page } from '../inventory/doc-common.js';
import {
  BILL_MANAGE,
  PAYMENT_RECORD,
  PO_MANAGE,
  READ,
  assertFresh,
  audit,
  checkText,
  companyWide,
  mapPurchasingError,
  requireAnyPermission,
} from './common.js';

export const SUPPLIER_TYPES = ['GOODS', 'COURIER'] as const;
export type SupplierType = (typeof SUPPLIER_TYPES)[number];
export const SUPPLIER_STATUSES = ['ACTIVE', 'INACTIVE'] as const;
export type SupplierStatus = (typeof SUPPLIER_STATUSES)[number];

export interface SupplierSummary {
  readonly id: string;
  readonly supplierType: SupplierType;
  readonly name: string;
  readonly contactName: string | null;
  readonly phone: string | null;
  readonly paymentTermDays: number;
  readonly status: SupplierStatus;
}

export interface SupplierBankAccount {
  readonly bankName: string;
  readonly accountNumberLast4: string;
  /** Hanya untuk pemegang `purchasing.payment.record`. */
  readonly accountNumber?: string;
  readonly accountHolder?: string;
}

export interface Supplier extends SupplierSummary {
  readonly email: string | null;
  readonly address: string | null;
  readonly taxId: string | null;
  readonly bankAccount: SupplierBankAccount | null;
  readonly updatedAt: string;
}

interface SupplierRow {
  id: string;
  supplier_type: SupplierType;
  name: string;
  contact_name: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  tax_id: string | null;
  payment_term_days: number;
  status: SupplierStatus;
  updated_at: Date;
}

const COLUMNS = `id, supplier_type, name, contact_name, phone, email, address, tax_id,
  payment_term_days, status, updated_at`;

const summary = (r: SupplierRow): SupplierSummary => ({
  id: r.id,
  supplierType: r.supplier_type,
  name: r.name,
  contactName: r.contact_name,
  phone: r.phone,
  paymentTermDays: r.payment_term_days,
  status: r.status,
});

async function readSupplier(
  tx: PoolClient,
  scope: CompanyScope,
  id: string,
  lock: boolean,
): Promise<SupplierRow> {
  const { rows } = await tx.query<SupplierRow>(
    `SELECT ${COLUMNS} FROM suppliers
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3${lock ? ' FOR UPDATE' : ''}`,
    [scope.tenantId, scope.companyId, id.toLowerCase()],
  );
  if (rows[0] === undefined) throw notFound(scope.correlationId, 'Supplier');
  return rows[0];
}

/** Supplier aktif bertipe ini, dikunci `FOR SHARE` selama dokumennya ditulis (`13` §3.2, §6.1). */
export async function requireActiveSupplier(
  tx: PoolClient,
  scope: CompanyScope,
  supplierId: string,
  type: SupplierType,
): Promise<{ readonly paymentTermDays: number }> {
  const { rows } = await tx.query<{ status: string; payment_term_days: number }>(
    `SELECT status, payment_term_days FROM suppliers
      WHERE tenant_id = $1 AND company_id = $2 AND id = $3 AND supplier_type = $4 FOR SHARE`,
    [scope.tenantId, scope.companyId, supplierId, type],
  );
  const errors = new FieldErrors();
  if (rows[0] === undefined)
    errors.add(
      'supplierId',
      type === 'GOODS' ? 'Supplier barang tidak ditemukan' : 'Kurir tidak ditemukan',
    );
  else if (rows[0].status !== 'ACTIVE') errors.add('supplierId', 'Supplier tidak aktif');
  errors.throwIfAny(scope.correlationId);
  return { paymentTermDays: rows[0]?.payment_term_days ?? 0 };
}

/** Versi rekening terbaru supplier; disimpan di pembayaran (`13` §2.2). */
export async function latestSupplierBankAccountId(
  tx: PoolClient,
  scope: CompanyScope,
  supplierId: string,
): Promise<string | null> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM supplier_bank_accounts
      WHERE tenant_id = $1 AND company_id = $2 AND supplier_id = $3 ORDER BY version DESC LIMIT 1`,
    [scope.tenantId, scope.companyId, supplierId],
  );
  return rows[0]?.id ?? null;
}

export async function supplierNames(
  tx: PoolClient,
  scope: CompanyScope,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const { rows } = await tx.query<{ id: string; name: string }>(
    `SELECT id, name FROM suppliers
      WHERE tenant_id = $1 AND company_id = $2 AND id = ANY($3::uuid[])`,
    [scope.tenantId, scope.companyId, [...new Set(ids)]],
  );
  return new Map(rows.map((r) => [r.id, r.name]));
}

export interface SupplierListInput {
  readonly supplierType?: unknown;
  readonly status?: unknown;
  readonly search?: unknown;
  readonly cursor?: unknown;
  readonly limit?: unknown;
}

/** `purchasing.supplier.list` — terbaru dulu. */
export function listSuppliers(
  call: DomainCall,
  input: SupplierListInput = {},
): Promise<Page<SupplierSummary>> {
  let page = { cursor: null as string | null, limit: 50 };
  let search: string | null = null;
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const { rows } = await tx.query<SupplierRow>(
        `SELECT ${COLUMNS} FROM suppliers
          WHERE tenant_id = $1 AND company_id = $2
            AND ($3::text IS NULL OR supplier_type = $3) AND ($4::text IS NULL OR status = $4)
            AND ($5::text IS NULL OR name ILIKE $5) AND ($6::uuid IS NULL OR id < $6)
          ORDER BY id DESC LIMIT $7`,
        [
          scope.tenantId,
          scope.companyId,
          input.supplierType ?? null,
          input.status ?? null,
          search === null ? null : `%${search.replace(/[\\%_]/g, '\\$&')}%`,
          page.cursor,
          page.limit + 1,
        ],
      );
      const items = rows.slice(0, page.limit).map(summary);
      return {
        items,
        nextCursor: rows.length > page.limit ? (items.at(-1)?.id ?? null) : null,
      };
    },
    (errors) => {
      page = pageArgs(errors, input);
      search = checkText(errors, 'search', input.search, { max: 60 });
      checkEnum(errors, 'supplierType', input.supplierType, SUPPLIER_TYPES, true);
      checkEnum(errors, 'status', input.status, SUPPLIER_STATUSES, true);
    },
  );
}

function checkEnum(
  errors: FieldErrors,
  field: string,
  value: unknown,
  allowed: readonly string[],
  optional: boolean,
): void {
  if (optional && (value === undefined || value === null)) return;
  if (typeof value !== 'string' || !allowed.includes(value))
    errors.add(field, `Salah satu dari ${allowed.join(', ')}`);
}

/** `purchasing.supplier.get`. */
export function getSupplier(
  call: DomainCall,
  input: { readonly supplierId?: unknown },
): Promise<Supplier> {
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const r = await readSupplier(tx, scope, input.supplierId as string, false);
      const { rows } = await tx.query<{
        bank_name: string;
        account_number: string;
        account_holder: string;
      }>(
        `SELECT bank_name, account_number, account_holder FROM supplier_bank_accounts
          WHERE tenant_id = $1 AND company_id = $2 AND supplier_id = $3
          ORDER BY version DESC LIMIT 1`,
        [scope.tenantId, scope.companyId, r.id],
      );
      const bank = rows[0];
      return {
        ...summary(r),
        email: r.email,
        address: r.address,
        taxId: r.tax_id,
        bankAccount:
          bank === undefined
            ? null
            : {
                bankName: bank.bank_name,
                accountNumberLast4: bank.account_number.slice(-4),
                ...(companyWide(call.ctx, PAYMENT_RECORD)
                  ? { accountNumber: bank.account_number, accountHolder: bank.account_holder }
                  : {}),
              },
        updatedAt: r.updated_at.toISOString(),
      };
    },
    (errors) => checkUuid(errors, 'supplierId', input.supplierId),
  );
}

export interface SupplierFields {
  readonly name: string;
  readonly contactName?: string | null;
  readonly phone?: string | null;
  readonly email?: string | null;
  readonly address?: string | null;
  readonly taxId?: string | null;
  readonly paymentTermDays?: number;
}

export interface SupplierWriteResult {
  readonly supplierId: string;
  readonly updatedAt: string;
}

function normalize(errors: FieldErrors, f: SupplierFields) {
  const email = checkText(errors, 'email', f.email, { min: 3, max: 254 });
  if (email !== null && !/^[^\s@]+@[^\s@]+$/.test(email)) errors.add('email', 'Email tidak sah');
  const term = f.paymentTermDays ?? 0;
  if (!Number.isInteger(term) || term < 0 || term > 365)
    errors.add('paymentTermDays', 'Bilangan bulat 0–365');
  return {
    name: checkText(errors, 'name', f.name, { min: 2, max: 120, required: true }),
    contactName: checkText(errors, 'contactName', f.contactName, { max: 120 }),
    phone: checkText(errors, 'phone', f.phone, { min: 3, max: 30 }),
    email,
    address: checkText(errors, 'address', f.address, { max: 500 }),
    taxId: checkText(errors, 'taxId', f.taxId, { max: 32 }),
    term,
  };
}

const supplierManager = (call: DomainCall) => (_tx: PoolClient, scope: CompanyScope) => {
  requireAnyPermission(call.ctx, [PO_MANAGE, BILL_MANAGE], scope.correlationId);
  return Promise.resolve();
};

export interface CreateSupplierInput extends SupplierFields {
  readonly supplierType: SupplierType;
  readonly idempotencyKey: string;
}

/** `purchasing.supplier.create`. */
export function createSupplier(
  call: DomainCall,
  input: CreateSupplierInput,
): Promise<SupplierWriteResult> {
  const { idempotencyKey, ...payload } = input;
  let f = {} as ReturnType<typeof normalize>;
  return runMutation(
    call,
    {
      operation: 'purchasing.supplier.create',
      permission: null,
      authorize: supplierManager(call),
      idempotencyKey,
      payload,
      mapError: mapPurchasingError,
      validate: (errors) => {
        checkEnum(errors, 'supplierType', input.supplierType, SUPPLIER_TYPES, false);
        f = normalize(errors, input);
      },
    },
    async (tx, scope) => {
      const id = uuidv7();
      const { rows } = await tx.query<{ updated_at: Date }>(
        `INSERT INTO suppliers (id, tenant_id, company_id, supplier_type, name, contact_name, phone,
            email, address, tax_id, payment_term_days, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING updated_at`,
        [
          id,
          scope.tenantId,
          scope.companyId,
          input.supplierType,
          f.name,
          f.contactName,
          f.phone,
          f.email,
          f.address,
          f.taxId,
          f.term,
          scope.userId,
        ],
      );
      await audit(tx, scope, 'supplier.created', { type: 'supplier', id }, null, {
        supplierType: input.supplierType,
        status: 'ACTIVE',
      });
      return {
        result: {
          supplierId: id,
          updatedAt: (rows[0] as { updated_at: Date }).updated_at.toISOString(),
        },
      };
    },
  );
}

export interface UpdateSupplierInput extends SupplierFields {
  readonly supplierId: string;
  readonly status: SupplierStatus;
  readonly expectedUpdatedAt: string;
  readonly idempotencyKey: string;
}

/** `purchasing.supplier.update` — mengganti seluruh isi; tipe tidak dapat diubah. */
export function updateSupplier(
  call: DomainCall,
  input: UpdateSupplierInput,
): Promise<SupplierWriteResult> {
  const { idempotencyKey, ...payload } = input;
  let f = {} as ReturnType<typeof normalize>;
  return runMutation(
    call,
    {
      operation: 'purchasing.supplier.update',
      permission: null,
      authorize: supplierManager(call),
      idempotencyKey,
      payload,
      mapError: mapPurchasingError,
      validate: (errors) => {
        checkUuid(errors, 'supplierId', input.supplierId);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
        checkEnum(errors, 'status', input.status, SUPPLIER_STATUSES, false);
        f = normalize(errors, input);
      },
    },
    async (tx, scope) => {
      const r = await readSupplier(tx, scope, input.supplierId, true);
      assertFresh(r.updated_at, input.expectedUpdatedAt, 'STALE_SUPPLIER', scope.correlationId);
      const { rows } = await tx.query<{ updated_at: Date }>(
        `UPDATE suppliers SET name = $4, contact_name = $5, phone = $6, email = $7, address = $8,
            tax_id = $9, payment_term_days = $10, status = $11, updated_at = ${NEXT_VERSION}
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3 RETURNING updated_at`,
        [
          scope.tenantId,
          scope.companyId,
          r.id,
          f.name,
          f.contactName,
          f.phone,
          f.email,
          f.address,
          f.taxId,
          f.term,
          input.status,
        ],
      );
      await audit(
        tx,
        scope,
        'supplier.updated',
        { type: 'supplier', id: r.id },
        { status: r.status, paymentTermDays: r.payment_term_days },
        { status: input.status, paymentTermDays: f.term },
      );
      return {
        result: {
          supplierId: r.id,
          updatedAt: (rows[0] as { updated_at: Date }).updated_at.toISOString(),
        },
      };
    },
  );
}

export interface SetSupplierBankAccountInput {
  readonly supplierId: string;
  readonly bankName: string;
  readonly accountNumber: string;
  readonly accountHolder: string;
  readonly expectedUpdatedAt: string;
}

/**
 * `purchasing.supplier.setBankAccount`. Tanpa `idempotencyKey`: hash payload membuat nomor
 * rekening dapat ditebak (DEF-R1A-114). `expectedUpdatedAt` di bawah lock mencegah versi ganda.
 */
export async function setSupplierBankAccount(
  call: DomainCall,
  input: SetSupplierBankAccountInput,
): Promise<SupplierWriteResult & { readonly accountNumberLast4: string }> {
  const scope = requireCompanyScope(call.ctx);
  requirePermission(call.ctx, PAYMENT_RECORD);
  const errors = new FieldErrors();
  checkUuid(errors, 'supplierId', input.supplierId);
  checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
  const bank = checkText(errors, 'bankName', input.bankName, { min: 2, max: 60, required: true });
  const holder = checkText(errors, 'accountHolder', input.accountHolder, {
    min: 2,
    max: 120,
    required: true,
  });
  const number =
    typeof input.accountNumber === 'string' ? input.accountNumber.replace(/[ .-]/g, '') : '';
  if (!/^[0-9]{5,34}$/.test(number)) errors.add('accountNumber', '5–34 angka');
  errors.throwIfAny(scope.correlationId);
  try {
    return await withResolvedContext(call.pool, call.ctx, async (tx) => {
      await tx.query(`SET LOCAL lock_timeout = '5s'`);
      const r = await readSupplier(tx, scope, input.supplierId, true);
      assertFresh(r.updated_at, input.expectedUpdatedAt, 'STALE_SUPPLIER', scope.correlationId);
      const id = uuidv7();
      const { rows: v } = await tx.query<{ version: number }>(
        `INSERT INTO supplier_bank_accounts (id, tenant_id, company_id, supplier_id, version,
            bank_name, account_number, account_holder, set_by)
         SELECT $1, $2, $3, $4, coalesce(max(version), 0) + 1, $5, $6, $7, $8
           FROM supplier_bank_accounts
          WHERE tenant_id = $2 AND company_id = $3 AND supplier_id = $4
         RETURNING version`,
        [id, scope.tenantId, scope.companyId, r.id, bank, number, holder, scope.userId],
      );
      const { rows } = await tx.query<{ updated_at: Date }>(
        `UPDATE suppliers SET updated_at = ${NEXT_VERSION}
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3 RETURNING updated_at`,
        [scope.tenantId, scope.companyId, r.id],
      );
      await audit(tx, scope, 'supplier.bank_account_set', { type: 'supplier', id: r.id }, null, {
        bankAccountId: id,
        version: (v[0] as { version: number }).version,
      });
      return {
        supplierId: r.id,
        accountNumberLast4: number.slice(-4),
        updatedAt: (rows[0] as { updated_at: Date }).updated_at.toISOString(),
      };
    });
  } catch (error) {
    return mapPurchasingError(error, scope.correlationId);
  }
}
