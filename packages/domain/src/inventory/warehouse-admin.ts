/**
 * Mutation gudang dan lokasi — kontrak R1a `05-kontrak-trpc-inventory.md` §2.1,
 * scope gudang kontrak `04-erd-inventory.md` §6 butir 4 (DEC-R1A-04).
 *
 *   - Gudang (`create`/`update`/`setDefault`): `inventory.warehouse.manage` scope
 *     efektif ≥ `COMPANY`.
 *   - Lokasi (`create`/`update`/`setDefault`): gudangnya WAJIB ada di himpunan
 *     `inventory.warehouse.manage` aktor (assignment `WAREHOUSE`/`BRANCH` cukup).
 *     Urutan: tanpa permission → FORBIDDEN; gudang tidak ada di company konteks →
 *     NOT_FOUND; di luar himpunan → FORBIDDEN; baru validasi input lain.
 *
 * Aturan yang diperiksa service lebih dulu (pesan jelas), dengan trigger/constraint
 * database sebagai pertahanan terakhir (`mapInventoryError`):
 *   - gudang baru selalu `PHYSICAL` + lokasi default `MAIN` di transaksi yang sama;
 *   - `IN_TRANSIT` hanya dapat diganti nama; lokasi sistem tidak dapat diubah;
 *   - gudang/lokasi default tidak dapat dinonaktifkan (gudang default juga tidak
 *     dapat dibuat non-sellable) — pindahkan default dulu;
 *   - gudang bersaldo/bereservasi tidak dapat dinonaktifkan (trigger 0009).
 *
 * Semua mutation idempotent (`idempotencyKey`) dan memakai optimistic check
 * `expectedUpdatedAt` untuk update.
 */
import type { PoolClient } from 'pg';
import { AppError, forbidden, isUuid, uuidv7 } from '@solva/shared';
import { auditStaff } from '../audit/audit.js';
import {
  FieldErrors,
  checkInstant,
  iso,
  runMutation,
  type CompanyScope,
  type DomainCall,
} from '../catalog/mutation.js';
import {
  WAREHOUSE_COLUMNS,
  toWarehouse,
  warehouseSet,
  type Location,
  type Warehouse,
  type WarehouseRow,
} from './read.js';
import { mapInventoryError } from './unit.js';

/**
 * Pemetaan error jalur admin gudang: nama trigger kontrak §4 tetap dipakai;
 * `23514` check constraint data master gudang/lokasi = input, bukan bug mesin
 * posting → `VALIDATION_FAILED` (kontrak 05 §4). NUL/encoding → VALIDATION_FAILED.
 */
function mapAdminError(error: unknown, correlationId: string): never {
  const pg = error as { code?: string; constraint?: string };
  if (pg.code === '23514' && /^(warehouses|warehouse_locations)_.*_ck$/.test(pg.constraint ?? '')) {
    throw new AppError('VALIDATION_FAILED', 'Data tidak memenuhi aturan', correlationId);
  }
  if (pg.code === '22021' || pg.code === '22P05') {
    throw new AppError('VALIDATION_FAILED', 'Data mengandung karakter tidak sah', correlationId);
  }
  return mapInventoryError(error, correlationId);
}

const MANAGE = 'inventory.warehouse.manage';
const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const NAME_MAX = 120;

const invalidState = (cid: string, message: string): AppError =>
  new AppError('INVALID_STATE_TRANSITION', message, cid);
const notFound = (cid: string, what: string): AppError =>
  new AppError('NOT_FOUND', `${what} tidak ditemukan`, cid);
const conflict = (cid: string, message: string): AppError => new AppError('CONFLICT', message, cid);

// --- Validasi field --------------------------------------------------------

function checkCode(errors: FieldErrors, value: unknown): void {
  if (typeof value !== 'string' || !CODE_RE.test(value.trim())) {
    errors.add('code', 'Huruf/angka/-/_, 1–32 karakter');
  }
}

