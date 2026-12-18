/**
 * Procedure baca inventory S3a — kontrak `docs/contracts/r1a/05-kontrak-trpc-inventory.md`
 * §2.1 dan scope gudang kontrak `04-erd-inventory.md` §6 (P-05).
 *
 * Himpunan gudang yang diizinkan (kontrak 04 §6 butir 1), per permission:
 *   - grant scope `TENANT`/`COMPANY` (assignment tenant atau company konteks)
 *     sudah dirakit `resolveContext` ke `ctx.permissions` → semua gudang company;
 *   - assignment `BRANCH` → gudang dengan `branch_id` cabang itu;
 *   - assignment `WAREHOUSE` → gudang assignment itu.
 *   Assignment BRANCH/WAREHOUSE selalu ber-`company_id`, jadi terbaca di bawah
 *   RLS company konteks; company lain tidak pernah ikut. Grant `OWN_RECORD`
 *   tidak memberi akses gudang.
 *
 * Urutan (kontrak R0 `03` §2.1 + kontrak 04 §6 butir 2):
 *   1. konteks company;
 *   2. aktor tidak memegang permission sama sekali → `FORBIDDEN`;
 *   3. `warehouseId` di input: tidak ada di company konteks → `NOT_FOUND`,
 *      ada tetapi di luar himpunan → `FORBIDDEN`;
 *   4. baru validasi input lain.
 * Daftar tanpa `warehouseId` difilter ke himpunan; himpunan kosong → daftar kosong.
 *
 * Nilai persediaan (`inventoryValue`, `averageCost`) hanya dikirim untuk gudang
 * di himpunan `inventory.cost.read` (AT-INV-COST). Quantity/nilai selalu string
 * desimal (ADR-011).
 *
 * Label dan pencarian SKU lewat layanan milik katalog (`catalog/inventory-lock.ts`),
 * bukan query `skus` langsung (architecture 7.4).
 */
import type { PoolClient } from 'pg';
import { AppError, forbidden, isUuid } from '@solva/shared';
import { withResolvedContext } from '../context/resolve.js';
import type { RequestContext } from '../context/resolve.js';
import {
  FieldErrors,
  iso,
  mapDatabaseError,
  requireCompanyScope,
  type CompanyScope,
  type DomainCall,
} from '../catalog/mutation.js';
import { findSkuIdsForInventory, skuLabelsForInventory } from '../catalog/inventory-lock.js';
import { normalizeDecimal } from './decimal.js';

const READ = 'inventory.read';
const COST_READ = 'inventory.cost.read';
const MAX_LIMIT = 100;
/** Batas SKU hasil pencarian yang dipakai sebagai filter saldo. */
const SEARCH_SKU_LIMIT = 1000;
const DEFAULT_LIMIT = 50;

/** `null` = semua gudang company; selain itu himpunan id (huruf kecil). */
type WarehouseSet = ReadonlySet<string> | null;

interface Access {
  readonly read: WarehouseSet;
  /** `undefined` = tidak memegang `inventory.cost.read` sama sekali. */
  readonly cost: WarehouseSet | undefined;
}

