/**
 * Metode kirim per storefront — modul Fulfillment, kontrak R1a `09` §2.3, §3.2 (DEC-R1A-19).
 *
 * R1a: `PICKUP` (ambil sendiri, tanpa ongkir) dan `FLAT_RATE` (tarif per order). Perubahan
 * tarif tidak mengubah order lama: order menyimpan snapshot metode + tarif (09 §2.4).
 */
import type { PoolClient } from 'pg';
import { AppError, isMoneyAmount, isUuid, toScaledInteger, uuidv7 } from '@solva/shared';
import { auditStaff } from '../audit/audit.js';
import {
  FieldErrors,
  checkInstant,
  checkUuid,
  iso,
  runMutation,
  runQuery,
  type CompanyScope,
  type DomainCall,
} from '../catalog/mutation.js';
import { listCompanyStorefrontIds, listCompanyStorefronts } from '../storefront/sites.js';

export type ShippingMethodType = 'PICKUP' | 'FLAT_RATE';

/** Ongkir tampil di HTML halaman produk yang di-cache (seo.md 15.4). */
const changedEvent = (id: string, storefrontId: string) => ({
  eventName: 'shipping_method.changed',
  aggregateType: 'shipping_method',
  aggregateId: id,
  payload: { storefrontId },
});

export interface ShippingMethod {
  readonly id: string;
  readonly storefrontId: string;
  readonly code: string;
  readonly name: string;
  readonly methodType: ShippingMethodType;
  /** String desimal; `null` untuk PICKUP. */
  readonly flatFee: string | null;
  readonly pickupNote: string | null;
  readonly status: 'ACTIVE' | 'INACTIVE';
  readonly sortOrder: number;
  readonly updatedAt: string;
}

/** Metode untuk checkout storefront (tanpa field admin). */
export interface CheckoutShippingMethod {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly methodType: ShippingMethodType;
  /** Ongkir (string desimal); `0.0000` untuk PICKUP. */
  readonly fee: string;
  readonly pickupNote: string | null;
  /** FLAT_RATE wajib alamat (09 §4.1). */
  readonly requiresAddress: boolean;
}

const READ = 'storefront.read';
const MANAGE = 'storefront.manage';
const CODE_RE = /^[A-Z0-9][A-Z0-9_-]{0,31}$/;
const MAX_SORT = 9999;

interface Row {
  id: string;
  storefront_id: string;
  code: string;
  name: string;
  method_type: ShippingMethodType;
  flat_fee: string | null;
  pickup_note: string | null;
  status: 'ACTIVE' | 'INACTIVE';
  sort_order: number;
  updated_at: Date;
}

const COLUMNS = `id, storefront_id, code, name, method_type, flat_fee, pickup_note, status,
  sort_order, updated_at`;

function toMethod(r: Row): ShippingMethod {
  return {
    id: r.id,
    storefrontId: r.storefront_id,
    code: r.code,
    name: r.name,
    methodType: r.method_type,
    flatFee: r.flat_fee,
    pickupNote: r.pickup_note,
    status: r.status,
    sortOrder: r.sort_order,
    updatedAt: iso(r.updated_at) as string,
  };
}

function toCheckout(r: Row): CheckoutShippingMethod {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    methodType: r.method_type,
    fee: r.method_type === 'FLAT_RATE' ? (r.flat_fee as string) : '0.0000',
    pickupNote: r.pickup_note,
    requiresAddress: r.method_type === 'FLAT_RATE',
  };
}

// ---------------------------------------------------------------------------
// Fungsi publik untuk checkout (dipanggil dari transaksi berkonteks storefront)
// ---------------------------------------------------------------------------

export async function listCheckoutShippingMethods(
  tx: PoolClient,
  storefrontId: string,
): Promise<CheckoutShippingMethod[]> {
  const { rows } = await tx.query<Row>(
    `SELECT ${COLUMNS} FROM shipping_methods
      WHERE storefront_id = $1 AND status = 'ACTIVE' ORDER BY sort_order, code`,
    [storefrontId],
  );
  return rows.map(toCheckout);
}

/** Metode ACTIVE milik storefront; `null` bila tidak ada (storefront lain, INACTIVE). */
export async function getCheckoutShippingMethod(
  tx: PoolClient,
  input: { storefrontId: string; shippingMethodId: string },
): Promise<CheckoutShippingMethod | null> {
  if (!isUuid(input.shippingMethodId)) return null;
  const { rows } = await tx.query<Row>(
    `SELECT ${COLUMNS} FROM shipping_methods
      WHERE id = $1 AND storefront_id = $2 AND status = 'ACTIVE'`,
    [input.shippingMethodId.toLowerCase(), input.storefrontId],
  );
  const row = rows[0];
  return row === undefined ? null : toCheckout(row);
}

/** Jenis metode (tidak pernah berubah); `null` bila tidak ada. */
export async function getShippingMethodType(
  tx: PoolClient,
  shippingMethodId: string,
): Promise<ShippingMethodType | null> {
  const { rows } = await tx.query<{ method_type: ShippingMethodType }>(
    `SELECT method_type FROM shipping_methods WHERE id = $1`,
    [shippingMethodId],
  );
  return rows[0]?.method_type ?? null;
}