function checkName(errors: FieldErrors, value: unknown, required: boolean): void {
  if (value === undefined && !required) return;
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.trim().length > NAME_MAX ||
    value.includes('\u0000')
  ) {
    errors.add('name', `Wajib, 1–${String(NAME_MAX)} karakter`);
  }
}

function checkRequiredUuid(errors: FieldErrors, field: string, value: unknown): void {
  if (typeof value !== 'string' || !isUuid(value)) errors.add(field, 'Wajib UUID');
}

function checkOptionalUuid(errors: FieldErrors, field: string, value: unknown): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'string' || !isUuid(value)) errors.add(field, 'Harus UUID');
}

function checkAddress(errors: FieldErrors, value: unknown): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    errors.add('address', 'Harus objek');
    return;
  }
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    errors.add('address', 'Harus objek JSON');
    return;
  }
  if (json.length > 2000 || json.includes('\\u0000')) errors.add('address', 'Tidak sah');
}

function checkBool(errors: FieldErrors, field: string, value: unknown): void {
  if (value !== undefined && typeof value !== 'boolean') errors.add(field, 'Harus boolean');
}

function checkStatus(errors: FieldErrors, value: unknown): void {
  if (value !== undefined && value !== 'ACTIVE' && value !== 'INACTIVE') {
    errors.add('status', 'Harus ACTIVE atau INACTIVE');
  }
}

const has = (o: object, k: string): boolean =>
  Object.prototype.hasOwnProperty.call(o, k) && (o as Record<string, unknown>)[k] !== undefined;

// --- Baca + kunci ----------------------------------------------------------

async function lockWarehouse(
  tx: PoolClient,
  scope: CompanyScope,
  warehouseId: string,
): Promise<WarehouseRow> {
  const { rows } = await tx.query<WarehouseRow>(
    `SELECT ${WAREHOUSE_COLUMNS} FROM warehouses
      WHERE id = $1 AND company_id = $2 FOR NO KEY UPDATE`,
    [warehouseId, scope.companyId],
  );
  const row = rows[0];
  if (row === undefined) throw notFound(scope.correlationId, 'Gudang');
  return row;
}

async function warehouseExists(tx: PoolClient, scope: CompanyScope, raw: unknown): Promise<string> {
  if (typeof raw !== 'string' || !isUuid(raw)) throw notFound(scope.correlationId, 'Gudang');
  const id = raw.toLowerCase();
  const { rowCount } = await tx.query(
    `SELECT 1 FROM warehouses WHERE id = $1 AND company_id = $2`,
    [id, scope.companyId],
  );
  if (rowCount === 0) throw notFound(scope.correlationId, 'Gudang');
  return id;
}

async function requireBranch(tx: PoolClient, scope: CompanyScope, branchId: string): Promise<void> {
  const { rowCount } = await tx.query(`SELECT 1 FROM branches WHERE id = $1 AND company_id = $2`, [
    branchId,
    scope.companyId,
  ]);
  if (rowCount === 0) {
    const errors = new FieldErrors();
    errors.add('branchId', 'Cabang tidak ditemukan di company ini');
    errors.throwIfAny(scope.correlationId);
  }
}

const LOCATION_COLUMNS = `id, warehouse_id, code, name, is_default, is_system, status,
  created_at, updated_at`;

interface LocationRow {
  id: string;
  warehouse_id: string;
  code: string;
  name: string;
  is_default: boolean;
  is_system: boolean;
  status: Location['status'];
  created_at: Date;
  updated_at: Date;
}

export interface LocationDetail extends Location {
  readonly createdAt: string;
  readonly updatedAt: string;
}

const toLocation = (r: LocationRow): LocationDetail => ({
  id: r.id,
  warehouseId: r.warehouse_id,
  code: r.code,
  name: r.name,
  isDefault: r.is_default,
  isSystem: r.is_system,
  status: r.status,
  createdAt: iso(r.created_at) as string,
  updatedAt: iso(r.updated_at) as string,
});