export interface Warehouse {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly type: 'PHYSICAL' | 'IN_TRANSIT';
  readonly branchId: string | null;
  readonly address: unknown;
  readonly isSellable: boolean;
  readonly isDefault: boolean;
  readonly status: 'ACTIVE' | 'INACTIVE';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface Location {
  readonly id: string;
  readonly warehouseId: string;
  readonly code: string;
  readonly name: string;
  readonly isDefault: boolean;
  readonly isSystem: boolean;
  readonly status: 'ACTIVE' | 'INACTIVE';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BalanceValues {
  readonly onHand: string;
  readonly reserved: string;
  readonly available: string;
  readonly inventoryValue?: string;
  readonly averageCost?: string;
}

export interface BalanceRow extends BalanceValues {
  readonly warehouseId: string;
  readonly skuId: string;
  readonly skuCode: string;
  readonly skuName: string;
  readonly updatedAt: string;
}

export interface Movement {
  readonly id: string;
  readonly postingId: string;
  readonly postingType: string;
  readonly warehouseId: string;
  readonly locationId: string;
  readonly skuId: string;
  readonly movementType: string;
  readonly quantityDelta: string;
  readonly sourceType: string;
  readonly sourceId: string;
  readonly reversalOfId: string | null;
  readonly documentDate: string;
  readonly postedAt: string;
}

export interface Reservation {
  readonly id: string;
  readonly warehouseId: string;
  readonly skuId: string;
  readonly sourceType: string;
  readonly sourceId: string;
  readonly quantity: string;
  readonly quantityConsumed: string;
  readonly quantityReleased: string;
  readonly quantityRemaining: string;
  readonly status: 'ACTIVE' | 'CLOSED';
  readonly expiresAt: string | null;
  readonly createdAt: string;
}

export interface Page<T> {
  readonly items: T[];
  readonly nextCursor: string | null;
}

const qty = (v: string): string => normalizeDecimal(v, 6) ?? v;
const money = (v: string): string => normalizeDecimal(v, 4) ?? v;
const cost = (v: string): string => normalizeDecimal(v, 8) ?? v;

/** Grant TENANT/COMPANY dari `resolveContext` (selain OWN_RECORD). */
function hasCompanyWideGrant(ctx: RequestContext, key: string): boolean {
  for (const grant of ctx.permissions) {
    const at = grant.lastIndexOf('@');
    if (at < 0 || grant.slice(0, at) !== key) continue;
    if (grant.slice(at + 1) !== 'OWN_RECORD') return true;
  }
  return false;
}

/**
 * Himpunan gudang dari assignment BRANCH/WAREHOUSE aktor untuk `key`.
 * `undefined` = tidak ada assignment seperti itu.
 */
async function scopedWarehouses(
  tx: PoolClient,
  scope: CompanyScope,
  key: string,
): Promise<ReadonlySet<string> | undefined> {
  const { rows } = await tx.query<{ assignments: number; warehouse_ids: string[] | null }>(
    `WITH a AS (
       SELECT ra.scope_type, ra.branch_id, ra.warehouse_id
         FROM role_assignments ra
         JOIN role_permissions rp
           ON rp.tenant_id = ra.tenant_id AND rp.role_id = ra.role_id
        WHERE ra.tenant_id = $1
          AND ra.company_id = $2
          AND ra.user_id = $3
          AND ra.revoked_at IS NULL
          AND ra.scope_type IN ('BRANCH', 'WAREHOUSE')
          AND rp.permission_key = $4
          AND rp.scope <> 'OWN_RECORD'
     )
     SELECT (SELECT count(*)::int FROM a) AS assignments,
            (SELECT array_agg(DISTINCT w.id::text)
               FROM warehouses w
               JOIN a ON (a.scope_type = 'BRANCH' AND w.branch_id = a.branch_id)
                      OR (a.scope_type = 'WAREHOUSE' AND w.id = a.warehouse_id)
              WHERE w.company_id = $2) AS warehouse_ids`,
    [scope.tenantId, scope.companyId, scope.userId, key],
  );
  const row = rows[0];
  if (row === undefined || row.assignments === 0) return undefined;
  return new Set(row.warehouse_ids ?? []);
}

async function warehouseSet(
  tx: PoolClient,
  ctx: RequestContext,
  scope: CompanyScope,
  key: string,
): Promise<WarehouseSet | undefined> {
  if (hasCompanyWideGrant(ctx, key)) return null;
  return scopedWarehouses(tx, scope, key);
}

async function loadAccess(
  tx: PoolClient,
  ctx: RequestContext,
  scope: CompanyScope,
  readKey: string,
): Promise<Access> {
  const read = await warehouseSet(tx, ctx, scope, readKey);
  if (read === undefined)
    throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
  const costSet = readKey === COST_READ ? read : await warehouseSet(tx, ctx, scope, COST_READ);
  return { read, cost: costSet };
}

const covers = (set: WarehouseSet | undefined, warehouseId: string): boolean =>
  set !== undefined && (set === null || set.has(warehouseId));

/** `null` di SQL = tanpa filter; selain itu daftar id. */
const setParam = (set: WarehouseSet): string[] | null => (set === null ? null : [...set]);

/** Kontrak 04 §6 butir 2: NOT_FOUND (company konteks) lalu FORBIDDEN (himpunan). */
async function requireWarehouse(
  tx: PoolClient,
  scope: CompanyScope,
  access: WarehouseSet,
  raw: unknown,
): Promise<string> {
  if (typeof raw !== 'string' || !isUuid(raw)) {
    throw new AppError('NOT_FOUND', 'Gudang tidak ditemukan', scope.correlationId);
  }
  const id = raw.toLowerCase();
  const { rowCount } = await tx.query(
    `SELECT 1 FROM warehouses WHERE id = $1 AND company_id = $2`,
    [id, scope.companyId],
  );
  if (rowCount === 0)
    throw new AppError('NOT_FOUND', 'Gudang tidak ditemukan', scope.correlationId);
  if (!covers(access, id)) throw forbidden(scope.correlationId, 'Tidak berhak atas gudang ini');
  return id;
}

/** Jalankan baca inventory di konteks company (RLS aktif). */
async function runInventoryRead<T>(
  call: DomainCall,
  readKey: string,
  fn: (tx: PoolClient, scope: CompanyScope, access: Access) => Promise<T>,
): Promise<T> {
  const scope = requireCompanyScope(call.ctx);
  try {
    return await withResolvedContext(call.pool, call.ctx, async (tx) =>
      fn(tx, scope, await loadAccess(tx, call.ctx, scope, readKey)),
    );
  } catch (error) {
    return mapDatabaseError(error, scope.correlationId);
  }
}

// --- Validasi kecil --------------------------------------------------------

function optUuid(errors: FieldErrors, field: string, value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !isUuid(value)) {
    errors.add(field, 'Harus UUID');
    return null;
  }
  return value.toLowerCase();
}

function optBool(errors: FieldErrors, field: string, value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') {
    errors.add(field, 'Harus boolean');
    return false;
  }
  return value;
}

