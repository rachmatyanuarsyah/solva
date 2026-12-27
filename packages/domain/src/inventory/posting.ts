/**
 * Mesin posting inventory — R1a S3a (kontrak R1a `04` §5, 3.1.12.4, 3.1.14).
 *
 * `postInventory(tx, scope, request)` berjalan di transaksi PEMANGGIL; ia tidak
 * membuka, mengulang, atau mengatur timeout transaksi (§5.5 — itu tugas
 * `runInventoryUnit`). Urutan langkah dikunci di §5.3.
 *
 * Port periode dan jurnal milik modul Accounting. Implementasi produksi ada di
 * `gl-ports.ts` (kontrak 04 §5.6, 11 §5): ADJUSTMENT/STOCK_COUNT (dan reversal-nya)
 * menulis jurnal P-12/P-13, ISSUE menulis P-03, RECEIPT (dan reversal-nya) P-08; jenis lain
 * tetap ditolak `ACCOUNT_MAPPING_MISSING` sebelum menulis apa pun (S10). Factory ber-port
 * `createInventoryPoster` hanya diekspor lewat `@solva/domain/testing`; database
 * menegakkan hal yang sama lewat constraint trigger `inventory_posting_gl_required`.
 */
import type { PoolClient } from 'pg';
import { AppError, requestHash, uuidv7 } from '@solva/shared';
import { lockSkusForInventory } from '../catalog/inventory-lock.js';
import { appendEvents } from '../outbox/outbox.js';
import { PRODUCTION_PORTS } from './gl-ports.js';
import {
  COST_SCALE,
  QTY_SCALE,
  VALUE_SCALE,
  averageOf,
  formatScaled,
  normalizeDecimal,
  parseScaled,
  valueOf,
} from './decimal.js';

// ---------------------------------------------------------------------------
// Tipe
// ---------------------------------------------------------------------------

export type InventoryPostingType =
  'ADJUSTMENT' | 'STOCK_COUNT' | 'ISSUE' | 'RECEIPT' | 'OPENING_BALANCE' | 'REVERSAL';

export type InventoryMovementType =
  'ADJUSTMENT_IN' | 'ADJUSTMENT_OUT' | 'ISSUE_OUT' | 'RECEIPT_IN' | 'OPENING_IN';

export interface InventoryPostingLine {
  readonly sourceLineId?: string;
  readonly warehouseId: string;
  readonly locationId?: string;
  readonly skuId: string;
  readonly movementType: InventoryMovementType;
  /** > 0; arah dari `movementType`. */
  readonly quantity: string;
  /** Wajib untuk RECEIPT_IN/OPENING_IN; dilarang untuk keluar. */
  readonly inValue?: string;
  /** ADJUSTMENT_IN ke pool tanpa average cost (3.1.14.2). */
  readonly unitCost?: string;
  /**
   * S3b (kontrak 04 §5.1, DEF-R1A-42): ADJUSTMENT_IN; dipakai hanya bila pool belum
   * pernah punya riwayat biaya saat dikunci, selain itu diabaikan (average cost).
   */
  readonly fallbackUnitCost?: string;
  readonly consumeReservationId?: string;
}

export interface InventoryPostingRequest {
  readonly postingType: InventoryPostingType;
  readonly sourceType: string;
  readonly sourceId: string;
  readonly idempotencyKey: string;
  /** YYYY-MM-DD, zona waktu company. */
  readonly documentDate: string;
  /** ISO 8601 dengan zona waktu. */
  readonly occurredAt: string;
  readonly lines: readonly InventoryPostingLine[];
  readonly reversalOfPostingId?: string;
}

export interface InventoryPostingResultLine {
  readonly movementId: string;
  readonly costLedgerId: string;
  readonly warehouseId: string;
  readonly locationId: string;
  readonly skuId: string;
  readonly quantityDelta: string;
  readonly valueDelta: string;
  readonly averageCostAfter: string;
}

export interface InventoryPostingResult {
  readonly postingId: string;
  readonly effectivePeriodId: string;
  readonly replayed: boolean;
  readonly lines: readonly InventoryPostingResultLine[];
}

export interface PostingScope {
  readonly tenantId: string;
  readonly companyId: string;
  readonly userId: string;
  readonly correlationId: string;
}

/** Baris yang sudah dihitung, diteruskan ke port jurnal. */
export interface PostedLine {
  readonly movementId: string;
  readonly costLedgerId: string;
  readonly warehouseId: string;
  readonly skuId: string;
  readonly movementType: string;
  readonly quantityDelta: string;
  readonly valueDelta: string;
}

export interface GlOutcome {
  readonly postingPurpose: string;
  readonly journalEntryId: string | null;
  readonly skipReason: 'NO_GL_IMPACT' | null;
}

/**
 * Port Accounting (kontrak 04 §5.2). S3b memperluas input: data posting asal untuk
 * REVERSAL diisi mesin inventory, sehingga Accounting tidak membaca tabel inventory
 * (architecture 7.4).
 */
export interface InventoryPostingPorts {
  resolvePostingPeriod(
    tx: PoolClient,
    input: {
      readonly scope: PostingScope;
      readonly postingType: InventoryPostingType;
      readonly documentDate: string;
      readonly reversalOfPostingId?: string;
      readonly originPostingType?: InventoryPostingType;
    },
  ): Promise<string>;
  writeInventoryJournal(
    tx: PoolClient,
    input: {
      readonly scope: PostingScope;
      readonly postingId: string;
      readonly postingType: InventoryPostingType;
      readonly documentDate: string;
      readonly effectivePeriodId: string;
      readonly lines: readonly PostedLine[];
      readonly reversalOfPostingId?: string;
      readonly originPostingType?: InventoryPostingType;
      readonly originGlOutcomes?: readonly GlOutcome[];
    },
  ): Promise<readonly GlOutcome[]>;
}

// ---------------------------------------------------------------------------
// Validasi dan normalisasi
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const POSTING_TYPES: readonly InventoryPostingType[] = [
  'ADJUSTMENT',
  'STOCK_COUNT',
  'ISSUE',
  'RECEIPT',
  'OPENING_BALANCE',
  'REVERSAL',
];
const MOVEMENT_TYPES: readonly InventoryMovementType[] = [
  'ADJUSTMENT_IN',
  'ADJUSTMENT_OUT',
  'ISSUE_OUT',
  'RECEIPT_IN',
  'OPENING_IN',
];
const isInbound = (t: string): boolean => t.endsWith('_IN');

class Errors {
  private readonly map: Record<string, string[]> = {};
  add(field: string, message: string): void {
    (this.map[field] ??= []).push(message);
  }
  throwIfAny(correlationId: string): void {
    if (Object.keys(this.map).length > 0) {
      throw new AppError('VALIDATION_FAILED', 'Input posting tidak sah', correlationId, {
        fieldErrors: this.map,
      });
    }
  }
}

