/**
 * Dokumen adjustment stok — R1a S3b (FR-091; kontrak R1a `04` §4.5, §5.7; `05` §2.3).
 *
 *   DRAFT ──submit──▶ PENDING_APPROVAL ──approve──▶ POSTED
 *     │                     └──reject──▶ REJECTED
 *     └─cancel─▶ CANCELLED
 *
 * - Permission berbasis gudang (kontrak 04 §6): himpunan gudang aktor untuk
 *   permission procedure harus memuat gudang dokumen.
 * - Maker-checker (3.1.2.4): approve/reject oleh selain pembuat, kecuali company hanya
 *   punya satu pemegang aktif `inventory.adjustment.approve` (`self_approved`).
 * - Posting (`postInventory`, jurnal P-12/P-13) terjadi di transaksi approve, atau di
 *   transaksi submit bila `inventory.adjustment_requires_approval = false`.
 * - Urutan lock §5.7: dokumen `FOR UPDATE` dulu, lalu mesin posting.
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
import { postInventory } from './posting.js';
import { adjustmentRequiresApproval } from './adjustment-approval.js';
import { warehouseSet } from './read.js';
import {
  COST_READ,
  COST_SET,
  QTY_SCALE,
  COST_SCALE,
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
import { parseScaled } from './decimal.js';

const CREATE = 'inventory.adjustment.create';
const APPROVE = 'inventory.adjustment.approve';
const REASONS = ['COUNT_DIFFERENCE', 'DAMAGE', 'EXPIRED', 'FOUND', 'OTHER'] as const;
const STATUSES = ['DRAFT', 'PENDING_APPROVAL', 'POSTED', 'REJECTED', 'CANCELLED'] as const;
const MAX_LINES = 200;

export type AdjustmentReason = (typeof REASONS)[number];
export type AdjustmentStatus = (typeof STATUSES)[number];

function requiresApproval(scope: CompanyScope): boolean {
  return adjustmentRequiresApproval(scope.companyId);
}

export interface AdjustmentLineInput {
  skuId: string;
  locationId?: string | null;
  quantityDelta: string;
  fallbackUnitCost?: string | null;
  note?: string | null;
}

export interface AdjustmentLine {
  readonly id: string;
  readonly skuId: string;
  readonly skuCode: string | null;
  readonly skuName: string | null;
  readonly locationId: string;
  readonly locationCode: string | null;
  readonly quantityDelta: string;
  /** Hanya dengan `inventory.cost.read`. */
  readonly fallbackUnitCost?: string | null;
  /** Setelah POSTED, hanya dengan `inventory.cost.read`. */
  readonly valueDelta?: string | null;
  readonly note: string | null;
}

export interface Adjustment {
  readonly id: string;
  readonly adjustmentNumber: string;
  readonly warehouseId: string;
  readonly reason: AdjustmentReason;
  readonly note: string | null;
  readonly documentDate: string;
  readonly status: AdjustmentStatus;
  readonly submittedBy: string | null;
  readonly submittedAt: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionReason: string | null;
  readonly selfApproved: boolean;
  readonly postingId: string | null;
  readonly journals: readonly {
    postingPurpose: string;
    journalEntryId: string | null;
    journalNumber: string | null;
  }[];
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lines: readonly AdjustmentLine[];
}

export type AdjustmentSummary = Omit<Adjustment, 'lines' | 'journals'> & {
  readonly lineCount: number;
};