/** Semua metode `FLAT_RATE` company, termasuk yang nonaktif (order lama tetap dikirim). */
export async function listFlatRateMethodIds(tx: PoolClient): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM shipping_methods WHERE method_type = 'FLAT_RATE'`,
  );
  return rows.map((r) => r.id);
}

// ---------------------------------------------------------------------------
// Admin (`shipping.method.*`)
// ---------------------------------------------------------------------------

function checkName(errors: FieldErrors, value: unknown, required: boolean): void {
  if (value === undefined && !required) return;
  if (typeof value !== 'string' || value.trim().length < 1 || value.trim().length > 120) {
    errors.add('name', 'Teks 1–120 karakter');
  }
}

function checkFee(errors: FieldErrors, value: unknown): void {
  if (
    typeof value !== 'string' ||
    !isMoneyAmount(value) ||
    value.startsWith('-') ||
    toScaledInteger(value) % 10_000n !== 0n
  ) {
    errors.add('flatFee', 'Rupiah bulat ≥ 0 sebagai string, mis. "15000"');
  }
}

function checkNote(errors: FieldErrors, value: unknown, required: boolean): void {
  if ((value === undefined || value === null) && !required) return;
  if (typeof value !== 'string' || value.trim().length < 1 || value.trim().length > 500) {
    errors.add('pickupNote', 'Teks 1–500 karakter');
  }
}

function checkSort(errors: FieldErrors, value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_SORT) {
    errors.add('sortOrder', `Bilangan bulat 0–${String(MAX_SORT)}`);
  }
}

async function load(tx: PoolClient, scope: CompanyScope, id: string): Promise<ShippingMethod> {
  const { rows } = await tx.query<Row>(
    `SELECT ${COLUMNS} FROM shipping_methods WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
    [scope.tenantId, scope.companyId, id],
  );
  const row = rows[0];
  if (row === undefined) {
    throw new AppError('NOT_FOUND', 'Metode kirim tidak ditemukan', scope.correlationId);
  }
  return toMethod(row);
}

export function listShippingMethods(
  call: DomainCall,
  input: { storefrontId?: string },
): Promise<ShippingMethod[]> {
  return runQuery(
    call,
    READ,
    async (tx, scope) => {
      const { rows } = await tx.query<Row>(
        `SELECT ${COLUMNS} FROM shipping_methods
          WHERE tenant_id = $1 AND company_id = $2 AND ($3::uuid IS NULL OR storefront_id = $3)
          ORDER BY storefront_id, sort_order, code`,
        [scope.tenantId, scope.companyId, input.storefrontId?.toLowerCase() ?? null],
      );
      return rows.map(toMethod);
    },
    (errors) => checkUuid(errors, 'storefrontId', input.storefrontId, true),
  );
}

const methodAudit = (m: ShippingMethod) => ({
  code: m.code,
  status: m.status,
  flatFee: m.flatFee,
});

export interface ShippingMethodCreateInput {
  storefrontId: string;
  code: string;
  name: string;
  methodType: ShippingMethodType;
  flatFee?: string | null;
  pickupNote?: string | null;
  sortOrder?: number;
  idempotencyKey: string;
}

