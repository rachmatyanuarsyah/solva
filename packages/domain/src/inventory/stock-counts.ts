/**
 * Stock opname — R1a S3b (FR-092; kontrak R1a `04` §4.6, §5.7; `05` §2.3;
 * DEC-R1A-09/10).
 *
 *   DRAFT ─start─▶ COUNTING ─submit─▶ SUBMITTED ─approve─▶ APPROVED ─post─▶ POSTED
 *     └────────────────┴────── cancel ─────┴──────────────────┘ ─▶ CANCELLED
 *
 * - `start`: satu baris per (SKU, lokasi) bersaldo di gudang (difilter `scope_sku_ids`),
 *   dibaca satu `SELECT` tanpa lock pool (snapshot informasi).
 * - `recordCounts`: `system_qty_at_count` = on-hand detail saat barang pertama kali
 *   dihitung (atau `recount = true`), dibaca di bawah `FOR SHARE` pool (DEC-R1A-09).
 * - `approve`: approver bukan pengaju dan bukan penghitung baris mana pun, kecuali satu
 *   pemegang aktif `inventory.stockCount.approve` (`self_approved`, DEC-R1A-10).
 * - `post`: selisih = `variance_qty` (generated), satu posting `STOCK_COUNT` bila ada
 *   selisih; tanpa selisih → POSTED tanpa posting.
 */
import type { PoolClient } from 'pg';
import { forbidden, isUuid, uuidv7 } from '@solva/shared';
import {
  FieldErrors,
  iso,
  runMutation,
  type CompanyScope,
  type DomainCall,
} from '../catalog/mutation.js';
import { auditStaff, selfApprovedFlags } from '../audit/audit.js';
import type { AuditAction } from '../audit/audit.js';
import { countOtherWarehouseHolders } from '../rbac/enforce.js';
import { normalizeDecimal, parseScaled } from './decimal.js';
import { postInventory } from './posting.js';
import { warehouseSet } from './read.js';
import {
  COST_READ,
  COST_SET,
  COST_SCALE,
  QTY_SCALE,
  allocateNumber,
  checkDecimal,
  checkDocumentDate,
  checkNote,
  checkUuidField,
  checkVersion,
  companyToday,
  covers,
  invalidState,
  mapDocumentError,
  movementValues,
  notFound,
  pageArgs,
  poolsWithoutCostHistory,
  postingJournals,
  requireDocumentWarehouse,
  requireTrackedSkus,
  requireWarehouseGrant,
  runDocumentRead,
  skuLabels,
  warehouseLocations,
  type Page,
} from './doc-common.js';

const CREATE = 'inventory.stockCount.create';
const SUBMIT = 'inventory.stockCount.submit';
const APPROVE = 'inventory.stockCount.approve';
const POST = 'inventory.stockCount.post';
const STATUSES = ['DRAFT', 'COUNTING', 'SUBMITTED', 'APPROVED', 'POSTED', 'CANCELLED'] as const;
const MAX_SCOPE = 500;
const MAX_COUNTS = 500;

export type StockCountStatus = (typeof STATUSES)[number];

export interface StockCountLine {
  readonly id: string;
  readonly skuId: string;
  readonly skuCode: string | null;
  readonly skuName: string | null;
  readonly locationId: string;
  readonly locationCode: string | null;
  readonly snapshotQty: string;
  readonly countedQty: string | null;
  readonly systemQtyAtCount: string | null;
  readonly varianceQty: string | null;
  readonly countedBy: string | null;
  readonly countedAt: string | null;
  /** Hanya dengan `inventory.cost.read`. */
  readonly fallbackUnitCost?: string | null;
  readonly valueDelta?: string | null;
}

export interface StockCount {
  readonly id: string;
  readonly countNumber: string;
  readonly warehouseId: string;
  readonly documentDate: string;
  readonly scopeSkuIds: readonly string[] | null;
  readonly note: string | null;
  readonly status: StockCountStatus;
  readonly countingStartedBy: string | null;
  readonly countingStartedAt: string | null;
  readonly submittedBy: string | null;
  readonly submittedAt: string | null;
  readonly approvedBy: string | null;
  readonly approvedAt: string | null;
  readonly selfApproved: boolean;
  readonly postedBy: string | null;
  readonly postedAt: string | null;
  readonly cancelledBy: string | null;
  readonly cancelledAt: string | null;
  readonly cancelReason: string | null;
  readonly postingId: string | null;
  readonly journals: readonly {
    postingPurpose: string;
    journalEntryId: string | null;
    journalNumber: string | null;
  }[];
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lines: readonly StockCountLine[];
}