interface HeaderRow {
  id: string;
  adjustment_number: string;
  warehouse_id: string;
  reason: AdjustmentReason;
  note: string | null;
  document_date: string;
  status: AdjustmentStatus;
  submitted_by: string | null;
  submitted_at: Date | null;
  decided_by: string | null;
  decided_at: Date | null;
  decision_reason: string | null;
  self_approved: boolean;
  inventory_posting_id: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

const HEADER_COLUMNS = `id, adjustment_number, warehouse_id, reason, note,
  to_char(document_date, 'YYYY-MM-DD') AS document_date, status, submitted_by, submitted_at,
  decided_by, decided_at, decision_reason, self_approved, inventory_posting_id, created_by,
  created_at, updated_at`;

interface LineRow {
  id: string;
  sku_id: string;
  location_id: string;
  quantity_delta: string;
  fallback_unit_cost: string | null;
  note: string | null;
}

const headerOf = (r: HeaderRow) => ({
  id: r.id,
  adjustmentNumber: r.adjustment_number,
  warehouseId: r.warehouse_id,
  reason: r.reason,
  note: r.note,
  documentDate: r.document_date,
  status: r.status,
  submittedBy: r.submitted_by,
  submittedAt: iso(r.submitted_at),
  decidedBy: r.decided_by,
  decidedAt: iso(r.decided_at),
  decisionReason: r.decision_reason,
  selfApproved: r.self_approved,
  postingId: r.inventory_posting_id,
  createdBy: r.created_by,
  createdAt: iso(r.created_at) as string,
  updatedAt: iso(r.updated_at) as string,
});

async function loadAdjustment(
  tx: PoolClient,
  call: DomainCall,
  scope: CompanyScope,
  header: HeaderRow,
): Promise<Adjustment> {
  const { rows } = await tx.query<LineRow>(
    `SELECT id, sku_id, location_id, quantity_delta::text, fallback_unit_cost::text, note
       FROM inventory_adjustment_lines WHERE adjustment_id = $1 AND company_id = $2
      ORDER BY created_at, id`,
    [header.id, scope.companyId],
  );
  const showCost = covers(await warehouseSet(tx, call.ctx, scope, COST_READ), header.warehouse_id);
  const labels = await skuLabels(
    tx,
    rows.map((r) => r.sku_id),
  );
  const locs = await warehouseLocations(tx, scope, header.warehouse_id);
  const values = await movementValues(tx, scope, header.inventory_posting_id);
  return {
    ...headerOf(header),
    journals: await postingJournals(tx, scope, header.inventory_posting_id),
    lines: rows.map((r) => ({
      id: r.id,
      skuId: r.sku_id,
      skuCode: labels.get(r.sku_id)?.skuCode ?? null,
      skuName: labels.get(r.sku_id)?.name ?? null,
      locationId: r.location_id,
      locationCode: locs.byId.get(r.location_id)?.code ?? null,
      quantityDelta: r.quantity_delta,
      ...(showCost
        ? {
            fallbackUnitCost: r.fallback_unit_cost,
            valueDelta:
              header.inventory_posting_id === null
                ? null
                : (values.get(`${r.sku_id}|${r.location_id}`) ?? null),
          }
        : {}),
      note: r.note,
    })),
  };
}

/**
 * Otorisasi sebelum klaim idempotency (review #121 P1): tanpa permission → FORBIDDEN
 * (sebelum keberadaan dokumen terungkap), dokumen tidak ada → NOT_FOUND, gudang di luar
 * himpunan → FORBIDDEN. Gudang dokumen tidak pernah berubah (trigger 0013), jadi hasil
 * ini tetap berlaku setelah dokumen dikunci.
 */
function authorizeAdjustment(call: DomainCall, raw: unknown, permission: string) {
  return async (tx: PoolClient, scope: CompanyScope): Promise<void> => {
    const set = await warehouseSet(tx, call.ctx, scope, permission);
    if (set === undefined) {
      throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
    }
    if (typeof raw !== 'string' || !isUuid(raw)) throw notFound(scope.correlationId, 'Adjustment');
    const { rows } = await tx.query<{ warehouse_id: string }>(
      `SELECT warehouse_id FROM inventory_adjustments WHERE id = $1 AND company_id = $2`,
      [raw.toLowerCase(), scope.companyId],
    );
    const w = rows[0]?.warehouse_id;
    if (w === undefined) throw notFound(scope.correlationId, 'Adjustment');
    if (!covers(set, w)) throw forbidden(scope.correlationId, 'Tidak berhak atas gudang ini');
  };
}

/** Kunci dokumen (kontrak 04 §5.7 langkah 1) lalu cek versi; otorisasi sudah di `authorize`. */
async function lockAdjustment(
  tx: PoolClient,
  scope: CompanyScope,
  input: { adjustmentId: unknown; expectedUpdatedAt: unknown },
): Promise<HeaderRow> {
  const { rows } = await tx.query<HeaderRow>(
    `SELECT ${HEADER_COLUMNS} FROM inventory_adjustments
      WHERE id = $1 AND company_id = $2 FOR UPDATE`,
    [String(input.adjustmentId).toLowerCase(), scope.companyId],
  );
  const h = rows[0];
  if (h === undefined) throw notFound(scope.correlationId, 'Adjustment');
  checkVersion(scope.correlationId, h.updated_at, String(input.expectedUpdatedAt));
  return h;
}

interface NormalLine {
  skuId: string;
  locationId: string;
  quantityDelta: string;
  fallbackUnitCost: string | null;
  note: string | null;
}

/** Validasi + normalisasi baris; lokasi kosong → default gudang. */
async function normalizeLines(
  tx: PoolClient,
  call: DomainCall,
  scope: CompanyScope,
  warehouseId: string,
  raw: unknown,
): Promise<NormalLine[]> {
  const errors = new FieldErrors();
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_LINES) {
    errors.add('lines', `1–${String(MAX_LINES)} baris`);
    errors.throwIfAny(scope.correlationId);
  }
  const locs = await warehouseLocations(tx, scope, warehouseId);
  const lines: NormalLine[] = [];
  const seen = new Set<string>();
  let wantsCost = false;
  (raw as unknown[]).forEach((value, i) => {
    const f = (k: string) => `lines.${String(i)}.${k}`;
    const l = (value ?? {}) as Record<string, unknown>;
    const skuId = checkUuidField(errors, f('skuId'), l.skuId);
    let locationId = locs.defaultId;
    if (l.locationId !== undefined && l.locationId !== null) {
      const loc = checkUuidField(errors, f('locationId'), l.locationId);
      if (loc !== null) {
        const known = locs.byId.get(loc);
        if (known === undefined) errors.add(f('locationId'), 'Lokasi bukan milik gudang ini');
        else if (!known.active) errors.add(f('locationId'), 'Lokasi tidak aktif');
        locationId = loc;
      }
    }
    const qty = checkDecimal(errors, f('quantityDelta'), l.quantityDelta, QTY_SCALE, 'nonzero');
    let cost: string | null = null;
    if (l.fallbackUnitCost !== undefined && l.fallbackUnitCost !== null) {
      wantsCost = true;
      cost = checkDecimal(
        errors,
        f('fallbackUnitCost'),
        l.fallbackUnitCost,
        COST_SCALE,
        'nonnegative',
      );
      if (qty !== null && (parseScaled(qty, QTY_SCALE) ?? 0n) < 0n) {
        errors.add(f('fallbackUnitCost'), 'Hanya untuk baris masuk (delta positif)');
      }
    }
    const note = checkNote(errors, f('note'), l.note, false);
    if (skuId !== null) {
      const key = `${skuId}|${locationId}`;
      if (seen.has(key)) errors.add(f('skuId'), 'SKU + lokasi ganda di dokumen ini');
      seen.add(key);
    }
    if (skuId !== null && qty !== null) {
      lines.push({ skuId, locationId, quantityDelta: qty, fallbackUnitCost: cost, note });
    }
  });
  errors.throwIfAny(scope.correlationId);
  // 3.1.14.2: hanya pemegang inventory.cost.set yang dapat memasukkan nilai pool baru.
  if (wantsCost) await requireWarehouseGrant(tx, call, scope, COST_SET, warehouseId);
  const rawLines = raw as { skuId?: unknown }[];
  await requireTrackedSkus(
    tx,
    scope,
    lines.map((x) => x.skuId),
    (id) =>
      `lines.${String(rawLines.findIndex((x) => String(x?.skuId ?? '').toLowerCase() === id))}.skuId`,
  );
  return lines;
}