function validateShape(req: InventoryPostingRequest, correlationId: string): void {
  const e = new Errors();
  if (!POSTING_TYPES.includes(req.postingType))
    e.add('postingType', 'Jenis posting tidak didukung');
  if (
    typeof req.sourceType !== 'string' ||
    req.sourceType.length === 0 ||
    req.sourceType.length > 64
  ) {
    e.add('sourceType', 'Wajib, maksimal 64 karakter');
  }
  if (!UUID_RE.test(req.sourceId)) e.add('sourceId', 'UUID tidak sah');
  if (
    typeof req.idempotencyKey !== 'string' ||
    req.idempotencyKey.length < 1 ||
    req.idempotencyKey.length > 200
  ) {
    e.add('idempotencyKey', 'Wajib, 1–200 karakter');
  }
  if (
    !DATE_RE.test(req.documentDate) ||
    Number.isNaN(Date.parse(`${req.documentDate}T00:00:00Z`))
  ) {
    e.add('documentDate', 'Format YYYY-MM-DD');
  }
  if (!INSTANT_RE.test(req.occurredAt) || Number.isNaN(Date.parse(req.occurredAt))) {
    e.add('occurredAt', 'ISO 8601 dengan zona waktu');
  }
  if (req.postingType === 'REVERSAL') {
    if (req.reversalOfPostingId === undefined || !UUID_RE.test(req.reversalOfPostingId)) {
      e.add('reversalOfPostingId', 'Wajib untuk REVERSAL');
    }
    if (req.lines.length > 0)
      e.add('lines', 'REVERSAL menurunkan baris dari posting asal; kosongkan');
    e.throwIfAny(correlationId);
    return;
  }
  if (req.reversalOfPostingId !== undefined) e.add('reversalOfPostingId', 'Hanya untuk REVERSAL');
  if (!Array.isArray(req.lines) || req.lines.length === 0) e.add('lines', 'Minimal satu baris');
  // Saldo awal adalah satu dokumen sekali per company (`14` §3.4).
  const maxLines = req.postingType === 'OPENING_BALANCE' ? 1000 : 500;
  if (req.lines.length > maxLines) e.add('lines', `Maksimal ${String(maxLines)} baris`);
  req.lines.forEach((l, i) => {
    const f = (name: string): string => `lines.${i}.${name}`;
    if (!UUID_RE.test(l.warehouseId)) e.add(f('warehouseId'), 'UUID tidak sah');
    if (l.locationId !== undefined && !UUID_RE.test(l.locationId))
      e.add(f('locationId'), 'UUID tidak sah');
    if (!UUID_RE.test(l.skuId)) e.add(f('skuId'), 'UUID tidak sah');
    if (l.sourceLineId !== undefined && !UUID_RE.test(l.sourceLineId))
      e.add(f('sourceLineId'), 'UUID tidak sah');
    if (!MOVEMENT_TYPES.includes(l.movementType))
      e.add(f('movementType'), 'Jenis movement tidak didukung');
    const q = parseScaled(l.quantity, QTY_SCALE);
    if (q === null || q <= 0n)
      e.add(f('quantity'), 'Desimal > 0, maksimal 6 angka di belakang koma');
    const inbound = isInbound(l.movementType);
    const needsValue = l.movementType === 'RECEIPT_IN' || l.movementType === 'OPENING_IN';
    if (needsValue) {
      const v = l.inValue === undefined ? null : parseScaled(l.inValue, VALUE_SCALE);
      if (v === null || v < 0n)
        e.add(f('inValue'), 'Wajib, desimal ≥ 0, maksimal 4 angka di belakang koma');
    } else if (l.inValue !== undefined) {
      e.add(f('inValue'), 'Hanya untuk RECEIPT_IN/OPENING_IN');
    }
    if (l.unitCost !== undefined) {
      if (l.movementType !== 'ADJUSTMENT_IN') e.add(f('unitCost'), 'Hanya untuk ADJUSTMENT_IN');
      const c = parseScaled(l.unitCost, COST_SCALE);
      if (c === null || c < 0n)
        e.add(f('unitCost'), 'Desimal ≥ 0, maksimal 8 angka di belakang koma');
    }
    if (l.fallbackUnitCost !== undefined) {
      if (l.movementType !== 'ADJUSTMENT_IN')
        e.add(f('fallbackUnitCost'), 'Hanya untuk ADJUSTMENT_IN');
      if (l.unitCost !== undefined) e.add(f('fallbackUnitCost'), 'Eksklusif dengan unitCost');
      const c = parseScaled(l.fallbackUnitCost, COST_SCALE);
      if (c === null || c < 0n)
        e.add(f('fallbackUnitCost'), 'Desimal ≥ 0, maksimal 8 angka di belakang koma');
    }
    if (l.consumeReservationId !== undefined) {
      if (l.movementType !== 'ISSUE_OUT') e.add(f('consumeReservationId'), 'Hanya untuk ISSUE_OUT');
      if (!UUID_RE.test(l.consumeReservationId)) e.add(f('consumeReservationId'), 'UUID tidak sah');
    }
    if (inbound && l.consumeReservationId !== undefined)
      e.add(f('consumeReservationId'), 'Tidak untuk masuk');
  });
  e.throwIfAny(correlationId);
}

/** Instan kanonik UTC dengan presisi mikrodetik (regex menerima ≤ 6 digit). */
function canonicalInstant(value: string): string {
  const fraction = /T\d{2}:\d{2}:\d{2}\.(\d{1,6})/.exec(value)?.[1] ?? '';
  return new Date(value).toISOString().replace(/\.\d{3}Z$/, `.${fraction.padEnd(6, '0')}Z`);
}

interface NormalLine extends InventoryPostingLine {
  /** `''` = `ISSUE_OUT` tanpa lokasi: dipilih di bawah lock pool (DEC-R1A-44). */
  readonly locationId: string;
}

const picksLocation = (l: { movementType: string; locationId?: string }): boolean =>
  l.movementType === 'ISSUE_OUT' && (l.locationId === undefined || l.locationId === '');