export function createShippingMethod(
  call: DomainCall,
  input: ShippingMethodCreateInput,
): Promise<ShippingMethod> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'shipping.method.create',
      permission: MANAGE,
      idempotencyKey,
      payload,
      validate: (errors) => {
        checkUuid(errors, 'storefrontId', input.storefrontId);
        if (typeof input.code !== 'string' || !CODE_RE.test(input.code)) {
          errors.add('code', 'Huruf besar/angka/_/-, maks 32');
        }
        checkName(errors, input.name, true);
        if (input.methodType === 'FLAT_RATE') {
          checkFee(errors, input.flatFee);
          if (input.pickupNote !== undefined && input.pickupNote !== null) {
            errors.add('pickupNote', 'Hanya untuk PICKUP');
          }
        } else if (input.methodType === 'PICKUP') {
          if (input.flatFee !== undefined && input.flatFee !== null) {
            errors.add('flatFee', 'PICKUP tanpa ongkir');
          }
          checkNote(errors, input.pickupNote, true);
        } else {
          errors.add('methodType', 'PICKUP atau FLAT_RATE');
        }
        checkSort(errors, input.sortOrder);
      },
    },
    async (tx, scope) => {
      const storefrontId = input.storefrontId.toLowerCase();
      // Storefront milik company konteks (lewat fungsi modul storefront, ADR-001).
      if (
        !(await listCompanyStorefrontIds(tx, { includeManualOrder: true })).includes(storefrontId)
      ) {
        throw new AppError('NOT_FOUND', 'Storefront tidak ditemukan', scope.correlationId);
      }
      const dup = await tx.query(
        `SELECT 1 FROM shipping_methods WHERE storefront_id = $1 AND code = $2`,
        [storefrontId, input.code],
      );
      if (dup.rowCount) {
        throw new AppError('CONFLICT', 'Kode metode kirim sudah dipakai', scope.correlationId);
      }
      const id = uuidv7();
      await tx.query(
        `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name,
            method_type, flat_fee, pickup_note, sort_order, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          id,
          scope.tenantId,
          scope.companyId,
          storefrontId,
          input.code,
          input.name.trim(),
          input.methodType,
          input.methodType === 'FLAT_RATE' ? input.flatFee : null,
          input.methodType === 'PICKUP' ? (input.pickupNote as string).trim() : null,
          input.sortOrder ?? 0,
          scope.userId,
        ],
      );
      const created = await load(tx, scope, id);
      await auditStaff(
        tx,
        scope,
        'shipping.method.created',
        { type: 'shipping_method', id },
        { after: methodAudit(created) },
      );
      return { result: created, events: [changedEvent(id, storefrontId)] };
    },
  );
}

export interface ShippingMethodUpdateInput {
  shippingMethodId: string;
  name?: string;
  flatFee?: string;
  pickupNote?: string;
  status?: 'ACTIVE' | 'INACTIVE';
  sortOrder?: number;
  expectedUpdatedAt: string;
  idempotencyKey: string;
}

/**
 * `shipping.method.update` — tipe dan kode tidak berubah. Ubah tarif hanya berlaku untuk
 * order baru (order lama menyimpan snapshot).
 */
export function updateShippingMethod(
  call: DomainCall,
  input: ShippingMethodUpdateInput,
): Promise<ShippingMethod> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'shipping.method.update',
      permission: MANAGE,
      idempotencyKey,
      payload,
      validate: (errors) => {
        checkUuid(errors, 'shippingMethodId', input.shippingMethodId);
        checkName(errors, input.name, false);
        if (input.flatFee !== undefined) checkFee(errors, input.flatFee);
        if (input.pickupNote !== undefined) checkNote(errors, input.pickupNote, true);
        if (
          input.status !== undefined &&
          input.status !== 'ACTIVE' &&
          input.status !== 'INACTIVE'
        ) {
          errors.add('status', 'ACTIVE atau INACTIVE');
        }
        checkSort(errors, input.sortOrder);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const id = input.shippingMethodId.toLowerCase();
      const { rows } = await tx.query<{ method_type: ShippingMethodType; updated_at: Date }>(
        `SELECT method_type, updated_at FROM shipping_methods
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3 FOR UPDATE`,
        [scope.tenantId, scope.companyId, id],
      );
      const current = rows[0];
      if (current === undefined)
        throw new AppError('NOT_FOUND', 'Metode kirim tidak ditemukan', cid);
      if (iso(current.updated_at) !== new Date(input.expectedUpdatedAt).toISOString()) {
        throw new AppError('CONFLICT', 'Metode kirim sudah diubah pengguna lain; muat ulang', cid);
      }
      const errors = new FieldErrors();
      if (input.flatFee !== undefined && current.method_type !== 'FLAT_RATE') {
        errors.add('flatFee', 'Hanya untuk FLAT_RATE');
      }
      if (input.pickupNote !== undefined && current.method_type !== 'PICKUP') {
        errors.add('pickupNote', 'Hanya untuk PICKUP');
      }
      errors.throwIfAny(cid);
      const before = await load(tx, scope, id);
      await tx.query(
        `UPDATE shipping_methods
            SET name = coalesce($4, name),
                flat_fee = coalesce($5, flat_fee),
                pickup_note = coalesce($6, pickup_note),
                status = coalesce($7, status),
                sort_order = coalesce($8, sort_order),
                updated_at = now()
          WHERE tenant_id = $1 AND company_id = $2 AND id = $3`,
        [
          scope.tenantId,
          scope.companyId,
          id,
          input.name?.trim() ?? null,
          input.flatFee ?? null,
          input.pickupNote?.trim() ?? null,
          input.status ?? null,
          input.sortOrder ?? null,
        ],
      );
      const after = await load(tx, scope, id);
      const changed = (['name', 'flatFee', 'pickupNote', 'status', 'sortOrder'] as const).filter(
        (k) => before[k] !== after[k],
      );
      if (changed.length > 0) {
        await auditStaff(
          tx,
          scope,
          'shipping.method.updated',
          { type: 'shipping_method', id },
          { before: methodAudit(before), after: { ...methodAudit(after), changed } },
        );
      }
      return {
        result: after,
        events: changed.length > 0 ? [changedEvent(id, after.storefrontId)] : [],
      };
    },
  );
}

export interface StorefrontOption {
  readonly id: string;
  readonly name: string;
  readonly status: string;
}

/**
 * Storefront company konteks untuk pemilih di layar metode kirim (`shipping.storefrontList`,
 * kontrak R1a `09` §3.2). Lewat fungsi modul storefront (ADR-001); permission
 * `storefront.read`.
 */
export function listShippingStorefronts(call: DomainCall): Promise<StorefrontOption[]> {
  return runQuery(call, READ, (tx) => listCompanyStorefronts(tx));
}