export type StockCountSummary = Omit<StockCount, 'lines' | 'journals'> & {
  readonly lineCount: number;
  readonly countedLineCount: number;
};

interface HeaderRow {
  id: string;
  count_number: string;
  warehouse_id: string;
  document_date: string;
  scope_sku_ids: string[] | null;
  note: string | null;
  status: StockCountStatus;
  counting_started_by: string | null;
  counting_started_at: Date | null;
  submitted_by: string | null;
  submitted_at: Date | null;
  approved_by: string | null;
  approved_at: Date | null;
  self_approved: boolean;
  posted_by: string | null;
  posted_at: Date | null;
  cancelled_by: string | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  inventory_posting_id: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

const HEADER_COLUMNS = `id, count_number, warehouse_id,
  to_char(document_date, 'YYYY-MM-DD') AS document_date, scope_sku_ids, note, status,
  counting_started_by, counting_started_at, submitted_by, submitted_at, approved_by, approved_at,
  self_approved, posted_by, posted_at, cancelled_by, cancelled_at, cancel_reason,
  inventory_posting_id, created_by, created_at, updated_at`;

interface LineRow {
  id: string;
  sku_id: string;
  location_id: string;
  snapshot_qty: string;
  counted_qty: string | null;
  system_qty_at_count: string | null;
  variance_qty: string | null;
  fallback_unit_cost: string | null;
  counted_by: string | null;
  counted_at: Date | null;
}

const LINE_COLUMNS = `id, sku_id, location_id, snapshot_qty::text, counted_qty::text,
  system_qty_at_count::text, variance_qty::text, fallback_unit_cost::text, counted_by, counted_at`;

const q6 = (v: string | null): string | null => (v === null ? null : normalizeDecimal(v, 6));

const headerOf = (r: HeaderRow) => ({
  id: r.id,
  countNumber: r.count_number,
  warehouseId: r.warehouse_id,
  documentDate: r.document_date,
  scopeSkuIds: r.scope_sku_ids,
  note: r.note,
  status: r.status,
  countingStartedBy: r.counting_started_by,
  countingStartedAt: iso(r.counting_started_at),
  submittedBy: r.submitted_by,
  submittedAt: iso(r.submitted_at),
  approvedBy: r.approved_by,
  approvedAt: iso(r.approved_at),
  selfApproved: r.self_approved,
  postedBy: r.posted_by,
  postedAt: iso(r.posted_at),
  cancelledBy: r.cancelled_by,
  cancelledAt: iso(r.cancelled_at),
  cancelReason: r.cancel_reason,
  postingId: r.inventory_posting_id,
  createdBy: r.created_by,
  createdAt: iso(r.created_at) as string,
  updatedAt: iso(r.updated_at) as string,
});

async function linesOf(tx: PoolClient, scope: CompanyScope, id: string): Promise<LineRow[]> {
  const { rows } = await tx.query<LineRow>(
    `SELECT ${LINE_COLUMNS} FROM stock_count_lines
      WHERE stock_count_id = $1 AND company_id = $2 ORDER BY created_at, sku_id, location_id`,
    [id, scope.companyId],
  );
  return rows;
}

async function loadCount(
  tx: PoolClient,
  call: DomainCall,
  scope: CompanyScope,
  h: HeaderRow,
): Promise<StockCount> {
  const rows = await linesOf(tx, scope, h.id);
  const showCost = covers(await warehouseSet(tx, call.ctx, scope, COST_READ), h.warehouse_id);
  const labels = await skuLabels(
    tx,
    rows.map((r) => r.sku_id),
  );
  const locs = await warehouseLocations(tx, scope, h.warehouse_id);
  const values = await movementValues(tx, scope, h.inventory_posting_id);
  return {
    ...headerOf(h),
    journals: await postingJournals(tx, scope, h.inventory_posting_id),
    lines: rows.map((r) => ({
      id: r.id,
      skuId: r.sku_id,
      skuCode: labels.get(r.sku_id)?.skuCode ?? null,
      skuName: labels.get(r.sku_id)?.name ?? null,
      locationId: r.location_id,
      locationCode: locs.byId.get(r.location_id)?.code ?? null,
      snapshotQty: q6(r.snapshot_qty) as string,
      countedQty: q6(r.counted_qty),
      systemQtyAtCount: q6(r.system_qty_at_count),
      varianceQty: q6(r.variance_qty),
      countedBy: r.counted_by,
      countedAt: iso(r.counted_at),
      ...(showCost
        ? {
            fallbackUnitCost: r.fallback_unit_cost,
            valueDelta:
              h.inventory_posting_id === null
                ? null
                : (values.get(`${r.sku_id}|${r.location_id}`) ?? null),
          }
        : {}),
    })),
  };
}

async function reread(
  tx: PoolClient,
  call: DomainCall,
  scope: CompanyScope,
  id: string,
): Promise<StockCount> {
  const { rows } = await tx.query<HeaderRow>(
    `SELECT ${HEADER_COLUMNS} FROM stock_counts WHERE id = $1 AND company_id = $2`,
    [id, scope.companyId],
  );
  return loadCount(tx, call, scope, rows[0] as HeaderRow);
}

/** Otorisasi sebelum klaim idempotency (review #121 P1); salah satu permission cukup. */
function authorizeCount(call: DomainCall, raw: unknown, permissions: readonly string[]) {
  return async (tx: PoolClient, scope: CompanyScope): Promise<void> => {
    const sets: Awaited<ReturnType<typeof warehouseSet>>[] = [];
    for (const p of permissions) sets.push(await warehouseSet(tx, call.ctx, scope, p));
    if (sets.every((x) => x === undefined)) {
      throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
    }
    if (typeof raw !== 'string' || !isUuid(raw))
      throw notFound(scope.correlationId, 'Stock opname');
    const { rows } = await tx.query<{ warehouse_id: string }>(
      `SELECT warehouse_id FROM stock_counts WHERE id = $1 AND company_id = $2`,
      [raw.toLowerCase(), scope.companyId],
    );
    const w = rows[0]?.warehouse_id;
    if (w === undefined) throw notFound(scope.correlationId, 'Stock opname');
    if (!sets.some((x) => covers(x, w))) {
      throw forbidden(scope.correlationId, 'Tidak berhak atas gudang ini');
    }
  };
}

async function lockCount(
  tx: PoolClient,
  scope: CompanyScope,
  input: { stockCountId: unknown; expectedUpdatedAt: unknown },
): Promise<HeaderRow> {
  const { rows } = await tx.query<HeaderRow>(
    `SELECT ${HEADER_COLUMNS} FROM stock_counts WHERE id = $1 AND company_id = $2 FOR UPDATE`,
    [String(input.stockCountId).toLowerCase(), scope.companyId],
  );
  const h = rows[0];
  if (h === undefined) throw notFound(scope.correlationId, 'Stock opname');
  checkVersion(scope.correlationId, h.updated_at, String(input.expectedUpdatedAt));
  return h;
}

const touch = async (
  tx: PoolClient,
  scope: CompanyScope,
  id: string,
  sql: string,
  args: unknown[],
) =>
  tx.query(`UPDATE stock_counts SET ${sql}, updated_at = now() WHERE id = $1 AND company_id = $2`, [
    id,
    scope.companyId,
    ...args,
  ]);

// --- create / start / recordCounts --------------------------------------------

export interface StockCountCreateInput {
  warehouseId: string;
  documentDate?: string | null;
  skuIds?: string[] | null;
  note?: string | null;
  idempotencyKey: string;
}

/** `inventory.stockCount.create` — DRAFT + nomor `CNT-{YYYY}-{6 digit}`. */
export function createStockCount(
  call: DomainCall,
  input: StockCountCreateInput,
): Promise<StockCount> {
  const { idempotencyKey, ...payload } = input;
  let warehouseId = '';
  return runMutation(
    call,
    {
      operation: 'inventory.stockCount.create',
      permission: null,
      idempotencyKey,
      payload,
      mapError: mapDocumentError,
      concurrency: 'inventory',
      authorize: async (tx, scope) => {
        if ((await warehouseSet(tx, call.ctx, scope, CREATE)) === undefined) {
          throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
        }
        warehouseId = await requireDocumentWarehouse(tx, scope, input.warehouseId, (id) =>
          requireWarehouseGrant(tx, call, scope, CREATE, id),
        );
      },
    },
    async (tx, scope) => {
      const errors = new FieldErrors();
      const date = checkDocumentDate(errors, input.documentDate, await companyToday(tx, scope));
      const note = checkNote(errors, 'note', input.note, false);
      let skuIds: string[] | null = null;
      if (input.skuIds !== undefined && input.skuIds !== null) {
        if (
          !Array.isArray(input.skuIds) ||
          input.skuIds.length < 1 ||
          input.skuIds.length > MAX_SCOPE
        ) {
          errors.add('skuIds', `1–${String(MAX_SCOPE)} SKU`);
        } else {
          skuIds = [
            ...new Set(
              input.skuIds.map((v, i) => checkUuidField(errors, `skuIds.${String(i)}`, v)),
            ),
          ].filter((v): v is string => v !== null);
        }
      }
      errors.throwIfAny(scope.correlationId);
      if (skuIds !== null) {
        await requireTrackedSkus(
          tx,
          scope,
          skuIds,
          (id) => `skuIds.${String(skuIds?.indexOf(id))}`,
        );
      }
      const id = uuidv7();
      const number = await allocateNumber(tx, scope, 'INV_CNT', date as string);
      await tx.query(
        `INSERT INTO stock_counts (id, tenant_id, company_id, count_number, warehouse_id, document_date,
           scope_sku_ids, note, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id,
          scope.tenantId,
          scope.companyId,
          number,
          warehouseId,
          date,
          skuIds,
          note,
          scope.userId,
        ],
      );
      return { result: await reread(tx, call, scope, id) };
    },
  );
}

export interface StockCountTransitionInput {
  stockCountId: string;
  expectedUpdatedAt: string;
  idempotencyKey: string;
}

/** `inventory.stockCount.start` — DRAFT → COUNTING + snapshot baris. */
export function startStockCount(
  call: DomainCall,
  input: StockCountTransitionInput,
): Promise<StockCount> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.stockCount.start',
      permission: null,
      idempotencyKey,
      payload,
      mapError: mapDocumentError,
      concurrency: 'inventory',
      authorize: authorizeCount(call, input.stockCountId, [CREATE]),
    },
    async (tx, scope) => {
      const h = await lockCount(tx, scope, input);
      if (h.status !== 'DRAFT') throw invalidState(scope.correlationId, 'Opname sudah dimulai');
      await touch(
        tx,
        scope,
        h.id,
        `status = 'COUNTING', counting_started_by = $3, counting_started_at = now()`,
        [scope.userId],
      );
      // Satu SELECT (konsisten per statement), tanpa lock pool: snapshot informasi.
      await tx.query(
        `INSERT INTO stock_count_lines (id, tenant_id, company_id, stock_count_id, warehouse_id, sku_id,
           location_id, snapshot_qty, created_by)
         SELECT gen_random_uuid(), $1, $2, $3, d.warehouse_id, d.sku_id, d.location_id, d.quantity_on_hand, $4
           FROM inventory_balance_details d
          WHERE d.company_id = $2 AND d.warehouse_id = $5 AND d.quantity_on_hand <> 0
            AND ($6::uuid[] IS NULL OR d.sku_id = ANY ($6::uuid[]))
          ORDER BY d.sku_id, d.location_id`,
        [scope.tenantId, scope.companyId, h.id, scope.userId, h.warehouse_id, h.scope_sku_ids],
      );
      return { result: await reread(tx, call, scope, h.id) };
    },
  );
}

export interface StockCountRecordInput extends StockCountTransitionInput {
  counts: {
    skuId: string;
    locationId: string;
    countedQty: string;
    recount?: boolean;
    fallbackUnitCost?: string | null;
  }[];
}

/** `inventory.stockCount.recordCounts` — upsert hasil hitung (hanya COUNTING). */
export function recordStockCounts(
  call: DomainCall,
  input: StockCountRecordInput,
): Promise<StockCount> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.stockCount.recordCounts',
      permission: null,
      idempotencyKey,
      payload,
      mapError: mapDocumentError,
      concurrency: 'inventory',
      authorize: authorizeCount(call, input.stockCountId, [CREATE]),
    },
    async (tx, scope) => {
      const h = await lockCount(tx, scope, input);
      if (h.status !== 'COUNTING') {
        throw invalidState(scope.correlationId, 'Hasil hitung hanya dapat diisi saat menghitung');
      }
      const errors = new FieldErrors();
      if (
        !Array.isArray(input.counts) ||
        input.counts.length < 1 ||
        input.counts.length > MAX_COUNTS
      ) {
        errors.add('counts', `1–${String(MAX_COUNTS)} baris`);
        errors.throwIfAny(scope.correlationId);
      }
      const locs = await warehouseLocations(tx, scope, h.warehouse_id);
      const seen = new Set<string>();
      let wantsCost = false;
      const counts: {
        skuId: string;
        locationId: string;
        counted: string;
        recount: boolean;
        cost: string | null | undefined;
      }[] = [];
      input.counts.forEach((c, i) => {
        const f = (k: string) => `counts.${String(i)}.${k}`;
        const skuId = checkUuidField(errors, f('skuId'), c?.skuId);
        const locationId = checkUuidField(errors, f('locationId'), c?.locationId);
        if (locationId !== null) {
          const known = locs.byId.get(locationId);
          if (known === undefined) errors.add(f('locationId'), 'Lokasi bukan milik gudang ini');
        }
        const counted = checkDecimal(
          errors,
          f('countedQty'),
          c?.countedQty,
          QTY_SCALE,
          'nonnegative',
        );
        if (c?.recount !== undefined && typeof c.recount !== 'boolean') {
          errors.add(f('recount'), 'Harus boolean');
        }
        let cost: string | null | undefined;
        if (c?.fallbackUnitCost !== undefined) {
          // Mengisi ATAU mengosongkan nilai pool baru sama-sama hak inventory.cost.set (P2).
          wantsCost = true;
          if (c.fallbackUnitCost === null) cost = null;
          else {
            cost = checkDecimal(
              errors,
              f('fallbackUnitCost'),
              c.fallbackUnitCost,
              COST_SCALE,
              'nonnegative',
            );
          }
        }
        if (skuId !== null && locationId !== null) {
          const key = `${skuId}|${locationId}`;
          if (seen.has(key)) errors.add(f('skuId'), 'SKU + lokasi ganda');
          seen.add(key);
          if (counted !== null) {
            counts.push({ skuId, locationId, counted, recount: c.recount === true, cost });
          }
        }
      });
      errors.throwIfAny(scope.correlationId);
      if (wantsCost) await requireWarehouseGrant(tx, call, scope, COST_SET, h.warehouse_id);
      const existing = new Map(
        (await linesOf(tx, scope, h.id)).map((r) => [`${r.sku_id}|${r.location_id}`, r]),
      );
      // Baris baru (barang temuan): SKU wajib dilacak + aktif; lokasi wajib aktif.
      const fresh = counts.filter((c) => !existing.has(`${c.skuId}|${c.locationId}`));
      if (fresh.length > 0) {
        const e2 = new FieldErrors();
        for (const c of fresh) {
          if (locs.byId.get(c.locationId)?.active !== true) {
            e2.add(`counts.${String(counts.indexOf(c))}.locationId`, 'Lokasi tidak aktif');
          }
          // Opname parsial: barang temuan hanya untuk SKU dalam scope (review #121 P5).
          if (h.scope_sku_ids !== null && !h.scope_sku_ids.includes(c.skuId)) {
            e2.add(`counts.${String(counts.indexOf(c))}.skuId`, 'SKU di luar scope opname ini');
          }
        }
        e2.throwIfAny(scope.correlationId);
        await requireTrackedSkus(
          tx,
          scope,
          fresh.map((c) => c.skuId),
          (id) => `counts.${String(counts.findIndex((c) => c.skuId === id))}.skuId`,
        );
      }
      // Koreksi tanpa recount hanya oleh penghitung yang sama: penghitung lain wajib
      // menghitung ulang, supaya maker-checker (DEC-R1A-10) tidak kehilangan jejak
      // penghitung (review #121 N6).
      const e3 = new FieldErrors();
      counts.forEach((c, i) => {
        const ex = existing.get(`${c.skuId}|${c.locationId}`);
        if (
          ex !== undefined &&
          ex.counted_qty !== null &&
          !c.recount &&
          ex.counted_by !== scope.userId
        ) {
          e3.add(
            `counts.${String(i)}.recount`,
            'Dihitung pengguna lain; tandai sebagai hitung ulang',
          );
        }
      });
      e3.throwIfAny(scope.correlationId);
      // On-hand detail saat dihitung, di bawah FOR SHARE pool (urut gudang, SKU) — DEC-R1A-09.
      const needSystem = counts.filter((c) => {
        const ex = existing.get(`${c.skuId}|${c.locationId}`);
        return ex === undefined || ex.counted_qty === null || c.recount;
      });
      const skuIds = [...new Set(needSystem.map((c) => c.skuId))].sort();
      const onHand = new Map<string, string>();
      if (skuIds.length > 0) {
        await tx.query(
          `SELECT 1 FROM inventory_balances
            WHERE company_id = $1 AND warehouse_id = $2 AND sku_id = ANY ($3::uuid[])
            ORDER BY warehouse_id, sku_id FOR SHARE`,
          [scope.companyId, h.warehouse_id, skuIds],
        );
        const { rows } = await tx.query<{ sku_id: string; location_id: string; q: string }>(
          `SELECT sku_id, location_id, quantity_on_hand::text AS q FROM inventory_balance_details
            WHERE company_id = $1 AND warehouse_id = $2 AND sku_id = ANY ($3::uuid[])`,
          [scope.companyId, h.warehouse_id, skuIds],
        );
        for (const r of rows) onHand.set(`${r.sku_id}|${r.location_id}`, r.q);
      }
      for (const c of counts) {
        const key = `${c.skuId}|${c.locationId}`;
        const ex = existing.get(key);
        const system = onHand.get(key) ?? '0';
        if (ex === undefined) {
          await tx.query(
            `INSERT INTO stock_count_lines (id, tenant_id, company_id, stock_count_id, warehouse_id, sku_id,
               location_id, snapshot_qty, counted_qty, system_qty_at_count, fallback_unit_cost,
               counted_by, counted_at, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $8, $10, $11, now(), $11)`,
            [
              uuidv7(),
              scope.tenantId,
              scope.companyId,
              h.id,
              h.warehouse_id,
              c.skuId,
              c.locationId,
              system,
              c.counted,
              c.cost ?? null,
              scope.userId,
            ],
          );
        } else {
          const resetSystem = ex.counted_qty === null || c.recount;
          await tx.query(
            `UPDATE stock_count_lines
                SET counted_qty = $3,
                    system_qty_at_count = CASE WHEN $4 THEN $5::numeric ELSE system_qty_at_count END,
                    fallback_unit_cost = CASE WHEN $6 THEN $7::numeric ELSE fallback_unit_cost END,
                    counted_by = $8, counted_at = now()
              WHERE id = $1 AND company_id = $2`,
            [
              ex.id,
              scope.companyId,
              c.counted,
              resetSystem,
              system,
              c.cost !== undefined,
              c.cost ?? null,
              scope.userId,
            ],
          );
        }
      }
      await touch(tx, scope, h.id, 'status = status', []);
      return { result: await reread(tx, call, scope, h.id) };
    },
  );
}

// --- submit / approve / post / cancel -------------------------------------------

/** Audit transisi (`16` §2.2). */
async function auditCount(
  tx: PoolClient,
  scope: CompanyScope,
  h: HeaderRow,
  action: AuditAction,
  status: StockCountStatus,
  extra: { readonly postingId?: string | null; readonly self?: boolean } = {},
): Promise<void> {
  const { rows } = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM stock_count_lines
      WHERE stock_count_id = $1 AND company_id = $2 AND variance_qty <> 0`,
    [h.id, scope.companyId],
  );
  await auditStaff(
    tx,
    scope,
    action,
    { type: 'stock_count', id: h.id },
    {
      before: { status: h.status },
      after: {
        status,
        number: h.count_number,
        warehouseId: h.warehouse_id,
        varianceLineCount: (rows[0] as { n: number }).n,
        ...(extra.postingId === undefined ? {} : { postingId: extra.postingId }),
      },
      flags: selfApprovedFlags(extra.self === true),
    },
  );
}

/** `inventory.stockCount.submit` — COUNTING → SUBMITTED; semua baris wajib dihitung. */
export function submitStockCount(
  call: DomainCall,
  input: StockCountTransitionInput,
): Promise<StockCount> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.stockCount.submit',
      permission: null,
      idempotencyKey,
      payload,
      mapError: mapDocumentError,
      concurrency: 'inventory',
      authorize: authorizeCount(call, input.stockCountId, [SUBMIT]),
    },
    async (tx, scope) => {
      const h = await lockCount(tx, scope, input);
      if (h.status !== 'COUNTING')
        throw invalidState(scope.correlationId, 'Opname belum/sudah tidak dihitung');
      const rows = await linesOf(tx, scope, h.id);
      const errors = new FieldErrors();
      rows.forEach((r, i) => {
        if (r.counted_qty === null) errors.add(`lines.${String(i)}.countedQty`, 'Belum dihitung');
      });
      const positive = rows.filter(
        (r) => (parseScaled(r.variance_qty ?? '0', QTY_SCALE) ?? 0n) > 0n,
      );
      const noHistory = await poolsWithoutCostHistory(
        tx,
        scope,
        h.warehouse_id,
        positive.map((r) => r.sku_id),
      );
      rows.forEach((r, i) => {
        if (positive.includes(r) && r.fallback_unit_cost === null && noHistory.has(r.sku_id)) {
          errors.add(
            `lines.${String(i)}.fallbackUnitCost`,
            'SKU ini belum punya biaya di gudang ini; isi unit cost',
          );
        }
      });
      errors.throwIfAny(scope.correlationId);
      await touch(
        tx,
        scope,
        h.id,
        `status = 'SUBMITTED', submitted_by = $3, submitted_at = now()`,
        [scope.userId],
      );
      await auditCount(tx, scope, h, 'inventory.stock_count.submitted', 'SUBMITTED');
      return { result: await reread(tx, call, scope, h.id) };
    },
  );
}