function optEnum<T extends string>(
  errors: FieldErrors,
  field: string,
  value: unknown,
  allowed: readonly T[],
): T | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    errors.add(field, `Harus salah satu dari: ${allowed.join(', ')}`);
    return null;
  }
  return value as T;
}

function limitOf(errors: FieldErrors, value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_LIMIT;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
    errors.add('limit', `Bilangan bulat 1–${String(MAX_LIMIT)}`);
    return DEFAULT_LIMIT;
  }
  return value;
}

function optInstant(errors: FieldErrors, field: string, value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    errors.add(field, 'Harus waktu ISO-8601');
    return null;
  }
  return new Date(value).toISOString();
}

/** Cursor = JSON base64url dari kunci urut terakhir; isinya divalidasi ulang. */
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
      !parsed.every((p) => typeof p === 'string' && p.length <= 64)
    ) {
      throw new Error('isi');
    }
    return parsed as string[];
  } catch {
    errors.add('cursor', 'Cursor tidak sah');
    return null;
  }
}

function searchPattern(value: unknown, errors: FieldErrors): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    errors.add('search', 'Harus teks');
    return null;
  }
  const trimmed = value.trim().slice(0, 100);
  return trimmed === '' ? null : `%${trimmed.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// --- Gudang & lokasi -------------------------------------------------------

const WAREHOUSE_COLUMNS = `id, code, name, warehouse_type, branch_id, address, is_sellable,
  is_default, status, created_at, updated_at`;

interface WarehouseRow {
  id: string;
  code: string;
  name: string;
  warehouse_type: Warehouse['type'];
  branch_id: string | null;
  address: unknown;
  is_sellable: boolean;
  is_default: boolean;
  status: Warehouse['status'];
  created_at: Date;
  updated_at: Date;
}

const toWarehouse = (r: WarehouseRow): Warehouse => ({
  id: r.id,
  code: r.code,
  name: r.name,
  type: r.warehouse_type,
  branchId: r.branch_id,
  address: r.address,
  isSellable: r.is_sellable,
  isDefault: r.is_default,
  status: r.status,
  createdAt: iso(r.created_at) as string,
  updatedAt: iso(r.updated_at) as string,
});

/** `inventory.warehouse.list` — `IN_TRANSIT` ikut dengan `type` sebagai penanda. */
export function listWarehouses(
  call: DomainCall,
  input: { includeInactive?: boolean; type?: Warehouse['type'] } = {},
): Promise<Warehouse[]> {
  return runInventoryRead(call, READ, async (tx, scope, access) => {
    const errors = new FieldErrors();
    const includeInactive = optBool(errors, 'includeInactive', input.includeInactive);
    const type = optEnum(errors, 'type', input.type, ['PHYSICAL', 'IN_TRANSIT'] as const);
    errors.throwIfAny(scope.correlationId);
    const { rows } = await tx.query<WarehouseRow>(
      `SELECT ${WAREHOUSE_COLUMNS} FROM warehouses
        WHERE company_id = $1
          AND ($2::boolean OR status = 'ACTIVE')
          AND ($3::text IS NULL OR warehouse_type = $3)
          AND ($4::uuid[] IS NULL OR id = ANY($4::uuid[]))
        ORDER BY warehouse_type DESC, code, id`,
      [scope.companyId, includeInactive, type, setParam(access.read)],
    );
    return rows.map(toWarehouse);
  });
}

/** `inventory.location.list`. */
export function listLocations(
  call: DomainCall,
  input: { warehouseId?: string; includeInactive?: boolean } = {},
): Promise<Location[]> {
  return runInventoryRead(call, READ, async (tx, scope, access) => {
    const warehouseId = await requireWarehouse(tx, scope, access.read, input.warehouseId);
    const errors = new FieldErrors();
    const includeInactive = optBool(errors, 'includeInactive', input.includeInactive);
    errors.throwIfAny(scope.correlationId);
    const { rows } = await tx.query<{
      id: string;
      warehouse_id: string;
      code: string;
      name: string;
      is_default: boolean;
      is_system: boolean;
      status: Location['status'];
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, warehouse_id, code, name, is_default, is_system, status, created_at, updated_at
         FROM warehouse_locations
        WHERE company_id = $1 AND warehouse_id = $2
          AND ($3::boolean OR status = 'ACTIVE')
        ORDER BY is_default DESC, code, id`,
      [scope.companyId, warehouseId, includeInactive],
    );
    return rows.map((r) => ({
      id: r.id,
      warehouseId: r.warehouse_id,
      code: r.code,
      name: r.name,
      isDefault: r.is_default,
      isSystem: r.is_system,
      status: r.status,
      createdAt: iso(r.created_at) as string,
      updatedAt: iso(r.updated_at) as string,
    }));
  });
}