async function insertLines(
  tx: PoolClient,
  scope: CompanyScope,
  adjustmentId: string,
  warehouseId: string,
  lines: readonly NormalLine[],
): Promise<void> {
  for (const l of lines) {
    await tx.query(
      `INSERT INTO inventory_adjustment_lines (id, tenant_id, company_id, adjustment_id, warehouse_id,
         sku_id, location_id, quantity_delta, fallback_unit_cost, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        uuidv7(),
        scope.tenantId,
        scope.companyId,
        adjustmentId,
        warehouseId,
        l.skuId,
        l.locationId,
        l.quantityDelta,
        l.fallbackUnitCost,
        l.note,
        scope.userId,
      ],
    );
  }
}

async function reread(
  tx: PoolClient,
  call: DomainCall,
  scope: CompanyScope,
  id: string,
): Promise<Adjustment> {
  const { rows } = await tx.query<HeaderRow>(
    `SELECT ${HEADER_COLUMNS} FROM inventory_adjustments WHERE id = $1 AND company_id = $2`,
    [id, scope.companyId],
  );
  return loadAdjustment(tx, call, scope, rows[0] as HeaderRow);
}

function checkReason(errors: FieldErrors, value: unknown): AdjustmentReason | null {
  if (typeof value !== 'string' || !(REASONS as readonly string[]).includes(value)) {
    errors.add('reason', `Salah satu dari ${REASONS.join(', ')}`);
    return null;
  }
  return value as AdjustmentReason;
}

// --- create / update / cancel ------------------------------------------------

export interface AdjustmentCreateInput {
  warehouseId: string;
  reason: AdjustmentReason;
  note?: string | null;
  documentDate?: string | null;
  lines: AdjustmentLineInput[];
  idempotencyKey: string;
}

/** `inventory.adjustment.create` — DRAFT + nomor `ADJ-{YYYY}-{6 digit}`. */
export function createAdjustment(
  call: DomainCall,
  input: AdjustmentCreateInput,
): Promise<Adjustment> {
  const { idempotencyKey, ...payload } = input;
  let warehouseId = '';
  return runMutation(
    call,
    {
      operation: 'inventory.adjustment.create',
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
      const reason = checkReason(errors, input.reason);
      const note = checkNote(errors, 'note', input.note, reason === 'OTHER');
      const date = checkDocumentDate(errors, input.documentDate, await companyToday(tx, scope));
      errors.throwIfAny(scope.correlationId);
      const lines = await normalizeLines(tx, call, scope, warehouseId, input.lines);
      const id = uuidv7();
      const number = await allocateNumber(tx, scope, 'INV_ADJ', date as string);
      await tx.query(
        `INSERT INTO inventory_adjustments (id, tenant_id, company_id, adjustment_number, warehouse_id,
           reason, note, document_date, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id,
          scope.tenantId,
          scope.companyId,
          number,
          warehouseId,
          reason,
          note,
          date,
          scope.userId,
        ],
      );
      await insertLines(tx, scope, id, warehouseId, lines);
      return { result: await reread(tx, call, scope, id) };
    },
  );
}