/** `inventory.stockCount.approve` — SUBMITTED → APPROVED, maker-checker DEC-R1A-10. */
export function approveStockCount(
  call: DomainCall,
  input: StockCountTransitionInput,
): Promise<StockCount> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.stockCount.approve',
      permission: null,
      idempotencyKey,
      payload,
      mapError: mapDocumentError,
      concurrency: 'inventory',
      authorize: authorizeCount(call, input.stockCountId, [APPROVE]),
    },
    async (tx, scope) => {
      const h = await lockCount(tx, scope, input);
      if (h.status !== 'SUBMITTED')
        throw invalidState(scope.correlationId, 'Hanya opname yang sudah diajukan');
      const rows = await linesOf(tx, scope, h.id);
      const makers = new Set<string>([
        h.submitted_by ?? '',
        ...rows.map((r) => r.counted_by ?? ''),
      ]);
      let self = false;
      if (makers.has(scope.userId)) {
        const others = await countOtherWarehouseHolders(tx, {
          tenantId: scope.tenantId,
          companyId: scope.companyId,
          // DEC-R1A-11: pemegang lain dihitung di luar seluruh pembuat.
          excludeUserIds: [...makers].filter((id) => id !== ''),
          permission: APPROVE,
          warehouseId: h.warehouse_id,
        });
        if (others > 0) {
          throw forbidden(
            scope.correlationId,
            'Opname harus disetujui selain pengaju dan penghitung',
          );
        }
        self = true;
      }
      await touch(
        tx,
        scope,
        h.id,
        `status = 'APPROVED', approved_by = $3, approved_at = now(), self_approved = $4`,
        [scope.userId, self],
      );
      await auditCount(tx, scope, h, 'inventory.stock_count.approved', 'APPROVED', { self });
      return { result: await reread(tx, call, scope, h.id) };
    },
  );
}