async function lockLocation(
  tx: PoolClient,
  scope: CompanyScope,
  warehouseId: string,
  locationId: string,
): Promise<LocationRow> {
  const { rows } = await tx.query<LocationRow>(
    `SELECT ${LOCATION_COLUMNS} FROM warehouse_locations
      WHERE id = $1 AND warehouse_id = $2 AND company_id = $3 FOR NO KEY UPDATE`,
    [locationId, warehouseId, scope.companyId],
  );
  const row = rows[0];
  if (row === undefined) throw notFound(scope.correlationId, 'Lokasi');
  return row;
}

function checkVersion(cid: string, updatedAt: Date, expected: string, what: string): void {
  if ((iso(updatedAt) as string) !== new Date(expected).toISOString()) {
    throw conflict(cid, `${what} sudah diubah pengguna lain; muat ulang`);
  }
}

/** Otorisasi lokasi: gudang ada (NOT_FOUND) lalu di himpunan aktor (FORBIDDEN). */
function authorizeLocation(call: DomainCall, rawWarehouseId: unknown) {
  return async (tx: PoolClient, scope: CompanyScope): Promise<void> => {
    const holds = await warehouseSet(tx, call.ctx, scope, MANAGE);
    if (holds === undefined) {
      throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
    }
    const id = await warehouseExists(tx, scope, rawWarehouseId);
    // Kunci gudang dulu, lalu hitung ulang himpunan: perubahan `branch_id`
    // yang commit sebelumnya ikut terlihat (review #110, TOCTOU).
    await lockWarehouse(tx, scope, id);
    const set = await warehouseSet(tx, call.ctx, scope, MANAGE);
    if (set === undefined || (set !== null && !set.has(id))) {
      throw forbidden(scope.correlationId, 'Tidak berhak atas gudang ini');
    }
  };
}

const lower = (v: unknown): string => (typeof v === 'string' ? v.toLowerCase() : '');

// --- Gudang ----------------------------------------------------------------

export interface WarehouseCreateInput {
  code: string;
  name: string;
  branchId?: string | null;
  address?: Record<string, unknown> | null;
  isSellable?: boolean;
  idempotencyKey: string;
}

/** `inventory.warehouse.create` — selalu PHYSICAL; lokasi default `MAIN` ikut dibuat. */
export function createWarehouse(call: DomainCall, input: WarehouseCreateInput): Promise<Warehouse> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.warehouse.create',
      permission: MANAGE,
      idempotencyKey,
      payload,
      mapError: mapAdminError,
      validate: (errors) => {
        checkCode(errors, input.code);
        checkName(errors, input.name, true);
        checkOptionalUuid(errors, 'branchId', input.branchId);
        checkAddress(errors, input.address);
        checkBool(errors, 'isSellable', input.isSellable);
      },
    },
    async (tx, scope) => {
      const branchId = input.branchId ? input.branchId.toLowerCase() : null;
      if (branchId !== null) await requireBranch(tx, scope, branchId);
      const id = uuidv7();
      const code = input.code.trim().toUpperCase();
      const dup = await tx.query(`SELECT 1 FROM warehouses WHERE company_id = $1 AND code = $2`, [
        scope.companyId,
        code,
      ]);
      if (dup.rowCount !== 0) throw conflict(scope.correlationId, 'Kode gudang sudah dipakai');
      const { rows } = await tx.query<WarehouseRow>(
        `INSERT INTO warehouses (id, tenant_id, company_id, code, name, branch_id, address,
                                 warehouse_type, is_sellable, is_default, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'PHYSICAL', $8, false, 'ACTIVE', $9)
         RETURNING ${WAREHOUSE_COLUMNS}`,
        [
          id,
          scope.tenantId,
          scope.companyId,
          code,
          input.name.trim(),
          branchId,
          input.address === undefined || input.address === null
            ? null
            : JSON.stringify(input.address),
          input.isSellable ?? true,
          scope.userId,
        ],
      );
      await tx.query(
        `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
                                          is_default, is_system, status, created_by)
         VALUES ($1, $2, $3, $4, 'MAIN', 'Utama', true, false, 'ACTIVE', $5)`,
        [uuidv7(), scope.tenantId, scope.companyId, id, scope.userId],
      );
      await auditStaff(
        tx,
        scope,
        'inventory.warehouse.created',
        { type: 'warehouse', id },
        { after: warehouseAudit(rows[0] as WarehouseRow) },
      );
      return { result: toWarehouse(rows[0] as WarehouseRow) };
    },
  );
}