export interface AdjustmentUpdateInput {
  adjustmentId: string;
  expectedUpdatedAt: string;
  reason?: AdjustmentReason;
  note?: string | null;
  documentDate?: string | null;
  lines?: AdjustmentLineInput[];
  idempotencyKey: string;
}

/** `inventory.adjustment.update` — hanya DRAFT, hanya pembuat; `lines` = pengganti penuh. */
export function updateAdjustment(
  call: DomainCall,
  input: AdjustmentUpdateInput,
): Promise<Adjustment> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.adjustment.update',
      permission: null,
      idempotencyKey,
      payload,
      mapError: mapDocumentError,
      concurrency: 'inventory',
      authorize: authorizeAdjustment(call, input.adjustmentId, CREATE),
    },
    async (tx, scope) => {
      const h = await lockAdjustment(tx, scope, input);
      if (h.status !== 'DRAFT')
        throw invalidState(scope.correlationId, 'Hanya draf yang dapat diubah');
      if (h.created_by !== scope.userId) {
        throw forbidden(scope.correlationId, 'Hanya pembuat yang dapat mengubah draf');
      }
      const errors = new FieldErrors();
      const reason = input.reason === undefined ? h.reason : checkReason(errors, input.reason);
      const note =
        input.note === undefined
          ? h.note
          : checkNote(errors, 'note', input.note, reason === 'OTHER');
      if (input.note === undefined && reason === 'OTHER' && (h.note ?? '') === '') {
        errors.add('note', 'Wajib diisi');
      }
      const date =
        input.documentDate === undefined
          ? h.document_date
          : checkDocumentDate(errors, input.documentDate, await companyToday(tx, scope));
      errors.throwIfAny(scope.correlationId);
      if (input.lines !== undefined) {
        const lines = await normalizeLines(tx, call, scope, h.warehouse_id, input.lines);
        await tx.query(
          `DELETE FROM inventory_adjustment_lines WHERE adjustment_id = $1 AND company_id = $2`,
          [h.id, scope.companyId],
        );
        await insertLines(tx, scope, h.id, h.warehouse_id, lines);
      }
      await tx.query(
        `UPDATE inventory_adjustments SET reason = $3, note = $4, document_date = $5, updated_at = now()
          WHERE id = $1 AND company_id = $2`,
        [h.id, scope.companyId, reason, note, date],
      );
      return { result: await reread(tx, call, scope, h.id) };
    },
  );
}