/** `inventory.stockCount.post` — APPROVED → POSTED; posting STOCK_COUNT bila ada selisih. */
export function postStockCount(
  call: DomainCall,
  input: StockCountTransitionInput,
): Promise<StockCount> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.stockCount.post',
      permission: null,
      idempotencyKey,
      payload,
      mapError: mapDocumentError,
      concurrency: 'inventory',
      authorize: authorizeCount(call, input.stockCountId, [POST]),
    },
    async (tx, scope) => {
      const h = await lockCount(tx, scope, input);
      if (h.status !== 'APPROVED')
        throw invalidState(scope.correlationId, 'Hanya opname yang sudah disetujui');
      const rows = (await linesOf(tx, scope, h.id)).filter(
        (r) => (parseScaled(r.variance_qty ?? '0', QTY_SCALE) ?? 0n) !== 0n,
      );
      let postingId: string | null = null;
      let payloadLines: unknown[] = [];
      if (rows.length > 0) {
        const result = await postInventory(tx, scope, {
          postingType: 'STOCK_COUNT',
          sourceType: 'INVENTORY_STOCK_COUNT',
          sourceId: h.id,
          idempotencyKey: `INV_CNT:${h.id}`,
          documentDate: h.document_date,
          occurredAt: new Date().toISOString(),
          lines: rows.map((r) => {
            const v = parseScaled(r.variance_qty as string, QTY_SCALE) as bigint;
            return {
              warehouseId: h.warehouse_id,
              locationId: r.location_id,
              skuId: r.sku_id,
              movementType: v > 0n ? ('ADJUSTMENT_IN' as const) : ('ADJUSTMENT_OUT' as const),
              quantity: (r.variance_qty as string).replace(/^-/, ''),
              ...(v > 0n && r.fallback_unit_cost !== null
                ? { fallbackUnitCost: r.fallback_unit_cost }
                : {}),
            };
          }),
        });
        postingId = result.postingId;
        payloadLines = result.lines.map((l) => ({
          skuId: l.skuId,
          locationId: l.locationId,
          varianceQty: l.quantityDelta,
          valueDelta: l.valueDelta,
        }));
      }
      await touch(
        tx,
        scope,
        h.id,
        `status = 'POSTED', posted_by = $3, posted_at = now(), inventory_posting_id = $4`,
        [scope.userId, postingId],
      );
      await auditCount(tx, scope, h, 'inventory.stock_count.posted', 'POSTED', { postingId });
      return {
        result: await reread(tx, call, scope, h.id),
        events: [
          {
            eventName: 'inventory.stock_count.posted',
            aggregateType: 'stock_count',
            aggregateId: h.id,
            payload: {
              stockCountId: h.id,
              countNumber: h.count_number,
              postingId,
              warehouseId: h.warehouse_id,
              lines: payloadLines,
            },
          },
        ],
      };
    },
  );
}