export interface WarehouseUpdateInput {
  warehouseId: string;
  name?: string;
  branchId?: string | null;
  address?: Record<string, unknown> | null;
  isSellable?: boolean;
  status?: 'ACTIVE' | 'INACTIVE';
  expectedUpdatedAt: string;
  idempotencyKey: string;
}

/** `inventory.warehouse.update` — `IN_TRANSIT` hanya nama; default tidak boleh dilemahkan. */
export function updateWarehouse(call: DomainCall, input: WarehouseUpdateInput): Promise<Warehouse> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.warehouse.update',
      permission: MANAGE,
      idempotencyKey,
      payload,
      mapError: mapAdminError,
      authorize: async (tx, scope) => {
        await warehouseExists(tx, scope, input.warehouseId);
      },
      validate: (errors) => {
        checkName(errors, input.name, false);
        if (input.branchId !== null) checkOptionalUuid(errors, 'branchId', input.branchId);
        checkAddress(errors, input.address);
        checkBool(errors, 'isSellable', input.isSellable);
        checkStatus(errors, input.status);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const current = await lockWarehouse(tx, scope, lower(input.warehouseId));
      checkVersion(cid, current.updated_at, input.expectedUpdatedAt, 'Gudang');

      const nonName = ['branchId', 'address', 'isSellable', 'status'].filter((k) => has(input, k));
      if (current.warehouse_type === 'IN_TRANSIT' && nonName.length > 0) {
        throw invalidState(cid, 'Gudang dalam perjalanan (sistem) hanya dapat diganti namanya');
      }
      if (current.is_default && input.status === 'INACTIVE') {
        throw invalidState(cid, 'Gudang default tidak dapat dinonaktifkan; pindahkan default dulu');
      }
      if (current.is_default && input.isSellable === false) {
        throw invalidState(cid, 'Gudang default wajib dapat dijual; pindahkan default dulu');
      }
      if (has(input, 'branchId') && input.branchId !== null) {
        await requireBranch(tx, scope, (input.branchId as string).toLowerCase());
      }

      const sets: string[] = [];
      const params: unknown[] = [current.id];
      const set = (column: string, value: unknown): void => {
        params.push(value);
        sets.push(`${column} = $${String(params.length)}`);
      };
      if (has(input, 'name')) set('name', (input.name as string).trim());
      // `undefined` = tidak diubah; hanya `null` yang menghapus (review #110).
      if (has(input, 'branchId')) {
        set('branch_id', input.branchId ? input.branchId.toLowerCase() : null);
      }
      if (has(input, 'address')) {
        set('address', input.address ? JSON.stringify(input.address) : null);
      }
      if (has(input, 'isSellable')) set('is_sellable', input.isSellable);
      if (has(input, 'status')) set('status', input.status);
      if (sets.length === 0) return { result: toWarehouse(current) };
      const { rows } = await tx.query<WarehouseRow>(
        `UPDATE warehouses SET ${sets.join(', ')}, updated_at = now()
          WHERE id = $1 RETURNING ${WAREHOUSE_COLUMNS}`,
        params,
      );
      const updated = rows[0] as WarehouseRow;
      const [old, now] = [toWarehouse(current), toWarehouse(updated)];
      const changed = (['name', 'branchId', 'address', 'isSellable', 'status'] as const).filter(
        (k) => JSON.stringify(old[k]) !== JSON.stringify(now[k]),
      );
      if (changed.length > 0) {
        await auditStaff(
          tx,
          scope,
          'inventory.warehouse.updated',
          { type: 'warehouse', id: current.id },
          { before: warehouseAudit(current), after: { ...warehouseAudit(updated), changed } },
        );
      }
      return { result: toWarehouse(rows[0] as WarehouseRow) };
    },
  );
}