// --- Saldo -----------------------------------------------------------------

interface BalanceSqlRow {
  warehouse_id: string;
  sku_id: string;
  on_hand: string;
  reserved: string;
  available: string;
  inventory_value: string | null;
  average_cost: string | null;
  updated_at: Date;
}

const BALANCE_SELECT = `
  SELECT b.warehouse_id, b.sku_id,
         b.quantity_on_hand::text AS on_hand, b.quantity_reserved::text AS reserved,
         b.quantity_available::text AS available,
         c.inventory_value::text AS inventory_value, c.average_cost::text AS average_cost,
         b.updated_at
    FROM inventory_balances b
    LEFT JOIN inventory_cost_balances c
      ON c.tenant_id = b.tenant_id AND c.company_id = b.company_id
     AND c.warehouse_id = b.warehouse_id AND c.sku_id = b.sku_id`;

function balanceValues(r: BalanceSqlRow, withCost: boolean): BalanceValues {
  return {
    onHand: qty(r.on_hand),
    reserved: qty(r.reserved),
    available: qty(r.available),
    ...(withCost
      ? {
          inventoryValue: money(r.inventory_value ?? '0'),
          averageCost: cost(r.average_cost ?? '0'),
        }
      : {}),
  };
}

const ZERO_BALANCE: BalanceValues = { onHand: '0', reserved: '0', available: '0' };

async function requireSku(tx: PoolClient, scope: CompanyScope, raw: unknown): Promise<string> {
  if (typeof raw !== 'string' || !isUuid(raw)) {
    const errors = new FieldErrors();
    errors.add('skuId', 'Wajib UUID');
    errors.throwIfAny(scope.correlationId);
  }
  const skuId = (raw as string).toLowerCase();
  const labels = await skuLabelsForInventory(tx, [skuId]);
  if (!labels.has(skuId))
    throw new AppError('NOT_FOUND', 'SKU tidak ditemukan', scope.correlationId);
  return skuId;
}