export interface AdjustmentDecisionInput {
  adjustmentId: string;
  expectedUpdatedAt: string;
  idempotencyKey: string;
}

/** `inventory.adjustment.cancel` — DRAFT → CANCELLED, hanya pembuat, wajib alasan. */
export function cancelAdjustment(
  call: DomainCall,
  input: AdjustmentDecisionInput & { reason: string },
): Promise<Adjustment> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.adjustment.cancel',
      permission: null,
      idempotencyKey,
      payload,
      mapError: mapDocumentError,
      concurrency: 'inventory',
      authorize: authorizeAdjustment(call, input.adjustmentId, CREATE),
    },
    async (tx, scope) => {
      const h = await lockAdjustment(tx, scope, input);
      if (h.status !== 'DRAFT')
        throw invalidState(scope.correlationId, 'Hanya draf yang dapat dibatalkan');
      if (h.created_by !== scope.userId) {
        throw forbidden(scope.correlationId, 'Hanya pembuat yang dapat membatalkan draf');
      }
      const errors = new FieldErrors();
      const reason = checkNote(errors, 'reason', input.reason, true);
      errors.throwIfAny(scope.correlationId);
      await tx.query(
        `UPDATE inventory_adjustments SET status = 'CANCELLED', decision_reason = $3, updated_at = now()
          WHERE id = $1 AND company_id = $2`,
        [h.id, scope.companyId, reason],
      );
      await auditAdjustment(tx, scope, h, 'inventory.adjustment.cancelled', 'CANCELLED');
      return { result: await reread(tx, call, scope, h.id) };
    },
  );
}

// --- submit / approve / reject ----------------------------------------------