/** `inventory.warehouse.setDefault` — default lama dilepas di transaksi yang sama. */
export function setDefaultWarehouse(
  call: DomainCall,
  input: { warehouseId: string; idempotencyKey: string },
): Promise<Warehouse> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.warehouse.setDefault',
      permission: MANAGE,
      idempotencyKey,
      payload,
      mapError: mapAdminError,
      authorize: async (tx, scope) => {
        await warehouseExists(tx, scope, input.warehouseId);
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      // Serialkan setDefault per company (review #110: SELECT urut id dapat
      // melewatkan default baru yang commit di antaranya → deadlock dengan posting).
      await tx.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('warehouse_default:' || $1::uuid::text, 0))`,
        [scope.companyId],
      );
      const target = lower(input.warehouseId);
      await tx.query(
        `SELECT id FROM warehouses WHERE company_id = $1 AND (is_default OR id = $2)
          ORDER BY id FOR NO KEY UPDATE`,
        [scope.companyId, target],
      );
      const current = await lockWarehouse(tx, scope, target);
      if (current.is_default) return { result: toWarehouse(current) };
      if (
        current.warehouse_type !== 'PHYSICAL' ||
        !current.is_sellable ||
        current.status !== 'ACTIVE'
      ) {
        throw invalidState(cid, 'Gudang default wajib fisik, dapat dijual, dan aktif');
      }
      const { rows: previous } = await tx.query<{ id: string }>(
        `UPDATE warehouses SET is_default = false, updated_at = now()
          WHERE company_id = $1 AND is_default RETURNING id`,
        [scope.companyId],
      );
      const { rows } = await tx.query<WarehouseRow>(
        `UPDATE warehouses SET is_default = true, updated_at = now()
          WHERE id = $1 RETURNING ${WAREHOUSE_COLUMNS}`,
        [current.id],
      );
      await auditStaff(
        tx,
        scope,
        'inventory.warehouse.default_changed',
        { type: 'warehouse', id: current.id },
        {
          before: { defaultWarehouseId: previous[0]?.id ?? null },
          after: { defaultWarehouseId: current.id, code: current.code },
        },
      );
      return { result: toWarehouse(rows[0] as WarehouseRow) };
    },
  );
}

/** Alamat tidak masuk snapshot, hanya tandanya (`16` §2.1). */
const warehouseAudit = (w: WarehouseRow) => ({
  code: w.code,
  status: w.status,
  isSellable: w.is_sellable,
});

// --- Lokasi ----------------------------------------------------------------

/** `inventory.location.create` — tidak untuk gudang `IN_TRANSIT` (lokasi sistem). */
export function createLocation(
  call: DomainCall,
  input: { warehouseId: string; code: string; name: string; idempotencyKey: string },
): Promise<LocationDetail> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.location.create',
      permission: null,
      idempotencyKey,
      payload,
      mapError: mapAdminError,
      authorize: authorizeLocation(call, input.warehouseId),
      validate: (errors) => {
        checkCode(errors, input.code);
        checkName(errors, input.name, true);
      },
    },
    async (tx, scope) => {
      const warehouse = await lockWarehouse(tx, scope, lower(input.warehouseId));
      if (warehouse.warehouse_type === 'IN_TRANSIT') {
        throw invalidState(
          scope.correlationId,
          'Gudang dalam perjalanan hanya punya lokasi sistem',
        );
      }
      const code = input.code.trim().toUpperCase();
      const dup = await tx.query(
        `SELECT 1 FROM warehouse_locations WHERE warehouse_id = $1 AND company_id = $2 AND code = $3`,
        [warehouse.id, scope.companyId, code],
      );
      if (dup.rowCount !== 0) {
        throw conflict(scope.correlationId, 'Kode lokasi sudah dipakai di gudang ini');
      }
      const { rows } = await tx.query<LocationRow>(
        `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
                                          is_default, is_system, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, false, false, 'ACTIVE', $7)
         RETURNING ${LOCATION_COLUMNS}`,
        [
          uuidv7(),
          scope.tenantId,
          scope.companyId,
          warehouse.id,
          code,
          input.name.trim(),
          scope.userId,
        ],
      );
      return { result: toLocation(rows[0] as LocationRow) };
    },
  );
}

/** `inventory.location.update` — nama/status; lokasi sistem dan default dilindungi. */
export function updateLocation(
  call: DomainCall,
  input: {
    warehouseId: string;
    locationId: string;
    name?: string;
    status?: 'ACTIVE' | 'INACTIVE';
    expectedUpdatedAt: string;
    idempotencyKey: string;
  },
): Promise<LocationDetail> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.location.update',
      permission: null,
      idempotencyKey,
      payload,
      mapError: mapAdminError,
      authorize: authorizeLocation(call, input.warehouseId),
      validate: (errors) => {
        checkRequiredUuid(errors, 'locationId', input.locationId);
        checkName(errors, input.name, false);
        checkStatus(errors, input.status);
        checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const warehouseId = lower(input.warehouseId);
      await lockWarehouse(tx, scope, warehouseId);
      const current = await lockLocation(tx, scope, warehouseId, lower(input.locationId));
      checkVersion(cid, current.updated_at, input.expectedUpdatedAt, 'Lokasi');
      if (current.is_system) throw invalidState(cid, 'Lokasi sistem tidak dapat diubah');
      if (current.is_default && input.status === 'INACTIVE') {
        throw invalidState(cid, 'Lokasi default tidak dapat dinonaktifkan; pindahkan default dulu');
      }
      const sets: string[] = [];
      const params: unknown[] = [current.id];
      if (has(input, 'name')) {
        params.push((input.name as string).trim());
        sets.push(`name = $${String(params.length)}`);
      }
      if (has(input, 'status')) {
        params.push(input.status);
        sets.push(`status = $${String(params.length)}`);
      }
      if (sets.length === 0) return { result: toLocation(current) };
      const { rows } = await tx.query<LocationRow>(
        `UPDATE warehouse_locations SET ${sets.join(', ')}, updated_at = now()
          WHERE id = $1 RETURNING ${LOCATION_COLUMNS}`,
        params,
      );
      return { result: toLocation(rows[0] as LocationRow) };
    },
  );
}

/** `inventory.location.setDefault` — default lama dilepas di transaksi yang sama. */
export function setDefaultLocation(
  call: DomainCall,
  input: { warehouseId: string; locationId: string; idempotencyKey: string },
): Promise<LocationDetail> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.location.setDefault',
      permission: null,
      idempotencyKey,
      payload,
      mapError: mapAdminError,
      authorize: authorizeLocation(call, input.warehouseId),
      validate: (errors) => {
        checkRequiredUuid(errors, 'locationId', input.locationId);
      },
    },
    async (tx, scope) => {
      const cid = scope.correlationId;
      const warehouseId = lower(input.warehouseId);
      await lockWarehouse(tx, scope, warehouseId);
      const current = await lockLocation(tx, scope, warehouseId, lower(input.locationId));
      if (current.is_default) return { result: toLocation(current) };
      if (current.is_system) throw invalidState(cid, 'Lokasi sistem tidak dapat diubah');
      if (current.status !== 'ACTIVE') throw invalidState(cid, 'Lokasi default wajib aktif');
      await tx.query(
        `UPDATE warehouse_locations SET is_default = false, updated_at = now()
          WHERE warehouse_id = $1 AND company_id = $2 AND is_default`,
        [warehouseId, scope.companyId],
      );
      const { rows } = await tx.query<LocationRow>(
        `UPDATE warehouse_locations SET is_default = true, updated_at = now()
          WHERE id = $1 RETURNING ${LOCATION_COLUMNS}`,
        [current.id],
      );
      return { result: toLocation(rows[0] as LocationRow) };
    },
  );
}