async function balanceOf(
  tx: PoolClient,
  scope: CompanyScope,
  warehouseId: string,
  skuId: string,
): Promise<BalanceSqlRow | undefined> {
  const { rows } = await tx.query<BalanceSqlRow>(
    `${BALANCE_SELECT} WHERE b.company_id = $1 AND b.warehouse_id = $2 AND b.sku_id = $3`,
    [scope.companyId, warehouseId, skuId],
  );
  return rows[0];
}

/** `inventory.getBalance` — nilai hanya dengan `inventory.cost.read` atas gudang itu. */
export function getInventoryBalance(
  call: DomainCall,
  input: { warehouseId?: string; skuId?: string } = {},
): Promise<BalanceValues> {
  return runInventoryRead(call, READ, async (tx, scope, access) => {
    const warehouseId = await requireWarehouse(tx, scope, access.read, input.warehouseId);
    const skuId = await requireSku(tx, scope, input.skuId);
    const withCost = covers(access.cost, warehouseId);
    const row = await balanceOf(tx, scope, warehouseId, skuId);
    if (row === undefined) {
      return withCost ? { ...ZERO_BALANCE, inventoryValue: '0', averageCost: '0' } : ZERO_BALANCE;
    }
    return balanceValues(row, withCost);
  });
}

/** `inventoryCosting.getBalance` — `quantity` dari `inventory_balances`. */
export function getInventoryCostBalance(
  call: DomainCall,
  input: { warehouseId?: string; skuId?: string } = {},
): Promise<{ quantity: string; inventoryValue: string; averageCost: string }> {
  return runInventoryRead(call, COST_READ, async (tx, scope, access) => {
    const warehouseId = await requireWarehouse(tx, scope, access.read, input.warehouseId);
    const skuId = await requireSku(tx, scope, input.skuId);
    const row = await balanceOf(tx, scope, warehouseId, skuId);
    if (row === undefined) return { quantity: '0', inventoryValue: '0', averageCost: '0' };
    return {
      quantity: qty(row.on_hand),
      inventoryValue: money(row.inventory_value ?? '0'),
      averageCost: cost(row.average_cost ?? '0'),
    };
  });
}