/** `inventory.stockCount.cancel` — create (DRAFT/COUNTING) atau approve (SUBMITTED/APPROVED). */
export function cancelStockCount(
  call: DomainCall,
  input: StockCountTransitionInput & { reason: string },
): Promise<StockCount> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.stockCount.cancel',
      permission: null,
      idempotencyKey,
      payload,
      mapError: mapDocumentError,
      concurrency: 'inventory',
      authorize: authorizeCount(call, input.stockCountId, [CREATE, APPROVE]),
    },
    async (tx, scope) => {
      const h = await lockCount(tx, scope, input);
      const need = h.status === 'DRAFT' || h.status === 'COUNTING' ? CREATE : APPROVE;
      if (h.status === 'POSTED' || h.status === 'CANCELLED') {
        throw invalidState(scope.correlationId, 'Opname sudah final');
      }
      await requireWarehouseGrant(tx, call, scope, need, h.warehouse_id);
      const errors = new FieldErrors();
      const reason = checkNote(errors, 'reason', input.reason, true);
      errors.throwIfAny(scope.correlationId);
      await touch(
        tx,
        scope,
        h.id,
        `status = 'CANCELLED', cancelled_by = $3, cancelled_at = now(), cancel_reason = $4`,
        [scope.userId, reason],
      );
      await auditCount(tx, scope, h, 'inventory.stock_count.cancelled', 'CANCELLED');
      return { result: await reread(tx, call, scope, h.id) };
    },
  );
}

