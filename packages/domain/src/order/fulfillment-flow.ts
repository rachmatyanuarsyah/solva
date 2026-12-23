/**
 * Orkestrator fulfillment di modul Order — kontrak R1a `11` §1, §4 (S7a, DEF-R1A-87).
 *
 * Arah panggilan satu arah Order → Fulfillment. Setiap mutation fulfillment mengunci order
 * lebih dulu (`11` §1.2 butir 1), termasuk yang tidak mengubah status order, sehingga semua
 * procedure `fulfillment.*` lewat modul ini; modul Fulfillment tidak membaca `orders`. Bacaan
 * juga lewat sini karena menampilkan nomor order dan deskripsi line (milik Order).
 *
 * Scope gudang (P-05): permission di scope gudang hanya berlaku untuk fulfillment di gudangnya;
 * di luar himpunan → `NOT_FOUND` (`11` §4.1).
 */
import type { PoolClient } from 'pg';
import { AppError, forbidden, isUuid, uuidv7 } from '@solva/shared';
import {
  FieldErrors,
  checkInstant,
  checkUuid,
  iso,
  mapDatabaseError,
  requireCompanyScope,
  runMutation,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import { withResolvedContext } from '../context/resolve.js';
import type { RequestContext } from '../context/resolve.js';
import {
  FULFILLMENT_STATUSES,
  changeFulfillmentStatus,
  createFulfillmentsForOrder,
  effectiveQty,
  effectiveQtyByOrderLine,
  findFulfillmentRef,
  listFulfillmentEvents,
  listSplitChildren,
  lockOrderFulfillments,
  pageFulfillments,
  readFulfillments,
  splitFulfillment,
} from '../fulfillment/fulfillments.js';
import type {
  FulfillmentActor,
  FulfillmentLineRow,
  FulfillmentRow,
  FulfillmentScope,
  FulfillmentStatus,
  SplitLine,
} from '../fulfillment/fulfillments.js';
import { formatScaled, parseScaled, QTY_SCALE } from '../inventory/decimal.js';
import {
  listActivePhysicalWarehouseIds,
  resolveSellableWarehouses,
} from '../inventory/reservations.js';
import { writeAudit } from '../audit/audit.js';
import type { AuditAction } from '../audit/audit.js';
import { loadActorWarehouseScopes } from '../rbac/enforce.js';
import { readWarehousePriority } from '../registry/parameters.js';
import { transitionOrder } from './payment-ops.js';

const READ = 'fulfillment.read';
const ALLOCATE = 'fulfillment.allocate';
const PACK = 'fulfillment.pack';
const FULFILLABLE = new Set(['CONFIRMED', 'IN_FULFILLMENT', 'PARTIALLY_FULFILLED']);
const NUMBER_RE = /^[A-Z0-9-]{1,32}$/;
const MAX_SPLIT_LINES = 100;
const MAX_ORDER_MATCHES = 500;

// ---------------------------------------------------------------------------
// Pembuatan otomatis (dipanggil konfirmasi order, `11` §4.2)
// ---------------------------------------------------------------------------

interface OrderLineRow {
  id: string;
  sku_id: string;
  track_inventory: boolean;
  effective: string;
  qty: string;
  qty_cancelled: string;
}

async function orderLines(tx: PoolClient, orderId: string): Promise<OrderLineRow[]> {
  const { rows } = await tx.query<OrderLineRow>(
    `SELECT id, sku_id, track_inventory, (qty - qty_cancelled)::text AS effective, qty::text,
            qty_cancelled::text
       FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
    [orderId],
  );
  return rows;
}

/**
 * Invariant Q (`11` §2.2): per order line, Σ qty efektif fulfillment non-`CANCELLED` =
 * `qty − qty_cancelled`. Order `CANCELLED` dikecualikan (pemanggil tidak memanggil).
 */
async function assertInvariantQ(tx: PoolClient, orderId: string, cid: string): Promise<void> {
  const sums = await effectiveQtyByOrderLine(tx, orderId);
  for (const l of await orderLines(tx, orderId)) {
    const want = parseScaled(l.effective, QTY_SCALE) ?? 0n;
    if ((sums.get(l.id) ?? 0n) !== want) {
      throw new AppError('CONFLICT', 'Qty fulfillment tidak sesuai order', cid, {
        reason: 'FULFILLMENT_QTY_MISMATCH',
      });
    }
  }
}

/**
 * Buat fulfillment order yang baru dikonfirmasi (DEC-R1A-42), dalam transaksi konfirmasi.
 * Order sudah dikunci pemanggil; idempotent.
 */
export async function createOrderFulfillmentsInTx(
  tx: PoolClient,
  input: {
    readonly orderId: string;
    readonly actor: FulfillmentActor;
    readonly correlationId?: string;
  },
): Promise<string[]> {
  const { rows } = await tx.query<{ tenant_id: string; company_id: string; storefront_id: string }>(
    `SELECT tenant_id, company_id, storefront_id FROM orders WHERE id = $1`,
    [input.orderId],
  );
  const o = rows[0];
  if (o === undefined) return [];
  const scope: FulfillmentScope = {
    tenantId: o.tenant_id,
    companyId: o.company_id,
    correlationId: input.correlationId ?? uuidv7(),
  };
  const priority = await readWarehousePriority(tx, o.storefront_id);
  const warehouseOrder = await resolveSellableWarehouses(tx, priority.warehouseIds);
  // Uang sudah diterima: order tanpa line ber-stok tetap mendapat fulfillment walau gudang
  // sellable tidak tersisa (gudang fisik aktif mana pun, default dulu).
  const fallbackWarehouseIds =
    warehouseOrder.length > 0 ? [] : await listActivePhysicalWarehouseIds(tx);
  const lines = await orderLines(tx, input.orderId);
  const ids = await createFulfillmentsForOrder(tx, scope, {
    orderId: input.orderId,
    lines: lines.map((l) => ({
      orderLineId: l.id,
      skuId: l.sku_id,
      trackInventory: l.track_inventory,
      qty: l.effective,
    })),
    warehouseOrder,
    fallbackWarehouseIds,
    actor: input.actor,
  });
  if (ids === null) return [];
  // Selalu diperiksa saat dibuat: line ber-stok tanpa reservasi aktif = data tidak konsisten.
  await assertInvariantQ(tx, input.orderId, scope.correlationId);
  return ids;
}

// ---------------------------------------------------------------------------
// Otorisasi dan kunci
// ---------------------------------------------------------------------------

type WarehouseSet = ReadonlySet<string> | null | undefined;

function companyWide(ctx: RequestContext, key: string): boolean {
  return ctx.permissions.has(`${key}@TENANT`) || ctx.permissions.has(`${key}@COMPANY`);
}

async function warehouseSet(
  tx: PoolClient,
  ctx: RequestContext,
  scope: CompanyScope,
  key: string,
): Promise<WarehouseSet> {
  if (companyWide(ctx, key)) return null;
  return loadActorWarehouseScopes(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    userId: scope.userId,
    permissionKey: key,
  });
}

const notFound = (cid: string): AppError =>
  new AppError('NOT_FOUND', 'Fulfillment tidak ditemukan', cid);

/** Permission (`undefined` → FORBIDDEN), lalu fulfillment ada dan di himpunan gudang. */
function authorizeFulfillment(call: DomainCall, raw: unknown, permission: string) {
  return async (tx: PoolClient, scope: CompanyScope): Promise<void> => {
    const set = await warehouseSet(tx, call.ctx, scope, permission);
    if (set === undefined)
      throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
    if (typeof raw !== 'string' || !isUuid(raw)) throw notFound(scope.correlationId);
    const ref = await findFulfillmentRef(tx, raw);
    if (ref === null || (set !== null && !set.has(ref.warehouseId))) {
      throw notFound(scope.correlationId);
    }
  };
}

interface Locked {
  readonly order: { id: string; status: string };
  readonly fulfillment: FulfillmentRow;
  readonly all: FulfillmentRow[];
  readonly lines: FulfillmentLineRow[];
}

/** Kunci order → fulfillment order (`11` §1.2), cek versi dan status order. */
async function lockForMutation(
  tx: PoolClient,
  scope: CompanyScope,
  fulfillmentId: string,
  expectedUpdatedAt: string,
): Promise<Locked> {
  const cid = scope.correlationId;
  const ref = await findFulfillmentRef(tx, fulfillmentId);
  if (ref === null) throw notFound(cid);
  const { rows } = await tx.query<{ id: string; status: string }>(
    `SELECT id, status FROM orders WHERE id = $1 FOR UPDATE`,
    [ref.orderId],
  );
  const order = rows[0];
  if (order === undefined) throw notFound(cid);
  const { fulfillments, lines } = await lockOrderFulfillments(tx, order.id);
  const f = fulfillments.find((x) => x.id === fulfillmentId.toLowerCase());
  if (f === undefined) throw notFound(cid);
  if (iso(f.updatedAt) !== new Date(expectedUpdatedAt).toISOString()) {
    throw new AppError('CONFLICT', 'Fulfillment sudah diubah; muat ulang', cid, {
      reason: 'STALE_FULFILLMENT',
    });
  }
  if (!FULFILLABLE.has(order.status)) {
    throw new AppError('INVALID_STATE_TRANSITION', 'Order tidak dapat diproses', cid, {
      reason: 'ORDER_NOT_FULFILLABLE',
    });
  }
  return { order, fulfillment: f, all: fulfillments, lines };
}

function requireStatus(
  f: FulfillmentRow,
  allowed: readonly FulfillmentStatus[],
  cid: string,
): void {
  if (!allowed.includes(f.status)) {
    throw new AppError('INVALID_STATE_TRANSITION', 'Status fulfillment tidak sesuai', cid, {
      reason: 'FULFILLMENT_STATE',
    });
  }
}

const fscope = (s: CompanyScope): FulfillmentScope => ({
  tenantId: s.tenantId,
  companyId: s.companyId,
  correlationId: s.correlationId,
});

/** Audit tanpa PII (`11` §7): status, id, qty; alasan exception hanya panjangnya. */
async function audit(
  tx: PoolClient,
  scope: CompanyScope,
  action: AuditAction,
  fulfillmentId: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Promise<void> {
  await writeAudit(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    actorType: 'USER',
    actorId: scope.userId,
    action,
    resourceType: 'fulfillment',
    resourceId: fulfillmentId,
    before,
    after,
    correlationId: scope.correlationId,
  });
}

const userActor = (s: CompanyScope): FulfillmentActor => ({ type: 'USER', id: s.userId });

function checkBase(
  errors: FieldErrors,
  input: { fulfillmentId?: unknown; expectedUpdatedAt?: unknown },
): void {
  checkUuid(errors, 'fulfillmentId', input.fulfillmentId);
  checkInstant(errors, 'expectedUpdatedAt', input.expectedUpdatedAt);
}

export interface FulfillmentMutationInput {
  fulfillmentId: string;
  expectedUpdatedAt: string;
  idempotencyKey: string;
}

/** Kerangka mutation fulfillment: otorisasi → validasi → kunci → aksi → baca ulang. */
function mutate(
  call: DomainCall,
  operation: string,
  permission: string,
  input: FulfillmentMutationInput & Record<string, unknown>,
  validate: (errors: FieldErrors) => void,
  act: (tx: PoolClient, scope: CompanyScope, locked: Locked) => Promise<void>,
): Promise<FulfillmentDetail> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation,
      permission: null,
      idempotencyKey,
      payload,
      authorize: authorizeFulfillment(call, input.fulfillmentId, permission),
      validate: (errors) => {
        checkBase(errors, input);
        validate(errors);
      },
      concurrency: 'inventory',
    },
    async (tx, scope) => {
      const locked = await lockForMutation(tx, scope, input.fulfillmentId, input.expectedUpdatedAt);
      await act(tx, scope, locked);
      // Setiap perubahan fulfillment menaikkan versi order (`expectedUpdatedAt` order.cancelLines,
      // `11` §6), lalu Invariant Q diperiksa (`11` §2.2).
      await tx.query(
        `UPDATE orders SET updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond')
          WHERE id = $1`,
        [locked.order.id],
      );
      await assertInvariantQ(tx, locked.order.id, scope.correlationId);
      return { result: await detail(tx, locked.fulfillment.id) };
    },
  );
}

// ---------------------------------------------------------------------------
// Mutation
// ---------------------------------------------------------------------------

/** `fulfillment.allocate`: `PENDING → ALLOCATED`; order `CONFIRMED → IN_FULFILLMENT`. */
export function allocateFulfillment(
  call: DomainCall,
  input: FulfillmentMutationInput,
): Promise<FulfillmentDetail> {
  return mutate(
    call,
    'fulfillment.allocate',
    ALLOCATE,
    { ...input },
    () => {},
    async (tx, scope, l) => {
      requireStatus(l.fulfillment, ['PENDING'], scope.correlationId);
      await changeFulfillmentStatus(tx, fscope(scope), {
        fulfillment: l.fulfillment,
        to: 'ALLOCATED',
        actor: userActor(scope),
      });
      if (l.order.status === 'CONFIRMED') {
        await transitionOrder(tx, {
          orderId: l.order.id,
          from: 'CONFIRMED',
          to: 'IN_FULFILLMENT',
          reason: 'FULFILLMENT_ALLOCATED',
          actor: { type: 'STAFF', id: scope.userId },
        });
      }
      await audit(
        tx,
        scope,
        'fulfillment.allocated',
        l.fulfillment.id,
        { status: 'PENDING', orderStatus: l.order.status },
        {
          status: 'ALLOCATED',
          orderStatus: l.order.status === 'CONFIRMED' ? 'IN_FULFILLMENT' : l.order.status,
        },
      );
    },
  );
}

/** `fulfillment.startPicking`: `ALLOCATED → PICKING`. */
export function startPicking(
  call: DomainCall,
  input: FulfillmentMutationInput,
): Promise<FulfillmentDetail> {
  return simpleTransition(call, 'fulfillment.startPicking', input, ['ALLOCATED'], 'PICKING');
}

/** `fulfillment.markPacked`: `PICKING → PACKED`. */
export function markPacked(
  call: DomainCall,
  input: FulfillmentMutationInput,
): Promise<FulfillmentDetail> {
  return simpleTransition(call, 'fulfillment.markPacked', input, ['PICKING'], 'PACKED');
}

function simpleTransition(
  call: DomainCall,
  operation: string,
  input: FulfillmentMutationInput,
  from: readonly FulfillmentStatus[],
  to: FulfillmentStatus,
): Promise<FulfillmentDetail> {
  return mutate(
    call,
    operation,
    PACK,
    { ...input },
    () => {},
    async (tx, scope, l) => {
      requireStatus(l.fulfillment, from, scope.correlationId);
      await changeFulfillmentStatus(tx, fscope(scope), {
        fulfillment: l.fulfillment,
        to,
        actor: userActor(scope),
      });
    },
  );
}

/** `fulfillment.markException`: `PICKING`/`PACKED → EXCEPTION`, alasan 3–500. */
export function markException(
  call: DomainCall,
  input: FulfillmentMutationInput & { reason: string },
): Promise<FulfillmentDetail> {
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  return mutate(
    call,
    'fulfillment.markException',
    PACK,
    { ...input },
    (errors) => {
      if ([...reason].length < 3 || [...reason].length > 500)
        errors.add('reason', '3–500 karakter');
    },
    async (tx, scope, l) => {
      requireStatus(l.fulfillment, ['PICKING', 'PACKED'], scope.correlationId);
      await changeFulfillmentStatus(tx, fscope(scope), {
        fulfillment: l.fulfillment,
        to: 'EXCEPTION',
        exceptionReason: reason,
        actor: userActor(scope),
      });
      await audit(
        tx,
        scope,
        'fulfillment.exception',
        l.fulfillment.id,
        { status: l.fulfillment.status },
        { status: 'EXCEPTION', reasonLength: [...reason].length },
      );
    },
  );
}

/** `fulfillment.resolveException`: `EXCEPTION → PICKING`/`PACKED`. */
export function resolveException(
  call: DomainCall,
  input: FulfillmentMutationInput & { to: string },
): Promise<FulfillmentDetail> {
  return mutate(
    call,
    'fulfillment.resolveException',
    PACK,
    { ...input },
    (errors) => {
      if (input.to !== 'PICKING' && input.to !== 'PACKED') errors.add('to', 'PICKING atau PACKED');
    },
    async (tx, scope, l) => {
      requireStatus(l.fulfillment, ['EXCEPTION'], scope.correlationId);
      await changeFulfillmentStatus(tx, fscope(scope), {
        fulfillment: l.fulfillment,
        to: input.to as FulfillmentStatus,
        actor: userActor(scope),
      });
    },
  );
}

export interface SplitInput extends FulfillmentMutationInput {
  lines: { fulfillmentLineId: string; qty: string }[];
}

/** `fulfillment.split` (`11` §4.3): hasil = fulfillment asal; id baru di `splitInto`. */
export function splitFulfillmentFlow(
  call: DomainCall,
  input: SplitInput,
): Promise<FulfillmentDetail> {
  const moves: SplitLine[] = [];
  return mutate(
    call,
    'fulfillment.split',
    ALLOCATE,
    { ...input },
    (errors) => {
      moves.length = 0;
      const lines: unknown = input.lines;
      if (!Array.isArray(lines) || lines.length < 1 || lines.length > MAX_SPLIT_LINES) {
        errors.add('lines', `1–${String(MAX_SPLIT_LINES)} baris`);
        return;
      }
      const seen = new Set<string>();
      for (const [i, raw] of lines.entries()) {
        const l = raw as { fulfillmentLineId?: unknown; qty?: unknown };
        const id = l.fulfillmentLineId;
        const qty = typeof l.qty === 'string' ? parseScaled(l.qty, QTY_SCALE) : null;
        if (typeof id !== 'string' || !isUuid(id) || seen.has(id.toLowerCase())) {
          errors.add(`lines.${String(i)}.fulfillmentLineId`, 'UUID unik');
        } else if (qty === null || qty <= 0n) {
          errors.add(`lines.${String(i)}.qty`, 'Desimal > 0, maks 6 digit pecahan');
        } else {
          seen.add(id.toLowerCase());
          moves.push({ fulfillmentLineId: id.toLowerCase(), qty });
        }
      }
    },
    async (tx, scope, l) => {
      const cid = scope.correlationId;
      requireStatus(l.fulfillment, ['PENDING', 'ALLOCATED', 'EXCEPTION'], cid);
      const own = l.lines.filter((x) => x.fulfillmentId === l.fulfillment.id);
      const errors = new FieldErrors();
      for (const [i, m] of moves.entries()) {
        const line = own.find((x) => x.id === m.fulfillmentLineId);
        if (line === undefined)
          errors.add(`lines.${String(i)}.fulfillmentLineId`, 'Bukan baris fulfillment ini');
        else if (m.qty >= effectiveQty(line)) {
          errors.add(`lines.${String(i)}.qty`, 'Harus kurang dari qty efektif baris');
        }
      }
      errors.throwIfAny(cid);
      const childId = await splitFulfillment(tx, fscope(scope), {
        fulfillment: l.fulfillment,
        lines: own,
        moves,
        actor: userActor(scope),
      });
      await audit(
        tx,
        scope,
        'fulfillment.split',
        l.fulfillment.id,
        { status: l.fulfillment.status },
        {
          status: l.fulfillment.status,
          toFulfillmentId: childId,
          lines: moves.map((m) => ({
            fulfillmentLineId: m.fulfillmentLineId,
            qty: formatScaled(m.qty, QTY_SCALE),
          })),
        },
      );
    },
  );
}

// ---------------------------------------------------------------------------
// Baca
// ---------------------------------------------------------------------------

export interface FulfillmentDetailLine {
  readonly id: string;
  readonly orderLineId: string;
  readonly lineNo: number;
  readonly skuId: string;
  readonly skuCode: string;
  readonly productName: string;
  readonly skuName: string;
  readonly qty: string;
  readonly qtyCancelled: string;
  readonly qtyEffective: string;
  /** SKU ber-stok (punya reservasi). */
  readonly tracked: boolean;
}

export interface FulfillmentDetail {
  readonly id: string;
  readonly fulfillmentNumber: string;
  readonly status: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly orderStatus: string;
  readonly warehouseId: string;
  readonly splitFromId: string | null;
  /** Fulfillment hasil pecah dari fulfillment ini. */
  readonly splitInto: readonly string[];
  readonly exceptionReason: string | null;
  readonly handedOverAt: string | null;
  readonly salesInvoiceId: string | null;
  readonly createdAt: string;
  /** Versi untuk `expectedUpdatedAt`. */
  readonly updatedAt: string;
  readonly lines: readonly FulfillmentDetailLine[];
  readonly history: readonly {
    readonly id: string;
    readonly eventType: string;
    readonly fromStatus: string | null;
    readonly toStatus: string | null;
    readonly actorType: string;
    readonly reason: string | null;
    readonly data: Record<string, unknown>;
    readonly occurredAt: string;
  }[];
}

const fmtQty = (n: bigint): string => formatScaled(n, QTY_SCALE);

async function detail(tx: PoolClient, fulfillmentId: string): Promise<FulfillmentDetail> {
  const { fulfillments, lines } = await readFulfillments(tx, [fulfillmentId]);
  const f = fulfillments[0] as FulfillmentRow;
  const { rows: o } = await tx.query<{ order_number: string; status: string }>(
    `SELECT order_number, status FROM orders WHERE id = $1`,
    [f.orderId],
  );
  const { rows: ol } = await tx.query<{
    id: string;
    line_no: number;
    sku_code: string;
    product_name: string;
    sku_name: string;
  }>(`SELECT id, line_no, sku_code, product_name, sku_name FROM order_lines WHERE order_id = $1`, [
    f.orderId,
  ]);
  const info = new Map(ol.map((r) => [r.id, r]));
  const children = await listSplitChildren(tx, f.id);
  const events = await listFulfillmentEvents(tx, f.id);
  return {
    id: f.id,
    fulfillmentNumber: f.fulfillmentNumber,
    status: f.status,
    orderId: f.orderId,
    orderNumber: o[0]?.order_number ?? '',
    orderStatus: o[0]?.status ?? '',
    warehouseId: f.warehouseId,
    splitFromId: f.splitFromId,
    splitInto: children,
    exceptionReason: f.exceptionReason,
    handedOverAt: iso(f.handedOverAt),
    salesInvoiceId: f.salesInvoiceId,
    createdAt: iso(f.createdAt) as string,
    updatedAt: iso(f.updatedAt) as string,
    lines: lines
      .map((l) => {
        const i = info.get(l.orderLineId);
        return {
          id: l.id,
          orderLineId: l.orderLineId,
          lineNo: i?.line_no ?? 0,
          skuId: l.skuId,
          skuCode: i?.sku_code ?? '',
          productName: i?.product_name ?? '',
          skuName: i?.sku_name ?? '',
          qty: l.qty,
          qtyCancelled: l.qtyCancelled,
          qtyEffective: fmtQty(effectiveQty(l)),
          tracked: l.reservationId !== null,
        };
      })
      .sort((a, b) => a.lineNo - b.lineNo),
    history: events.map((e) => ({
      id: e.id,
      eventType: e.eventType,
      fromStatus: e.fromStatus,
      toStatus: e.toStatus,
      actorType: e.actorType,
      reason: e.reason,
      data: e.data,
      occurredAt: iso(e.occurredAt) as string,
    })),
  };
}

async function runRead<T>(
  call: DomainCall,
  fn: (tx: PoolClient, scope: CompanyScope, set: ReadonlySet<string> | null) => Promise<T>,
): Promise<T> {
  const scope = requireCompanyScope(call.ctx);
  try {
    return await withResolvedContext(call.pool, call.ctx, async (tx) => {
      const set = await warehouseSet(tx, call.ctx, scope, READ);
      if (set === undefined)
        throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
      return fn(tx, scope, set);
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    return mapDatabaseError(error, scope.correlationId);
  }
}

/** `fulfillment.get` — scope gudang hanya gudangnya (di luar → `NOT_FOUND`). */
export function getFulfillment(
  call: DomainCall,
  input: { fulfillmentId?: unknown },
): Promise<FulfillmentDetail> {
  return runRead(call, async (tx, scope, set) => {
    const raw = input.fulfillmentId;
    if (typeof raw !== 'string' || !isUuid(raw)) throw notFound(scope.correlationId);
    const ref = await findFulfillmentRef(tx, raw);
    if (ref === null || (set !== null && !set.has(ref.warehouseId))) {
      throw notFound(scope.correlationId);
    }
    return detail(tx, raw.toLowerCase());
  });
}

export interface FulfillmentListInput {
  status?: string;
  warehouseId?: string;
  /** Awalan nomor order. */
  orderNumber?: string;
  cursor?: string;
  limit?: number;
}

export interface FulfillmentListItem {
  readonly id: string;
  readonly fulfillmentNumber: string;
  readonly status: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly warehouseId: string;
  readonly splitFromId: string | null;
  readonly lineCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** `fulfillment.list` — filter status, gudang, awalan nomor order; kursor. */
export function listFulfillments(
  call: DomainCall,
  input: FulfillmentListInput,
): Promise<{ items: FulfillmentListItem[]; nextCursor: string | null }> {
  return runRead(call, async (tx, scope, set) => {
    const errors = new FieldErrors();
    if (
      input.status !== undefined &&
      !(FULFILLMENT_STATUSES as readonly string[]).includes(input.status)
    ) {
      errors.add('status', 'Status fulfillment tidak dikenal');
    }
    checkUuid(errors, 'warehouseId', input.warehouseId, true);
    checkUuid(errors, 'cursor', input.cursor, true);
    if (
      input.orderNumber !== undefined &&
      (typeof input.orderNumber !== 'string' || !NUMBER_RE.test(input.orderNumber))
    ) {
      errors.add('orderNumber', 'Huruf besar/angka/-, maks 32');
    }
    if (
      input.limit !== undefined &&
      (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)
    ) {
      errors.add('limit', 'Bilangan bulat 1–100');
    }
    errors.throwIfAny(scope.correlationId);
    let warehouseIds: string[] | null = set === null ? null : [...set];
    if (input.warehouseId !== undefined) {
      const w = input.warehouseId.toLowerCase();
      warehouseIds = warehouseIds === null || warehouseIds.includes(w) ? [w] : [];
    }
    let orderIds: string[] | null = null;
    if (input.orderNumber !== undefined) {
      const { rows } = await tx.query<{ id: string }>(
        `SELECT id FROM orders WHERE order_number LIKE $1 || '%' ORDER BY id LIMIT $2`,
        [input.orderNumber, MAX_ORDER_MATCHES + 1],
      );
      if (rows.length > MAX_ORDER_MATCHES) {
        throw new AppError('VALIDATION_FAILED', 'Input tidak lolos validasi', scope.correlationId, {
          fieldErrors: { orderNumber: ['Awalan terlalu umum; ketik nomor order lebih lengkap'] },
        });
      }
      orderIds = rows.map((r) => r.id);
    }
    if (warehouseIds?.length === 0 || orderIds?.length === 0)
      return { items: [], nextCursor: null };
    const page = await pageFulfillments(tx, {
      ...(input.status === undefined ? {} : { status: input.status as FulfillmentStatus }),
      warehouseIds,
      orderIds,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      limit: input.limit ?? 50,
    });
    const ids = page.rows.map((r) => r.id);
    const { lines } = await readFulfillments(tx, ids);
    const counts = new Map<string, number>();
    for (const l of lines) counts.set(l.fulfillmentId, (counts.get(l.fulfillmentId) ?? 0) + 1);
    const { rows: numbers } = await tx.query<{ id: string; order_number: string }>(
      `SELECT id, order_number FROM orders WHERE id = ANY($1::uuid[])`,
      [[...new Set(page.rows.map((r) => r.orderId))]],
    );
    const numberOf = new Map(numbers.map((r) => [r.id, r.order_number]));
    return {
      items: page.rows.map((r) => ({
        id: r.id,
        fulfillmentNumber: r.fulfillmentNumber,
        status: r.status,
        orderId: r.orderId,
        orderNumber: numberOf.get(r.orderId) ?? '',
        warehouseId: r.warehouseId,
        splitFromId: r.splitFromId,
        lineCount: counts.get(r.id) ?? 0,
        createdAt: iso(r.createdAt) as string,
        updatedAt: iso(r.updatedAt) as string,
      })),
      nextCursor: page.nextCursor,
    };
  });
}