/** `inventory.balance.list` — urut `(warehouse_id, sku_id)`. */
export function listInventoryBalances(
  call: DomainCall,
  input: {
    warehouseId?: string;
    skuIds?: string[];
    search?: string;
    onlyNonZero?: boolean;
    cursor?: string;
    limit?: number;
  } = {},
): Promise<Page<BalanceRow>> {
  return runInventoryRead(call, READ, async (tx, scope, access) => {
    const warehouseId =
      input.warehouseId === undefined || input.warehouseId === null
        ? null
        : await requireWarehouse(tx, scope, access.read, input.warehouseId);
    const errors = new FieldErrors();
    let skuIds: string[] | null = null;
    if (input.skuIds !== undefined && input.skuIds !== null) {
      if (
        !Array.isArray(input.skuIds) ||
        input.skuIds.length > MAX_LIMIT ||
        !input.skuIds.every((s) => typeof s === 'string' && isUuid(s))
      ) {
        errors.add('skuIds', `Daftar UUID, paling banyak ${String(MAX_LIMIT)}`);
      } else {
        skuIds = input.skuIds.map((s) => s.toLowerCase());
      }
    }
    const search = searchPattern(input.search, errors);
    const onlyNonZero = optBool(errors, 'onlyNonZero', input.onlyNonZero);
    const limit = limitOf(errors, input.limit);
    const cursor = decodeCursor(errors, input.cursor, 2);
    if (cursor !== null && !cursor.every((c) => isUuid(c)))
      errors.add('cursor', 'Cursor tidak sah');
    errors.throwIfAny(scope.correlationId);

    if (search !== null) {
      const matched = await findSkuIdsForInventory(tx, search, SEARCH_SKU_LIMIT);
      skuIds = skuIds === null ? matched : skuIds.filter((id) => matched.includes(id));
      if (skuIds.length === 0) return { items: [], nextCursor: null };
    }

    const { rows } = await tx.query<BalanceSqlRow>(
      `${BALANCE_SELECT}
        WHERE b.company_id = $1
          AND ($2::uuid[] IS NULL OR b.warehouse_id = ANY($2::uuid[]))
          AND ($3::uuid IS NULL OR b.warehouse_id = $3)
          AND ($4::uuid[] IS NULL OR b.sku_id = ANY($4::uuid[]))
          AND (NOT $5::boolean OR b.quantity_on_hand <> 0 OR b.quantity_reserved <> 0)
          AND ($6::uuid IS NULL OR (b.warehouse_id, b.sku_id) > ($6::uuid, $7::uuid))
        ORDER BY b.warehouse_id, b.sku_id
        LIMIT $8`,
      [
        scope.companyId,
        setParam(access.read),
        warehouseId,
        skuIds,
        onlyNonZero,
        cursor?.[0] ?? null,
        cursor?.[1] ?? null,
        limit + 1,
      ],
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const labels = await skuLabelsForInventory(
      tx,
      page.map((r) => r.sku_id),
    );
    return {
      items: page.map((r) => ({
        warehouseId: r.warehouse_id,
        skuId: r.sku_id,
        skuCode: labels.get(r.sku_id)?.skuCode ?? '',
        skuName: labels.get(r.sku_id)?.name ?? '',
        ...balanceValues(r, covers(access.cost, r.warehouse_id)),
        updatedAt: iso(r.updated_at) as string,
      })),
      nextCursor:
        rows.length > limit && last !== undefined
          ? encodeCursor([last.warehouse_id, last.sku_id])
          : null,
    };
  });
}

// --- Movement --------------------------------------------------------------

const POSTING_TYPES = [
  'ADJUSTMENT',
  'STOCK_COUNT',
  'ISSUE',
  'RECEIPT',
  'OPENING_BALANCE',
  'REVERSAL',
  'TRANSFER_DISPATCH',
  'TRANSFER_RECEIPT',
  'RETURN',
  'SUPPLIER_RETURN',
] as const;

/** `inventory.movement.list` — urut `posted_at` turun, lalu `id` turun. */
export function listInventoryMovements(
  call: DomainCall,
  input: {
    warehouseId?: string;
    skuId?: string;
    postingType?: string;
    from?: string;
    to?: string;
    cursor?: string;
    limit?: number;
  } = {},
): Promise<Page<Movement>> {
  return runInventoryRead(call, READ, async (tx, scope, access) => {
    const warehouseId =
      input.warehouseId === undefined || input.warehouseId === null
        ? null
        : await requireWarehouse(tx, scope, access.read, input.warehouseId);
    const errors = new FieldErrors();
    const skuId = optUuid(errors, 'skuId', input.skuId);
    const postingType = optEnum(errors, 'postingType', input.postingType, POSTING_TYPES);
    const from = optInstant(errors, 'from', input.from);
    const to = optInstant(errors, 'to', input.to);
    const limit = limitOf(errors, input.limit);
    const cursor = decodeCursor(errors, input.cursor, 2);
    if (
      cursor !== null &&
      (Number.isNaN(Date.parse(cursor[0] as string)) || !isUuid(cursor[1] as string))
    ) {
      errors.add('cursor', 'Cursor tidak sah');
    }
    errors.throwIfAny(scope.correlationId);

    const { rows } = await tx.query<{
      id: string;
      inventory_posting_id: string;
      posting_type: string;
      warehouse_id: string;
      location_id: string;
      sku_id: string;
      movement_type: string;
      quantity_delta: string;
      source_type: string;
      source_id: string;
      reversal_of_id: string | null;
      document_date: string;
      posted_at: Date;
      posted_at_key: string;
    }>(
      `SELECT m.id, m.inventory_posting_id, p.posting_type, m.warehouse_id, m.location_id, m.sku_id,
              m.movement_type, m.quantity_delta::text AS quantity_delta, m.source_type, m.source_id,
              m.reversal_of_id, to_char(m.document_date, 'YYYY-MM-DD') AS document_date,
              m.posted_at,
              to_char(m.posted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS posted_at_key
         FROM inventory_movements m
         JOIN inventory_postings p
           ON p.tenant_id = m.tenant_id AND p.company_id = m.company_id
          AND p.id = m.inventory_posting_id
        WHERE m.company_id = $1
          AND ($2::uuid[] IS NULL OR m.warehouse_id = ANY($2::uuid[]))
          AND ($3::uuid IS NULL OR m.warehouse_id = $3)
          AND ($4::uuid IS NULL OR m.sku_id = $4)
          AND ($5::text IS NULL OR p.posting_type = $5)
          AND ($6::timestamptz IS NULL OR m.posted_at >= $6)
          AND ($7::timestamptz IS NULL OR m.posted_at < $7)
          AND ($8::timestamptz IS NULL OR (m.posted_at, m.id) < ($8::timestamptz, $9::uuid))
        ORDER BY m.posted_at DESC, m.id DESC
        LIMIT $10`,
      [
        scope.companyId,
        setParam(access.read),
        warehouseId,
        skuId,
        postingType,
        from,
        to,
        cursor?.[0] ?? null,
        cursor?.[1] ?? null,
        limit + 1,
      ],
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        postingId: r.inventory_posting_id,
        postingType: r.posting_type,
        warehouseId: r.warehouse_id,
        locationId: r.location_id,
        skuId: r.sku_id,
        movementType: r.movement_type,
        quantityDelta: qty(r.quantity_delta),
        sourceType: r.source_type,
        sourceId: r.source_id,
        reversalOfId: r.reversal_of_id,
        documentDate: r.document_date,
        postedAt: iso(r.posted_at) as string,
      })),
      nextCursor:
        rows.length > limit && last !== undefined
          ? encodeCursor([last.posted_at_key, last.id])
          : null,
    };
  });
}