// --- read -------------------------------------------------------------------

export function getStockCount(
  call: DomainCall,
  input: { stockCountId: string },
): Promise<StockCount> {
  return runDocumentRead(call, async (tx, scope) => {
    const set = await warehouseSet(tx, call.ctx, scope, 'inventory.read');
    if (set === undefined)
      throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
    const raw = input.stockCountId;
    if (typeof raw !== 'string' || !isUuid(raw))
      throw notFound(scope.correlationId, 'Stock opname');
    const { rows } = await tx.query<HeaderRow>(
      `SELECT ${HEADER_COLUMNS} FROM stock_counts WHERE id = $1 AND company_id = $2`,
      [raw.toLowerCase(), scope.companyId],
    );
    const h = rows[0];
    if (h === undefined) throw notFound(scope.correlationId, 'Stock opname');
    if (!covers(set, h.warehouse_id))
      throw forbidden(scope.correlationId, 'Tidak berhak atas gudang ini');
    return loadCount(tx, call, scope, h);
  });
}

export function listStockCounts(
  call: DomainCall,
  input: { warehouseId?: string; status?: string; cursor?: string; limit?: number } = {},
): Promise<Page<StockCountSummary>> {
  return runDocumentRead(call, async (tx, scope) => {
    const set = await warehouseSet(tx, call.ctx, scope, 'inventory.read');
    if (set === undefined)
      throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
    const errors = new FieldErrors();
    const warehouseId =
      input.warehouseId === undefined || input.warehouseId === null
        ? null
        : checkUuidField(errors, 'warehouseId', input.warehouseId);
    let status: string | null = null;
    if (input.status !== undefined && input.status !== null) {
      if (!(STATUSES as readonly string[]).includes(input.status)) {
        errors.add('status', `Salah satu dari ${STATUSES.join(', ')}`);
      } else status = input.status;
    }
    const { cursor, limit } = pageArgs(errors, input);
    errors.throwIfAny(scope.correlationId);
    if (warehouseId !== null && !covers(set, warehouseId)) {
      throw forbidden(scope.correlationId, 'Tidak berhak atas gudang ini');
    }
    const { rows } = await tx.query<HeaderRow & { line_count: number; counted_count: number }>(
      `SELECT ${HEADER_COLUMNS},
              (SELECT count(*)::int FROM stock_count_lines l
                WHERE l.stock_count_id = c.id AND l.company_id = c.company_id) AS line_count,
              (SELECT count(*)::int FROM stock_count_lines l
                WHERE l.stock_count_id = c.id AND l.company_id = c.company_id
                  AND l.counted_qty IS NOT NULL) AS counted_count
         FROM stock_counts c
        WHERE c.company_id = $1
          AND ($2::uuid[] IS NULL OR c.warehouse_id = ANY ($2::uuid[]))
          AND ($3::uuid IS NULL OR c.warehouse_id = $3)
          AND ($4::text IS NULL OR c.status = $4)
          AND ($5::uuid IS NULL OR c.id < $5)
        ORDER BY c.id DESC LIMIT $6`,
      [scope.companyId, set === null ? null : [...set], warehouseId, status, cursor, limit + 1],
    );
    const page = rows.slice(0, limit);
    return {
      items: page.map((r) => ({
        ...headerOf(r),
        lineCount: r.line_count,
        countedLineCount: r.counted_count,
      })),
      nextCursor: rows.length > limit ? (page[page.length - 1] as HeaderRow).id : null,
    };
  });
}