/** Audit transisi (`16` §2.2). */
async function auditAdjustment(
  tx: PoolClient,
  scope: CompanyScope,
  h: HeaderRow,
  action: AuditAction,
  status: AdjustmentStatus,
  extra: { readonly postingId?: string; readonly self?: boolean } = {},
): Promise<void> {
  const { rows } = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM inventory_adjustment_lines
      WHERE adjustment_id = $1 AND company_id = $2`,
    [h.id, scope.companyId],
  );
  await auditStaff(
    tx,
    scope,
    action,
    { type: 'inventory_adjustment', id: h.id },
    {
      before: { status: h.status },
      after: {
        status,
        number: h.adjustment_number,
        warehouseId: h.warehouse_id,
        lineCount: (rows[0] as { n: number }).n,
        ...(extra.postingId === undefined ? {} : { postingId: extra.postingId }),
      },
      flags: selfApprovedFlags(extra.self === true),
    },
  );
}

/** Posting dokumen (transaksi approve/submit), lalu event (kontrak 05 §3). */
async function postAdjustment(
  tx: PoolClient,
  scope: CompanyScope,
  h: HeaderRow,
): Promise<{ postingId: string; payloadLines: unknown[] }> {
  const { rows } = await tx.query<LineRow>(
    `SELECT id, sku_id, location_id, quantity_delta::text, fallback_unit_cost::text, note
       FROM inventory_adjustment_lines WHERE adjustment_id = $1 AND company_id = $2
      ORDER BY created_at, id`,
    [h.id, scope.companyId],
  );
  const result = await postInventory(tx, scope, {
    postingType: 'ADJUSTMENT',
    sourceType: 'INVENTORY_ADJUSTMENT',
    sourceId: h.id,
    idempotencyKey: `INV_ADJ:${h.id}`,
    documentDate: h.document_date,
    occurredAt: new Date().toISOString(),
    lines: rows.map((r) => {
      const delta = parseScaled(r.quantity_delta, QTY_SCALE) ?? 0n;
      const quantity = r.quantity_delta.replace(/^-/, '');
      return {
        warehouseId: h.warehouse_id,
        locationId: r.location_id,
        skuId: r.sku_id,
        movementType: delta > 0n ? ('ADJUSTMENT_IN' as const) : ('ADJUSTMENT_OUT' as const),
        quantity,
        ...(r.fallback_unit_cost === null ? {} : { fallbackUnitCost: r.fallback_unit_cost }),
      };
    }),
  });
  return {
    postingId: result.postingId,
    payloadLines: result.lines.map((l) => ({
      skuId: l.skuId,
      locationId: l.locationId,
      qtyDelta: l.quantityDelta,
      valueDelta: l.valueDelta,
    })),
  };
}

/** Submit: baris masuk ke pool tanpa riwayat biaya wajib punya fallbackUnitCost. */
async function requireFallbackCosts(
  tx: PoolClient,
  scope: CompanyScope,
  h: HeaderRow,
): Promise<void> {
  const { rows } = await tx.query<LineRow>(
    `SELECT id, sku_id, location_id, quantity_delta::text, fallback_unit_cost::text, note
       FROM inventory_adjustment_lines WHERE adjustment_id = $1 AND company_id = $2
      ORDER BY created_at, id`,
    [h.id, scope.companyId],
  );
  const errors = new FieldErrors();
  if (rows.length === 0) errors.add('lines', 'Minimal satu baris');
  const noHistory = await poolsWithoutCostHistory(
    tx,
    scope,
    h.warehouse_id,
    rows.filter((r) => (parseScaled(r.quantity_delta, QTY_SCALE) ?? 0n) > 0n).map((r) => r.sku_id),
  );
  rows.forEach((r, i) => {
    if (
      (parseScaled(r.quantity_delta, QTY_SCALE) ?? 0n) > 0n &&
      r.fallback_unit_cost === null &&
      noHistory.has(r.sku_id)
    ) {
      errors.add(
        `lines.${String(i)}.fallbackUnitCost`,
        'SKU ini belum punya biaya di gudang ini; isi unit cost',
      );
    }
  });
  errors.throwIfAny(scope.correlationId);
}

/** `inventory.adjustment.submit` — DRAFT → PENDING_APPROVAL, atau langsung POSTED. */
export function submitAdjustment(
  call: DomainCall,
  input: AdjustmentDecisionInput,
): Promise<Adjustment> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.adjustment.submit',
      permission: null,
      idempotencyKey,
      payload,
      mapError: mapDocumentError,
      concurrency: 'inventory',
      authorize: authorizeAdjustment(call, input.adjustmentId, CREATE),
    },
    async (tx, scope) => {
      const h = await lockAdjustment(tx, scope, input);
      if (h.status !== 'DRAFT')
        throw invalidState(scope.correlationId, 'Hanya draf yang dapat diajukan');
      await requireFallbackCosts(tx, scope, h);
      if (requiresApproval(scope)) {
        await tx.query(
          `UPDATE inventory_adjustments
              SET status = 'PENDING_APPROVAL', submitted_by = $3, submitted_at = now(), updated_at = now()
            WHERE id = $1 AND company_id = $2`,
          [h.id, scope.companyId, scope.userId],
        );
        await auditAdjustment(tx, scope, h, 'inventory.adjustment.submitted', 'PENDING_APPROVAL');
        return { result: await reread(tx, call, scope, h.id) };
      }
      const posted = await postAdjustment(tx, scope, h);
      await tx.query(
        `UPDATE inventory_adjustments
            SET status = 'POSTED', submitted_by = $3, submitted_at = now(), decided_by = $3,
                decided_at = now(), inventory_posting_id = $4, updated_at = now()
          WHERE id = $1 AND company_id = $2`,
        [h.id, scope.companyId, scope.userId, posted.postingId],
      );
      await auditAdjustment(tx, scope, h, 'inventory.adjustment.submitted', 'POSTED', {
        postingId: posted.postingId,
      });
      return {
        result: await reread(tx, call, scope, h.id),
        events: [postedEvent(h, posted)],
      };
    },
  );
}

function postedEvent(h: HeaderRow, posted: { postingId: string; payloadLines: unknown[] }) {
  return {
    eventName: 'inventory.adjustment.posted',
    aggregateType: 'inventory_adjustment',
    aggregateId: h.id,
    payload: {
      adjustmentId: h.id,
      adjustmentNumber: h.adjustment_number,
      postingId: posted.postingId,
      warehouseId: h.warehouse_id,
      reason: h.reason,
      lines: posted.payloadLines,
    },
  };
}

/** Maker-checker 3.1.2.4: `true` bila keputusan oleh pembuat yang satu-satunya pemegang. */
async function makerChecker(tx: PoolClient, scope: CompanyScope, h: HeaderRow): Promise<boolean> {
  if (h.created_by !== scope.userId) return false;
  const others = await countOtherWarehouseHolders(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    excludeUserIds: [scope.userId],
    permission: APPROVE,
    warehouseId: h.warehouse_id,
  });
  if (others > 0) throw forbidden(scope.correlationId, 'Adjustment harus diputuskan pengguna lain');
  return true;
}

/** `inventory.adjustment.approve` — PENDING_APPROVAL → POSTED (posting + jurnal). */
export function approveAdjustment(
  call: DomainCall,
  input: AdjustmentDecisionInput,
): Promise<Adjustment> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.adjustment.approve',
      permission: null,
      idempotencyKey,
      payload,
      mapError: mapDocumentError,
      concurrency: 'inventory',
      authorize: authorizeAdjustment(call, input.adjustmentId, APPROVE),
    },
    async (tx, scope) => {
      const h = await lockAdjustment(tx, scope, input);
      if (h.status !== 'PENDING_APPROVAL') {
        throw invalidState(scope.correlationId, 'Hanya adjustment yang menunggu persetujuan');
      }
      const self = await makerChecker(tx, scope, h);
      const posted = await postAdjustment(tx, scope, h);
      await tx.query(
        `UPDATE inventory_adjustments
            SET status = 'POSTED', decided_by = $3, decided_at = now(), self_approved = $4,
                inventory_posting_id = $5, updated_at = now()
          WHERE id = $1 AND company_id = $2`,
        [h.id, scope.companyId, scope.userId, self, posted.postingId],
      );
      await auditAdjustment(tx, scope, h, 'inventory.adjustment.approved', 'POSTED', {
        postingId: posted.postingId,
        self,
      });
      return {
        result: await reread(tx, call, scope, h.id),
        events: [postedEvent(h, posted)],
      };
    },
  );
}

/** `inventory.adjustment.reject` — PENDING_APPROVAL → REJECTED, aturan approver sama. */
export function rejectAdjustment(
  call: DomainCall,
  input: AdjustmentDecisionInput & { reason: string },
): Promise<Adjustment> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'inventory.adjustment.reject',
      permission: null,
      idempotencyKey,
      payload,
      mapError: mapDocumentError,
      concurrency: 'inventory',
      authorize: authorizeAdjustment(call, input.adjustmentId, APPROVE),
    },
    async (tx, scope) => {
      const h = await lockAdjustment(tx, scope, input);
      if (h.status !== 'PENDING_APPROVAL') {
        throw invalidState(scope.correlationId, 'Hanya adjustment yang menunggu persetujuan');
      }
      const errors = new FieldErrors();
      const reason = checkNote(errors, 'reason', input.reason, true);
      errors.throwIfAny(scope.correlationId);
      const self = await makerChecker(tx, scope, h);
      await tx.query(
        `UPDATE inventory_adjustments
            SET status = 'REJECTED', decided_by = $3, decided_at = now(), self_approved = $4,
                decision_reason = $5, updated_at = now()
          WHERE id = $1 AND company_id = $2`,
        [h.id, scope.companyId, scope.userId, self, reason],
      );
      await auditAdjustment(tx, scope, h, 'inventory.adjustment.rejected', 'REJECTED');
      return { result: await reread(tx, call, scope, h.id) };
    },
  );
}

// --- read -------------------------------------------------------------------

/** `inventory.adjustment.get` — `inventory.read` untuk gudang dokumen. */
export function getAdjustment(
  call: DomainCall,
  input: { adjustmentId: string },
): Promise<Adjustment> {
  return runDocumentRead(call, async (tx, scope) => {
    const set = await warehouseSet(tx, call.ctx, scope, 'inventory.read');
    if (set === undefined)
      throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
    const raw = input.adjustmentId;
    if (typeof raw !== 'string' || !isUuid(raw)) throw notFound(scope.correlationId, 'Adjustment');
    const { rows } = await tx.query<HeaderRow>(
      `SELECT ${HEADER_COLUMNS} FROM inventory_adjustments WHERE id = $1 AND company_id = $2`,
      [raw.toLowerCase(), scope.companyId],
    );
    const h = rows[0];
    if (h === undefined) throw notFound(scope.correlationId, 'Adjustment');
    if (!covers(set, h.warehouse_id))
      throw forbidden(scope.correlationId, 'Tidak berhak atas gudang ini');
    return loadAdjustment(tx, call, scope, h);
  });
}

/** `inventory.adjustment.list` — keyset `id DESC`, difilter himpunan gudang. */
export function listAdjustments(
  call: DomainCall,
  input: { warehouseId?: string; status?: string; cursor?: string; limit?: number } = {},
): Promise<Page<AdjustmentSummary>> {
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
    const { rows } = await tx.query<HeaderRow & { line_count: number }>(
      `SELECT ${HEADER_COLUMNS},
              (SELECT count(*)::int FROM inventory_adjustment_lines l
                WHERE l.adjustment_id = a.id AND l.company_id = a.company_id) AS line_count
         FROM inventory_adjustments a
        WHERE a.company_id = $1
          AND ($2::uuid[] IS NULL OR a.warehouse_id = ANY ($2::uuid[]))
          AND ($3::uuid IS NULL OR a.warehouse_id = $3)
          AND ($4::text IS NULL OR a.status = $4)
          AND ($5::uuid IS NULL OR a.id < $5)
        ORDER BY a.id DESC LIMIT $6`,
      [scope.companyId, set === null ? null : [...set], warehouseId, status, cursor, limit + 1],
    );
    const page = rows.slice(0, limit);
    return {
      items: page.map((r) => ({ ...headerOf(r), lineCount: r.line_count })),
      nextCursor: rows.length > limit ? (page[page.length - 1] as HeaderRow).id : null,
    };
  });
}