// --- Reservasi -------------------------------------------------------------

/** `inventory.reservation.list` — urut `id` turun (UUIDv7 ≈ waktu dibuat). */
export function listInventoryReservations(
  call: DomainCall,
  input: {
    warehouseId?: string;
    skuId?: string;
    status?: Reservation['status'];
    cursor?: string;
    limit?: number;
  } = {},
): Promise<Page<Reservation>> {
  return runInventoryRead(call, READ, async (tx, scope, access) => {
    const warehouseId =
      input.warehouseId === undefined || input.warehouseId === null
        ? null
        : await requireWarehouse(tx, scope, access.read, input.warehouseId);
    const errors = new FieldErrors();
    const skuId = optUuid(errors, 'skuId', input.skuId);
    const status = optEnum(errors, 'status', input.status, ['ACTIVE', 'CLOSED'] as const);
    const limit = limitOf(errors, input.limit);
    const cursor = decodeCursor(errors, input.cursor, 1);
    if (cursor !== null && !isUuid(cursor[0] as string)) errors.add('cursor', 'Cursor tidak sah');
    errors.throwIfAny(scope.correlationId);

    const { rows } = await tx.query<{
      id: string;
      warehouse_id: string;
      sku_id: string;
      source_type: string;
      source_id: string;
      quantity: string;
      quantity_consumed: string;
      quantity_released: string;
      quantity_remaining: string;
      status: Reservation['status'];
      expires_at: Date | null;
      created_at: Date;
    }>(
      `SELECT id, warehouse_id, sku_id, source_type, source_id, quantity::text,
              quantity_consumed::text, quantity_released::text, quantity_remaining::text,
              status, expires_at, created_at
         FROM inventory_reservations
        WHERE company_id = $1
          AND ($2::uuid[] IS NULL OR warehouse_id = ANY($2::uuid[]))
          AND ($3::uuid IS NULL OR warehouse_id = $3)
          AND ($4::uuid IS NULL OR sku_id = $4)
          AND ($5::text IS NULL OR status = $5)
          AND ($6::uuid IS NULL OR id < $6)
        ORDER BY id DESC
        LIMIT $7`,
      [
        scope.companyId,
        setParam(access.read),
        warehouseId,
        skuId,
        status,
        cursor?.[0] ?? null,
        limit + 1,
      ],
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        warehouseId: r.warehouse_id,
        skuId: r.sku_id,
        sourceType: r.source_type,
        sourceId: r.source_id,
        quantity: qty(r.quantity),
        quantityConsumed: qty(r.quantity_consumed),
        quantityReleased: qty(r.quantity_released),
        quantityRemaining: qty(r.quantity_remaining),
        status: r.status,
        expiresAt: iso(r.expires_at),
        createdAt: iso(r.created_at) as string,
      })),
      nextCursor: rows.length > limit && last !== undefined ? encodeCursor([last.id]) : null,
    };
  });
}