/** Isi lokasi default (kecuali `ISSUE_OUT`, dipilih saat eksekusi), lalu hash kanonik (§5.1). */
async function normalize(
  tx: PoolClient,
  req: InventoryPostingRequest,
): Promise<{ lines: NormalLine[]; hash: string }> {
  const missing = [
    ...new Set(
      req.lines
        .filter((l) => l.locationId === undefined && !picksLocation(l))
        .map((l) => l.warehouseId),
    ),
  ];
  const defaults = new Map<string, string>();
  if (missing.length > 0) {
    const { rows } = await tx.query<{ warehouse_id: string; id: string }>(
      `SELECT warehouse_id, id FROM warehouse_locations
        WHERE warehouse_id = ANY($1::uuid[]) AND is_default AND status = 'ACTIVE'`,
      [missing],
    );
    for (const r of rows) defaults.set(r.warehouse_id, r.id);
  }
  const lines: NormalLine[] = req.lines.map((l) => ({
    ...l,
    locationId: picksLocation(l) ? '' : (l.locationId ?? defaults.get(l.warehouseId) ?? ''),
  }));
  const canonicalLines = lines
    .map((l) => ({
      sourceLineId: l.sourceLineId?.toLowerCase() ?? null,
      warehouseId: l.warehouseId.toLowerCase(),
      locationId: l.locationId.toLowerCase(),
      skuId: l.skuId.toLowerCase(),
      movementType: l.movementType,
      quantity: normalizeDecimal(l.quantity, QTY_SCALE),
      inValue: l.inValue === undefined ? null : normalizeDecimal(l.inValue, VALUE_SCALE),
      unitCost: l.unitCost === undefined ? null : normalizeDecimal(l.unitCost, COST_SCALE),
      consumeReservationId: l.consumeReservationId?.toLowerCase() ?? null,
      ...(l.fallbackUnitCost === undefined
        ? {}
        : { fallbackUnitCost: normalizeDecimal(l.fallbackUnitCost, COST_SCALE) }),
    }))
    // Urut berdasarkan seluruh isi baris: hasil tidak bergantung urutan input.
    .map((l) => ({ l, key: JSON.stringify(l) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((x) => x.l);
  const hash = requestHash({
    postingType: req.postingType,
    sourceType: req.sourceType,
    sourceId: req.sourceId.toLowerCase(),
    documentDate: req.documentDate,
    occurredAt: canonicalInstant(req.occurredAt),
    lines: canonicalLines,
    reversalOfPostingId: req.reversalOfPostingId?.toLowerCase() ?? null,
  });
  return { lines, hash };
}

// ---------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------

async function findExisting(
  tx: PoolClient,
  req: InventoryPostingRequest,
  companyId: string,
): Promise<{ id: string; request_hash: string; effective_period_id: string } | undefined> {
  const { rows } = await tx.query<{
    id: string;
    request_hash: string;
    effective_period_id: string;
  }>(
    `SELECT id, request_hash, effective_period_id FROM inventory_postings
      WHERE company_id = $3 AND posting_type = $1 AND idempotency_key = $2`,
    [req.postingType, req.idempotencyKey, companyId],
  );
  return rows[0];
}

/** Bangun ulang hasil dari ledger (deterministik; ledger insert-only). §5.4. */
async function rebuildResult(
  tx: PoolClient,
  companyId: string,
  postingId: string,
  effectivePeriodId: string,
): Promise<InventoryPostingResult> {
  const { rows } = await tx.query<{
    movement_id: string;
    cost_ledger_id: string;
    warehouse_id: string;
    location_id: string;
    sku_id: string;
    quantity_delta: string;
    value_delta: string;
    average_cost_after: string;
  }>(
    `SELECT m.id AS movement_id, c.id::text AS cost_ledger_id, m.warehouse_id, m.location_id, m.sku_id,
            m.quantity_delta::text, c.value_delta::text, c.average_cost_after::text
       FROM inventory_movements m
       JOIN inventory_cost_ledger c ON c.inventory_movement_id = m.id
      WHERE m.inventory_posting_id = $1 AND m.company_id = $2
      ORDER BY c.id`,
    [postingId, companyId],
  );
  return {
    postingId,
    effectivePeriodId,
    replayed: true,
    lines: rows.map((r) => ({
      movementId: r.movement_id,
      costLedgerId: r.cost_ledger_id,
      warehouseId: r.warehouse_id,
      locationId: r.location_id,
      skuId: r.sku_id,
      quantityDelta: r.quantity_delta,
      valueDelta: r.value_delta,
      averageCostAfter: r.average_cost_after,
    })),
  };
}

// ---------------------------------------------------------------------------
// Mesin
// ---------------------------------------------------------------------------

interface Pool6 {
  key: string;
  warehouseId: string;
  skuId: string;
  onHand: bigint;
  reserved: bigint;
  value: bigint;
  avg: bigint;
  avgBefore: bigint;
  hasCostHistory: boolean;
  /** Riwayat biaya saat pool dikunci (sebelum baris posting ini). */
  hadCostHistoryAtLock: boolean;
  /** Pembalikan mengosongkan pool yang tidak punya riwayat biaya lain (`13` §5.3). */
  costHistoryReset: boolean;
  isTransit: boolean;
  costBalanceId: string;
}

interface PlannedLine {
  line: NormalLine;
  movementType: string;
  qtyDelta: bigint;
  valueDelta: bigint;
  unitCost: bigint | null;
  reversalOfMovementId: string | null;
  reversalOfCostLedgerId: string | null;
  /** Keadaan pool SETELAH baris ini (per langkah, catatan 1 review #97). */
  qtyAfter: bigint;
  valueAfter: bigint;
  avgAfter: bigint;
}

const poolKey = (w: string, s: string): string => `${w}|${s}`;

function insufficient(correlationId: string, warehouseId: string, skuId: string): AppError {
  return new AppError('INSUFFICIENT_STOCK', 'Stok tidak mencukupi', correlationId, {
    warehouseId,
    skuId,
  });
}

const lower = (v: string | undefined): string | undefined => v?.toLowerCase();

function normalizeIds(req: InventoryPostingRequest): InventoryPostingRequest {
  return {
    ...req,
    sourceId: req.sourceId.toLowerCase(),
    ...(req.reversalOfPostingId === undefined
      ? {}
      : { reversalOfPostingId: req.reversalOfPostingId.toLowerCase() }),
    lines: req.lines.map((l) => ({
      ...l,
      warehouseId: l.warehouseId.toLowerCase(),
      skuId: l.skuId.toLowerCase(),
      ...(l.locationId === undefined ? {} : { locationId: lower(l.locationId) as string }),
      ...(l.sourceLineId === undefined ? {} : { sourceLineId: lower(l.sourceLineId) as string }),
      ...(l.consumeReservationId === undefined
        ? {}
        : { consumeReservationId: lower(l.consumeReservationId) as string }),
    })),
  };
}

/** Factory ber-port. HANYA untuk `@solva/domain/testing` dan wiring produksi di bawah. */
export function createInventoryPoster(ports: InventoryPostingPorts) {
  return async function postInventoryWith(
    tx: PoolClient,
    scope: PostingScope,
    rawReq: InventoryPostingRequest,
  ): Promise<InventoryPostingResult> {
    validateShape(rawReq, scope.correlationId);
    // Semua id dinormalkan sekali di sini (B2 review #97): Map/Set/pembandingan
    // string di bawah konsisten dengan id dari database (selalu huruf kecil).
    const req = normalizeIds(rawReq);

    // Baris REVERSAL diturunkan dari posting asal (di bawah lock, langkah 6).
    let lines: NormalLine[] = [];
    let hash: string;
    if (req.postingType === 'REVERSAL') {
      hash = requestHash({
        postingType: req.postingType,
        sourceType: req.sourceType,
        sourceId: req.sourceId.toLowerCase(),
        documentDate: req.documentDate,
        occurredAt: canonicalInstant(req.occurredAt),
        lines: [],
        reversalOfPostingId: req.reversalOfPostingId?.toLowerCase() ?? null,
      });
    } else {
      ({ lines, hash } = await normalize(tx, req));
    }

    // 1. Replay lebih dulu — tanpa memanggil port apa pun.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const existing = await findExisting(tx, req, scope.companyId);
      if (existing !== undefined) {
        if (existing.request_hash !== hash) {
          throw new AppError(
            'IDEMPOTENCY_CONFLICT',
            'Kunci idempotency dipakai untuk permintaan berbeda',
            scope.correlationId,
          );
        }
        return rebuildResult(tx, scope.companyId, existing.id, existing.effective_period_id);
      }

      // 2. Validasi lokasi default terisi (baris non-reversal).
      const e = new Errors();
      const seen = new Set<string>();
      lines.forEach((l, i) => {
        if (l.locationId === '' && !picksLocation(l))
          e.add(`lines.${i}.locationId`, 'Gudang tanpa lokasi default ACTIVE');
        // Satu movement per (gudang, lokasi, SKU, jenis) per posting (unique key 9.6).
        const k = `${l.warehouseId}|${l.locationId}|${l.skuId}|${l.movementType}`.toLowerCase();
        if (seen.has(k))
          e.add(`lines.${i}`, 'Baris ganda untuk gudang, lokasi, SKU, dan jenis yang sama');
        seen.add(k);
      });
      e.throwIfAny(scope.correlationId);

      // 3. Periode efektif. REVERSAL: jenis posting asal dibaca lebih dulu (SELECT
      //    biasa) agar port dapat menolak jenis yang belum didukung tanpa baris
      //    tertinggal (kontrak 04 §5.2).
      let originPostingType: InventoryPostingType | undefined;
      if (req.postingType === 'REVERSAL') {
        const { rows: o } = await tx.query<{ posting_type: string }>(
          `SELECT posting_type FROM inventory_postings WHERE id = $1 AND company_id = $2`,
          [req.reversalOfPostingId, scope.companyId],
        );
        if (o[0] === undefined) {
          throw new AppError('NOT_FOUND', 'Posting asal tidak ditemukan', scope.correlationId);
        }
        if (o[0].posting_type === 'REVERSAL') {
          throw new AppError(
            'REVERSAL_NOT_ALLOWED',
            'Reversal tidak dapat dibalik lagi',
            scope.correlationId,
          );
        }
        originPostingType = o[0].posting_type as InventoryPostingType;
      }
      const effectivePeriodId = await ports.resolvePostingPeriod(tx, {
        scope,
        postingType: req.postingType,
        documentDate: req.documentDate,
        ...(req.reversalOfPostingId === undefined
          ? {}
          : { reversalOfPostingId: req.reversalOfPostingId }),
        ...(originPostingType === undefined ? {} : { originPostingType }),
      });

      // 4. Header (klaim idempotency). Nol baris = request bersamaan menang.
      const postingId = uuidv7();
      const inserted = await tx.query(
        `INSERT INTO inventory_postings (id, tenant_id, company_id, posting_type, source_type, source_id,
           idempotency_key, request_hash, occurred_at, document_date, effective_period_id,
           reversal_of_posting_id, created_by, correlation_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (tenant_id, company_id, posting_type, idempotency_key) DO NOTHING`,
        [
          postingId,
          scope.tenantId,
          scope.companyId,
          req.postingType,
          req.sourceType,
          req.sourceId,
          req.idempotencyKey,
          hash,
          req.occurredAt,
          req.documentDate,
          effectivePeriodId,
          req.reversalOfPostingId ?? null,
          scope.userId,
          scope.correlationId,
        ],
      );
      if (inserted.rowCount === 0) continue;

      return execute(tx, scope, req, postingId, effectivePeriodId, lines, ports, originPostingType);
    }
    throw new AppError(
      'CONFLICT',
      'Klaim idempotency posting bentrok; ulangi',
      scope.correlationId,
    );
  };
}

/**
 * Per pool: average sesudah baris ledger terakhir yang bukan reversal dan belum dibalik; pool tanpa
 * baris seperti itu dianggap belum pernah punya average cost dan tidak ada di hasil.
 */
async function averagesBeforeReversed(
  tx: PoolClient,
  pools: readonly Pool6[],
  reversing: readonly { readonly costLedgerId: string }[],
): Promise<Map<string, bigint>> {
  if (pools.length === 0) return new Map();
  const { rows } = await tx.query<{ warehouse_id: string; sku_id: string; avg: string }>(
    `SELECT x.warehouse_id, x.sku_id, prior.average_cost_after::text AS avg
       FROM unnest($1::uuid[], $2::uuid[]) AS x(warehouse_id, sku_id)
      CROSS JOIN LATERAL (
        SELECT c.average_cost_after FROM inventory_cost_ledger c
         WHERE c.company_id = nullif(current_setting('app.company_id', true), '')::uuid
           AND c.warehouse_id = x.warehouse_id AND c.sku_id = x.sku_id
           AND c.transaction_type <> 'REVERSAL' AND c.id <> ALL($3::bigint[])
           AND NOT EXISTS (SELECT 1 FROM inventory_cost_ledger r
                            WHERE r.company_id = c.company_id AND r.warehouse_id = c.warehouse_id
                              AND r.sku_id = c.sku_id AND r.reversal_of_id = c.id)
         ORDER BY c.id DESC LIMIT 1) prior`,
    [
      pools.map((p) => p.warehouseId),
      pools.map((p) => p.skuId),
      reversing.map((r) => r.costLedgerId),
    ],
  );
  return new Map(
    rows.map((r) => [poolKey(r.warehouse_id, r.sku_id), parseScaled(r.avg, COST_SCALE) ?? 0n]),
  );
}

interface LocationDelta {
  readonly warehouseId: string;
  readonly locationId: string;
  readonly skuId: string;
  readonly qty: string;
}
const isOut = (r: LocationDelta): boolean => r.qty.startsWith('-');

/**
 * Saldo per lokasi untuk baris searah dengan lokasi + SKU unik. Keluar memakai UPDATE: baris INSERT
 * ber-qty negatif akan melanggar CHECK sebelum ON CONFLICT dievaluasi.
 */
async function applyLocationDeltas(
  tx: PoolClient,
  scope: PostingScope,
  group: readonly LocationDelta[],
): Promise<void> {
  const args = [
    scope.tenantId,
    scope.companyId,
    group.map((r) => r.warehouseId),
    group.map((r) => r.locationId),
    group.map((r) => r.skuId),
    group.map((r) => r.qty),
  ];
  if (!isOut(group[0] as LocationDelta)) {
    await tx.query(
      `INSERT INTO inventory_balance_details (id, tenant_id, company_id, warehouse_id, location_id,
         sku_id, quantity_on_hand)
       SELECT x.id, $1, $2, x.warehouse_id, x.location_id, x.sku_id, x.qty
         FROM unnest($3::uuid[], $4::uuid[], $5::uuid[], $6::numeric[], $7::uuid[])
           AS x(warehouse_id, location_id, sku_id, qty, id)
       ON CONFLICT ON CONSTRAINT inventory_balance_details_grain_uq
         DO UPDATE SET quantity_on_hand = inventory_balance_details.quantity_on_hand + EXCLUDED.quantity_on_hand,
                       updated_at = now()`,
      [...args, group.map(() => uuidv7())],
    );
    return;
  }
  // Diperiksa lebih dulu, di bawah lock pool, supaya galat menyebut baris pertama yang kurang.
  const { rows } = await tx.query<{ location_id: string; sku_id: string; q: string }>(
    `SELECT d.location_id, d.sku_id, d.quantity_on_hand::text AS q FROM inventory_balance_details d
       JOIN unnest($3::uuid[], $4::uuid[], $5::uuid[]) AS x(warehouse_id, location_id, sku_id)
         ON d.warehouse_id = x.warehouse_id AND d.location_id = x.location_id
        AND d.sku_id = x.sku_id
      WHERE d.tenant_id = $1 AND d.company_id = $2
        AND d.lot_id IS NULL AND d.stock_transfer_id IS NULL`,
    args.slice(0, 5),
  );
  const held = new Map(
    rows.map((r) => [`${r.location_id}|${r.sku_id}`, parseScaled(r.q, QTY_SCALE) ?? 0n]),
  );
  const short = group.find(
    (r) =>
      (held.get(`${r.locationId}|${r.skuId}`) ?? 0n) + (parseScaled(r.qty, QTY_SCALE) ?? 0n) < 0n,
  );
  if (short !== undefined) throw insufficient(scope.correlationId, short.warehouseId, short.skuId);
  await tx.query(
    `UPDATE inventory_balance_details d
        SET quantity_on_hand = d.quantity_on_hand + x.qty, updated_at = now()
       FROM unnest($3::uuid[], $4::uuid[], $5::uuid[], $6::numeric[])
         AS x(warehouse_id, location_id, sku_id, qty)
      WHERE d.tenant_id = $1 AND d.company_id = $2 AND d.warehouse_id = x.warehouse_id
        AND d.location_id = x.location_id AND d.sku_id = x.sku_id
        AND d.lot_id IS NULL AND d.stock_transfer_id IS NULL`,
    args,
  );
}

async function execute(
  tx: PoolClient,
  scope: PostingScope,
  req: InventoryPostingRequest,
  postingId: string,
  effectivePeriodId: string,
  requestLines: NormalLine[],
  ports: InventoryPostingPorts,
  originPostingType: InventoryPostingType | undefined,
): Promise<InventoryPostingResult> {
  const cid = scope.correlationId;

  // Reversal: turunkan baris dari posting asal.
  let lines = requestLines;
  let reversalSource: Map<
    string,
    { movementId: string; costLedgerId: string; qty: bigint; value: bigint }
  > | null = null;
  if (req.postingType === 'REVERSAL') {
    // Serialisasi reversal atas posting asal yang sama (B1 review #97): tanpa ini
    // dua reversal paralel (key berbeda) sama-sama lolos cek "sudah dibalik".
    // `app_rw` tidak punya UPDATE di header, jadi FOR UPDATE tidak bisa dipakai.
    // `::uuid::text` menormalkan huruf besar/kecil (B1-bis review #97).
    await tx.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('inventory_reversal:' || $1::uuid::text, 0))`,
      [req.reversalOfPostingId],
    );
    const { rows: orig } = await tx.query<{
      movement_id: string;
      cost_ledger_id: string;
      warehouse_id: string;
      location_id: string;
      sku_id: string;
      quantity_delta: string;
      value_delta: string;
      posting_type: string;
    }>(
      `SELECT m.id AS movement_id, c.id::text AS cost_ledger_id, m.warehouse_id, m.location_id, m.sku_id,
              m.quantity_delta::text, c.value_delta::text, p.posting_type
         FROM inventory_postings p
         JOIN inventory_movements m ON m.inventory_posting_id = p.id
         JOIN inventory_cost_ledger c ON c.inventory_movement_id = m.id
        WHERE p.id = $1 AND p.company_id = $2
        ORDER BY c.id DESC`,
      [req.reversalOfPostingId, scope.companyId],
    );
    if (orig.length === 0) throw new AppError('NOT_FOUND', 'Posting asal tidak ditemukan', cid);
    if (orig[0]?.posting_type === 'REVERSAL') {
      throw new AppError('REVERSAL_NOT_ALLOWED', 'Reversal tidak dapat dibalik lagi', cid);
    }
    const { rows: already } = await tx.query(
      `SELECT 1 FROM inventory_postings WHERE reversal_of_posting_id = $1 AND id <> $2`,
      [req.reversalOfPostingId, postingId],
    );
    if (already.length > 0)
      throw new AppError('REVERSAL_NOT_ALLOWED', 'Posting sudah dibalik', cid);
    // Unique key movement (9.6) memuat movement_type; semua baris reversal bertipe
    // REVERSAL, jadi dua movement asal pada gudang+lokasi+SKU yang sama tidak dapat
    // dibalik per baris (DEF-R1A-22). Ditolak jelas, bukan CONFLICT generik.
    const grain = new Set<string>();
    for (const o of orig) {
      const g = `${o.warehouse_id}|${o.location_id}|${o.sku_id}`;
      if (grain.has(g)) {
        throw new AppError(
          'REVERSAL_NOT_ALLOWED',
          'Posting berisi masuk dan keluar pada lokasi dan SKU yang sama; balik dengan posting koreksi',
          cid,
        );
      }
      grain.add(g);
    }
    reversalSource = new Map();
    lines = orig.map((o) => {
      const qty = parseScaled(o.quantity_delta, QTY_SCALE) ?? 0n;
      reversalSource?.set(o.movement_id, {
        movementId: o.movement_id,
        costLedgerId: o.cost_ledger_id,
        qty,
        value: parseScaled(o.value_delta, VALUE_SCALE) ?? 0n,
      });
      return {
        sourceLineId: o.movement_id,
        warehouseId: o.warehouse_id,
        locationId: o.location_id,
        skuId: o.sku_id,
        movementType: (qty > 0n ? 'ADJUSTMENT_OUT' : 'ADJUSTMENT_IN') as InventoryMovementType,
        quantity: formatScaled(qty < 0n ? -qty : qty, QTY_SCALE),
      };
    });
  }

  // 5. FOR SHARE gudang/lokasi (+ SKU lewat modul katalog), cek di bawah lock.
  const warehouseIds = [...new Set(lines.map((l) => l.warehouseId))].sort();
  const { rows: whs } = await tx.query<{ id: string; status: string; warehouse_type: string }>(
    `SELECT id, status, warehouse_type FROM warehouses WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE`,
    [warehouseIds],
  );
  const whById = new Map(whs.map((w) => [w.id, w]));
  const locationIds = [
    ...new Set(lines.filter((l) => !picksLocation(l)).map((l) => l.locationId)),
  ].sort();
  const pickIn = [...new Set(lines.filter(picksLocation).map((l) => l.warehouseId))].sort();
  const { rows: locs } = await tx.query<{
    id: string;
    warehouse_id: string;
    status: string;
    code: string;
    is_default: boolean;
  }>(
    `SELECT id, warehouse_id, status, code, is_default FROM warehouse_locations
      WHERE id = ANY($1::uuid[]) OR (warehouse_id = ANY($2::uuid[]) AND status = 'ACTIVE')
      ORDER BY id FOR SHARE`,
    [locationIds, pickIn],
  );
  const locById = new Map(locs.map((l) => [l.id, l]));
  const skus = await lockSkusForInventory(
    tx,
    lines.map((l) => l.skuId),
  );
  const e = new Errors();
  lines.forEach((l, i) => {
    const w = whById.get(l.warehouseId);
    const loc = locById.get(l.locationId);
    const sku = skus.get(l.skuId);
    if (w === undefined) e.add(`lines.${i}.warehouseId`, 'Gudang tidak ditemukan');
    else if (w.status !== 'ACTIVE') e.add(`lines.${i}.warehouseId`, 'Gudang tidak aktif');
    else if (w.warehouse_type !== 'PHYSICAL')
      e.add(`lines.${i}.warehouseId`, 'Posting ke gudang IN_TRANSIT belum didukung');
    if (picksLocation(l)) {
      // Lokasi dipilih di langkah 7, setelah cek reservasi dan stok gudang.
    } else if (loc === undefined || loc.warehouse_id !== l.warehouseId)
      e.add(`lines.${i}.locationId`, 'Lokasi bukan milik gudang ini');
    else if (loc.status !== 'ACTIVE') e.add(`lines.${i}.locationId`, 'Lokasi tidak aktif');
    if (sku === undefined) e.add(`lines.${i}.skuId`, 'SKU tidak ditemukan');
    else if (!sku.trackInventory) e.add(`lines.${i}.skuId`, 'SKU tidak melacak stok');
  });
  e.throwIfAny(cid);

  // 6. Siapkan dan kunci pool, urut (warehouse_id, sku_id) (ADR-010).
  const pools = new Map<string, Pool6>();
  const keys = [...new Set(lines.map((l) => poolKey(l.warehouseId, l.skuId)))].sort();
  const poolIds = [
    keys.map((k) => k.slice(0, k.indexOf('|'))),
    keys.map((k) => k.slice(k.indexOf('|') + 1)),
  ];
  for (const table of ['inventory_balances', 'inventory_cost_balances']) {
    await tx.query(
      `INSERT INTO ${table} (id, tenant_id, company_id, warehouse_id, sku_id)
       SELECT id, $1, $2, warehouse_id, sku_id
         FROM unnest($3::uuid[], $4::uuid[], $5::uuid[]) AS x(id, warehouse_id, sku_id)
        ORDER BY warehouse_id, sku_id
       ON CONFLICT (tenant_id, company_id, warehouse_id, sku_id) DO NOTHING`,
      [scope.tenantId, scope.companyId, keys.map(() => uuidv7()), ...poolIds],
    );
  }
  // Satu statement; `FOR UPDATE` mengunci menurut `ORDER BY`, sama dengan urutan `keys`.
  const lockPoolRows = async <T extends { warehouse_id: string; sku_id: string }>(
    table: string,
    columns: string,
  ): Promise<Map<string, T>> => {
    const { rows } = await tx.query<T>(
      `SELECT b.warehouse_id, b.sku_id, ${columns}
         FROM ${table} b
         JOIN unnest($3::uuid[], $4::uuid[]) AS x(warehouse_id, sku_id)
           ON x.warehouse_id = b.warehouse_id AND x.sku_id = b.sku_id
        WHERE b.tenant_id = $1 AND b.company_id = $2
        ORDER BY b.warehouse_id, b.sku_id FOR UPDATE OF b`,
      [scope.tenantId, scope.companyId, ...poolIds],
    );
    return new Map(rows.map((r) => [poolKey(r.warehouse_id, r.sku_id), r]));
  };
  const stock = await lockPoolRows<{
    warehouse_id: string;
    sku_id: string;
    quantity_on_hand: string;
    quantity_reserved: string;
  }>('inventory_balances', 'b.quantity_on_hand::text, b.quantity_reserved::text');
  const costs = await lockPoolRows<{
    warehouse_id: string;
    sku_id: string;
    id: string;
    inventory_value: string;
    average_cost: string;
    last_cost_ledger_id: string | null;
  }>(
    'inventory_cost_balances',
    'b.id, b.inventory_value::text, b.average_cost::text, b.last_cost_ledger_id::text',
  );
  for (const k of keys) {
    const [warehouseId, skuId] = k.split('|') as [string, string];
    const b = stock.get(k);
    const c = costs.get(k);
    const avg = parseScaled(c?.average_cost ?? '0', COST_SCALE) ?? 0n;
    const hasCostHistory = (c?.last_cost_ledger_id ?? null) !== null;
    pools.set(k, {
      key: k,
      warehouseId,
      skuId,
      onHand: parseScaled(b?.quantity_on_hand ?? '0', QTY_SCALE) ?? 0n,
      reserved: parseScaled(b?.quantity_reserved ?? '0', QTY_SCALE) ?? 0n,
      value: parseScaled(c?.inventory_value ?? '0', VALUE_SCALE) ?? 0n,
      avg,
      avgBefore: avg,
      hasCostHistory,
      hadCostHistoryAtLock: hasCostHistory,
      costHistoryReset: false,
      isTransit: whById.get(warehouseId)?.warehouse_type === 'IN_TRANSIT',
      costBalanceId: c?.id ?? '',
    });
  }

  // Reversal masuk: tidak boleh ada keluar dari pool sejak posting asal (3.1.14.6). Reversal
  // lain yang keluar tidak dihitung: ia mengeluarkan persis qty dan nilai yang dimasukkan
  // transaksi asalnya, jadi nilai posting ini tetap utuh di pool (`13` §5.3).
  if (reversalSource !== null) {
    const { rows } = await tx.query(
      `SELECT 1 FROM unnest($1::bigint[]) AS x(id)
         JOIN inventory_cost_ledger o ON o.id = x.id
        WHERE EXISTS (
          SELECT 1 FROM inventory_cost_ledger c
           WHERE c.company_id = o.company_id AND c.warehouse_id = o.warehouse_id
             AND c.sku_id = o.sku_id AND c.id > o.id AND c.quantity_delta < 0
             AND c.transaction_type <> 'REVERSAL'
             AND c.inventory_posting_id <> o.inventory_posting_id)
        LIMIT 1`,
      [[...reversalSource.values()].filter((r) => r.qty > 0n).map((r) => r.costLedgerId)],
    );
    if (rows.length > 0) {
      throw new AppError('REVERSAL_NOT_ALLOWED', 'Sudah ada pengeluaran sejak posting asal', cid);
    }
  }

  // Hanya pool yang dapat menjadi kosong; kuerinya membaca seluruh ledger pool itu.
  const leaving = new Map<string, bigint>();
  for (const l of lines) {
    if (isInbound(l.movementType)) continue;
    const k = poolKey(l.warehouseId, l.skuId);
    leaving.set(k, (leaving.get(k) ?? 0n) + (parseScaled(l.quantity, QTY_SCALE) ?? 0n));
  }
  const averagesBefore =
    reversalSource === null
      ? null
      : await averagesBeforeReversed(
          tx,
          [...pools.values()].filter((p) => (leaving.get(p.key) ?? 0n) >= p.onHand),
          [...reversalSource.values()],
        );

  // 7. Hitung baris (WAC 3.1.14.3) dan validasi stok, berurutan per pool.
  const planned: PlannedLine[] = [];
  const consumed = new Map<string, bigint>();
  /** Lokasi yang sudah dipakai posting ini per pool (satu movement per grain, 9.6). */
  const usedLocations = new Set(
    lines.map((l) => `${poolKey(l.warehouseId, l.skuId)}|${l.locationId}`),
  );
  for (const requested of lines) {
    let line = requested;
    const p = pools.get(poolKey(line.warehouseId, line.skuId)) as Pool6;
    const qty = parseScaled(line.quantity, QTY_SCALE) as bigint;
    const inbound = isInbound(line.movementType);
    const src = reversalSource?.get(line.sourceLineId ?? '') ?? null;
    let valueDelta: bigint;
    let unitCost: bigint | null;
    if (inbound) {
      if (src !== null) {
        valueDelta = -src.value; // kebalikan persis (src keluar → value negatif)
      } else if (line.inValue !== undefined) {
        valueDelta = parseScaled(line.inValue, VALUE_SCALE) as bigint;
      } else if (line.fallbackUnitCost !== undefined) {
        // "Saat dikunci" (kontrak 04 §5.1): baris lain di posting yang sama tidak
        // mengubah keputusan memakai fallback (review #120 N1).
        valueDelta = p.hadCostHistoryAtLock
          ? valueOf(qty, p.avg)
          : valueOf(qty, parseScaled(line.fallbackUnitCost, COST_SCALE) as bigint);
      } else if (line.unitCost !== undefined) {
        if (p.hasCostHistory) {
          throw new AppError('VALIDATION_FAILED', 'Input posting tidak sah', cid, {
            fieldErrors: {
              unitCost: ['Pool sudah punya average cost; unit cost tidak boleh diisi'],
            },
          });
        }
        valueDelta = valueOf(qty, parseScaled(line.unitCost, COST_SCALE) as bigint);
      } else {
        if (!p.hasCostHistory) {
          throw new AppError('VALIDATION_FAILED', 'Input posting tidak sah', cid, {
            fieldErrors: {
              unitCost: ['Pool belum punya average cost; unit cost wajib (inventory.cost.set)'],
            },
          });
        }
        valueDelta = valueOf(qty, p.avg);
      }
      p.onHand += qty;
      p.value += valueDelta;
      p.avg = averageOf(p.value, p.onHand);
      p.hasCostHistory = true;
      unitCost = averageOf(valueDelta, qty);
      planned.push({
        line,
        movementType: src !== null ? 'REVERSAL' : line.movementType,
        qtyDelta: qty,
        valueDelta,
        unitCost,
        reversalOfMovementId: src?.movementId ?? null,
        reversalOfCostLedgerId: src?.costLedgerId ?? null,
        qtyAfter: p.onHand,
        valueAfter: p.value,
        avgAfter: p.avg,
      });
    } else {
      // Keluar: ≤ available, kecuali bagian yang mengonsumsi reservasinya sendiri.
      let ownReserved = 0n;
      if (line.consumeReservationId !== undefined) {
        const { rows: r } = await tx.query<{
          warehouse_id: string;
          sku_id: string;
          quantity_remaining: string;
        }>(
          `SELECT warehouse_id, sku_id, quantity_remaining::text FROM inventory_reservations
            WHERE id = $1 AND status = 'ACTIVE' AND warehouse_id = $2 AND sku_id = $3 FOR UPDATE`,
          [line.consumeReservationId, line.warehouseId, line.skuId],
        );
        const res = r[0];
        if (
          res === undefined ||
          res.warehouse_id !== line.warehouseId ||
          res.sku_id !== line.skuId
        ) {
          throw new AppError('CONFLICT', 'Reservasi tidak aktif atau bukan milik pool ini', cid, {
            reason: 'RESERVATION_MISMATCH',
          });
        }
        const remaining =
          (parseScaled(res.quantity_remaining, QTY_SCALE) ?? 0n) -
          (consumed.get(line.consumeReservationId) ?? 0n);
        // Melebihi sisa reservasi: ditolak, tidak mengambil sisanya dari stok bebas (`11` §5).
        if (qty > remaining) {
          throw new AppError('CONFLICT', 'Qty melebihi sisa reservasi', cid, {
            reason: 'RESERVATION_MISMATCH',
          });
        }
        ownReserved = qty;
        consumed.set(
          line.consumeReservationId,
          (consumed.get(line.consumeReservationId) ?? 0n) + ownReserved,
        );
      }
      // `qty > onHand` hanya mungkin bila proyeksi reservasi rusak; stok negatif tetap dilarang
      // (3.1.14.5).
      if (qty > p.onHand || qty > p.onHand - p.reserved + ownReserved) {
        // Reversal transaksi masuk yang melebihi available: REVERSAL_NOT_ALLOWED (3.1.14.6).
        if (src !== null) {
          throw new AppError(
            'REVERSAL_NOT_ALLOWED',
            'Stok tersedia tidak cukup untuk membalik',
            cid,
          );
        }
        throw insufficient(cid, p.warehouseId, p.skuId);
      }
      if (picksLocation(line)) {
        // Satu lokasi per baris: default dulu, lalu urut kode (DEC-R1A-44, `11` §5 butir 4).
        // Saldo lokasi hanya berubah di bawah lock pool, jadi aman dibaca di sini.
        const { rows: d } = await tx.query<{ location_id: string }>(
          `SELECT location_id FROM inventory_balance_details
            WHERE warehouse_id = $1 AND sku_id = $2 AND quantity_on_hand >= $3`,
          [line.warehouseId, line.skuId, line.quantity],
        );
        const enough = new Set(d.map((r) => r.location_id));
        const picked = locs
          .filter(
            (l) =>
              l.warehouse_id === line.warehouseId &&
              l.status === 'ACTIVE' &&
              enough.has(l.id) &&
              !usedLocations.has(`${p.key}|${l.id}`),
          )
          .sort(
            (a, b) =>
              Number(b.is_default) - Number(a.is_default) ||
              (a.code < b.code ? -1 : a.code > b.code ? 1 : 0),
          )[0];
        if (picked === undefined) {
          throw new AppError('INSUFFICIENT_STOCK', 'Stok tidak cukup di satu lokasi', cid, {
            warehouseId: p.warehouseId,
            skuId: p.skuId,
            reason: 'NO_SINGLE_LOCATION',
          });
        }
        usedLocations.add(`${p.key}|${picked.id}`);
        line = { ...line, locationId: picked.id };
      }
      if (src !== null) {
        // Reversal masuk: wajib ≤ available (3.1.14.6), nilai persis.
        valueDelta = -src.value;
      } else if (qty === p.onHand) {
        valueDelta = -p.value; // stok habis: seluruh sisa nilai
      } else {
        // 3.1.14.3 butir 3 (#98 opsi A): nilai keluar dibatasi sisa nilai pool.
        // Pada kuantitas ekstrem sisa pembulatan average membuat rumus
        // melebihi nilai persediaan; sisa quantity kecil lalu bernilai 0.
        const formula = valueOf(qty, p.avg);
        valueDelta = -(formula > p.value ? p.value : formula);
      }
      unitCost = p.avg;
      p.onHand -= qty;
      p.reserved -= ownReserved;
      p.value += valueDelta;
      if (p.onHand > 0n) p.avg = averageOf(p.value, p.onHand);
      else if (p.value !== 0n) {
        throw new AppError('INTERNAL_ERROR', 'Nilai persediaan tersisa saat stok nol', cid);
      }
      if (p.value < 0n) throw new AppError('INTERNAL_ERROR', 'Nilai persediaan negatif', cid);
      if (src !== null && p.onHand === 0n) {
        // Pool kosong karena pembalikan: harga yang dibalik tidak boleh tertinggal (`13` §5.3).
        const prior = averagesBefore?.get(p.key);
        p.avg = prior ?? 0n;
        p.costHistoryReset = prior === undefined;
      }
      planned.push({
        line,
        movementType: src !== null ? 'REVERSAL' : line.movementType,
        qtyDelta: -qty,
        valueDelta,
        unitCost,
        reversalOfMovementId: src?.movementId ?? null,
        reversalOfCostLedgerId: src?.costLedgerId ?? null,
        qtyAfter: p.onHand,
        valueAfter: p.value,
        avgAfter: p.avg,
      });
    }
  }

  // 8. Ledger (keadaan setelah tiap baris sudah dihitung di langkah 7), satu statement per tabel.
  //    `ORDER BY ord` menjaga id ledger naik menurut urutan baris.
  const rows8 = planned.map((pl, ord) => ({
    ord,
    movementId: uuidv7(),
    warehouseId: pl.line.warehouseId,
    locationId: pl.line.locationId,
    skuId: pl.line.skuId,
    movementType: pl.movementType,
    qty: formatScaled(pl.qtyDelta, QTY_SCALE),
    reversalOfMovementId: pl.reversalOfMovementId,
    sourceLineId: req.postingType === 'REVERSAL' ? null : (pl.line.sourceLineId ?? null),
    value: formatScaled(pl.valueDelta, VALUE_SCALE),
    unitCost: pl.unitCost === null ? null : formatScaled(pl.unitCost, COST_SCALE),
    qtyAfter: formatScaled(pl.qtyAfter, QTY_SCALE),
    valueAfter: formatScaled(pl.valueAfter, VALUE_SCALE),
    avgAfter: formatScaled(pl.avgAfter, COST_SCALE),
    reversalOfCostLedgerId: pl.reversalOfCostLedgerId,
  }));
  const json8 = JSON.stringify(rows8);
  await tx.query(
    `INSERT INTO inventory_movements (id, tenant_id, company_id, inventory_posting_id, warehouse_id,
       location_id, sku_id, movement_type, quantity_delta, reversal_of_id, source_type, source_id,
       source_line_id, document_date, created_by, correlation_id)
     SELECT r."movementId", $1, $2, $3, r."warehouseId", r."locationId", r."skuId",
            r."movementType", r.qty, r."reversalOfMovementId", $4, $5, r."sourceLineId", $6, $7, $8
       FROM jsonb_to_recordset($9::jsonb)
         AS r (ord int, "movementId" uuid, "warehouseId" uuid, "locationId" uuid, "skuId" uuid,
               "movementType" text, qty numeric, "reversalOfMovementId" uuid, "sourceLineId" uuid)
      ORDER BY r.ord`,
    [
      scope.tenantId,
      scope.companyId,
      postingId,
      req.sourceType,
      req.sourceId,
      req.documentDate,
      scope.userId,
      scope.correlationId,
      json8,
    ],
  );
  const { rows: ledger } = await tx.query<{ id: string; movement_id: string }>(
    `INSERT INTO inventory_cost_ledger (tenant_id, company_id, warehouse_id, sku_id,
       inventory_posting_id, inventory_movement_id, quantity_delta, value_delta, unit_cost,
       balance_quantity_after, balance_value_after, average_cost_after, transaction_type,
       reversal_of_id, created_by)
     SELECT $1, $2, r."warehouseId", r."skuId", $3, r."movementId", r.qty, r.value, r."unitCost",
            r."qtyAfter", r."valueAfter", r."avgAfter", $4, r."reversalOfCostLedgerId", $5
       FROM jsonb_to_recordset($6::jsonb)
         AS r (ord int, "movementId" uuid, "warehouseId" uuid, "skuId" uuid, qty numeric,
               value numeric, "unitCost" numeric, "qtyAfter" numeric, "valueAfter" numeric,
               "avgAfter" numeric, "reversalOfCostLedgerId" bigint)
      ORDER BY r.ord
     RETURNING id::text, inventory_movement_id AS movement_id`,
    [scope.tenantId, scope.companyId, postingId, req.postingType, scope.userId, json8],
  );
  const ledgerOf = new Map(ledger.map((l) => [l.movement_id, l.id]));
  const lastLedger = new Map<string, string>();
  const posted: PostedLine[] = [];
  const resultLines: InventoryPostingResultLine[] = [];
  for (const r of rows8) {
    const costLedgerId = ledgerOf.get(r.movementId) as string;
    lastLedger.set(poolKey(r.warehouseId, r.skuId), costLedgerId);
    posted.push({
      movementId: r.movementId,
      costLedgerId,
      warehouseId: r.warehouseId,
      skuId: r.skuId,
      movementType: r.movementType,
      quantityDelta: r.qty,
      valueDelta: r.value,
    });
    resultLines.push({
      movementId: r.movementId,
      costLedgerId,
      warehouseId: r.warehouseId,
      locationId: r.locationId,
      skuId: r.skuId,
      quantityDelta: r.qty,
      valueDelta: r.value,
      averageCostAfter: r.avgAfter,
    });
  }

  // 9a. Proyeksi detail per lokasi, menurut urutan baris. Satu kelompok = arah sama dan setiap
  //     lokasi + SKU sekali, supaya saldo antara tetap diperiksa CHECK seperti baris per baris.
  let group: typeof rows8 = [];
  let grains = new Set<string>();
  const flush = async (): Promise<void> => {
    if (group.length > 0) await applyLocationDeltas(tx, scope, group);
    group = [];
    grains = new Set();
  };
  for (const r of rows8) {
    const grain = `${r.locationId}|${r.skuId}`;
    if (grains.has(grain) || (group[0] !== undefined && isOut(group[0]) !== isOut(r)))
      await flush();
    group.push(r);
    grains.add(grain);
  }
  await flush();

  // 9b. Proyeksi pool + konsumsi reservasi.
  for (const [resId, qty] of consumed) {
    if (qty === 0n) continue;
    const upd = await tx.query(
      `UPDATE inventory_reservations
          SET quantity_consumed = quantity_consumed + $2,
              status = CASE WHEN quantity - quantity_consumed - $2 - quantity_released = 0
                            THEN 'CLOSED' ELSE 'ACTIVE' END,
              updated_at = now()
        WHERE id = $1 AND status = 'ACTIVE'`,
      [resId, formatScaled(qty, QTY_SCALE)],
    );
    // Wajib tepat satu baris: nol baris = reservasi sudah ditutup (konsumsi ganda).
    if (upd.rowCount !== 1) {
      throw new AppError('CONFLICT', 'Reservasi sudah tidak aktif', cid);
    }
  }
  const after = JSON.stringify(
    keys.map((k) => {
      const p = pools.get(k) as Pool6;
      return {
        warehouseId: p.warehouseId,
        skuId: p.skuId,
        onHand: formatScaled(p.onHand, QTY_SCALE),
        reserved: formatScaled(p.reserved, QTY_SCALE),
        value: formatScaled(p.value, VALUE_SCALE),
        avg: formatScaled(p.avg, COST_SCALE),
        lastLedgerId: p.costHistoryReset ? null : (lastLedger.get(k) ?? null),
      };
    }),
  );
  await tx.query(
    `UPDATE inventory_balances b
        SET quantity_on_hand = r."onHand", quantity_reserved = r.reserved,
            version = b.version + 1, updated_at = now()
       FROM jsonb_to_recordset($3::jsonb)
         AS r ("warehouseId" uuid, "skuId" uuid, "onHand" numeric, reserved numeric)
      WHERE b.tenant_id = $1 AND b.company_id = $2
        AND b.warehouse_id = r."warehouseId" AND b.sku_id = r."skuId"`,
    [scope.tenantId, scope.companyId, after],
  );
  await tx.query(
    `UPDATE inventory_cost_balances b
        SET inventory_value = r.value, average_cost = r.avg, last_cost_ledger_id = r."lastLedgerId",
            version = b.version + 1, updated_at = now()
       FROM jsonb_to_recordset($3::jsonb)
         AS r ("warehouseId" uuid, "skuId" uuid, value numeric, avg numeric, "lastLedgerId" bigint)
      WHERE b.tenant_id = $1 AND b.company_id = $2
        AND b.warehouse_id = r."warehouseId" AND b.sku_id = r."skuId"`,
    [scope.tenantId, scope.companyId, after],
  );

  // 10. Jurnal (port) → gl links.
  let originGlOutcomes: GlOutcome[] | undefined;
  if (req.postingType === 'REVERSAL') {
    const { rows: links } = await tx.query<{
      posting_purpose: string;
      journal_entry_id: string | null;
      skip_reason: 'NO_GL_IMPACT' | null;
    }>(
      `SELECT posting_purpose, journal_entry_id, skip_reason FROM inventory_posting_gl_links
        WHERE inventory_posting_id = $1 AND company_id = $2 ORDER BY posting_purpose`,
      [req.reversalOfPostingId, scope.companyId],
    );
    originGlOutcomes = links.map((l) => ({
      postingPurpose: l.posting_purpose,
      journalEntryId: l.journal_entry_id,
      skipReason: l.skip_reason,
    }));
  }
  const outcomes = await ports.writeInventoryJournal(tx, {
    scope,
    postingId,
    postingType: req.postingType,
    documentDate: req.documentDate,
    effectivePeriodId,
    lines: posted,
    ...(req.reversalOfPostingId === undefined
      ? {}
      : { reversalOfPostingId: req.reversalOfPostingId }),
    ...(originPostingType === undefined ? {} : { originPostingType }),
    ...(originGlOutcomes === undefined ? {} : { originGlOutcomes }),
  });
  if (outcomes.length === 0) {
    throw new AppError('INTERNAL_ERROR', 'Port jurnal tidak mengembalikan hasil', cid);
  }
  for (const o of outcomes) {
    await tx.query(
      `INSERT INTO inventory_posting_gl_links (id, tenant_id, company_id, inventory_posting_id,
         posting_purpose, journal_entry_id, skip_reason, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        uuidv7(),
        scope.tenantId,
        scope.companyId,
        postingId,
        o.postingPurpose,
        o.journalEntryId,
        o.skipReason,
        scope.userId,
      ],
    );
  }

  // 11. Outbox: average cost pool fisik yang berubah.
  const occurredAt = new Date();
  const changed = keys
    .map((k) => pools.get(k) as Pool6)
    .filter((p) => !p.isTransit && p.avg !== p.avgBefore);
  await appendEvents(
    tx,
    changed.map((p) => ({
      eventId: uuidv7(),
      eventName: 'inventory.cost.updated',
      occurredAt,
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      aggregateType: 'inventory_pool',
      aggregateId: p.costBalanceId,
      correlationId: scope.correlationId,
      idempotencyKey: req.idempotencyKey,
      actor: { type: 'USER', id: scope.userId },
      payload: {
        warehouseId: p.warehouseId,
        skuId: p.skuId,
        averageCostBefore: formatScaled(p.avgBefore, COST_SCALE),
        averageCostAfter: formatScaled(p.avg, COST_SCALE),
      },
    })),
  );

  return { postingId, effectivePeriodId, replayed: false, lines: resultLines };
}

/**
 * Posting inventory produksi dengan port Accounting `gl-ports.ts`: ADJUSTMENT/
 * STOCK_COUNT menulis jurnal P-12/P-13, ISSUE menulis P-03; jenis lain ditolak `ACCOUNT_MAPPING_MISSING`
 * tanpa menulis apa pun (AT-POST-01b).
 */
export const postInventory = createInventoryPoster(PRODUCTION_PORTS);
