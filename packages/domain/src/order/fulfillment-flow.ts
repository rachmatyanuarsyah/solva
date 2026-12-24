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
import type { CompanyScope, DomainCall, MutationOutcome } from '../catalog/mutation.js';
import { withResolvedContext } from '../context/resolve.js';
import type { RequestContext } from '../context/resolve.js';
import {
  FULFILLMENT_STATUSES,
  changeFulfillmentStatus,
  completeHandover,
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
import { issueSalesInvoice, readSalesInvoice } from '../accounting/invoices.js';
import type { SalesInvoiceGoodsLine } from '../accounting/invoices.js';
import { resolvePeriod } from '../accounting/periods.js';
import { assertPolicyApproved } from '../accounting/policy.js';
import { fulfillmentCogs, recordCostSnapshots } from '../inventory/cost-snapshots.js';
import { formatScaled, parseScaled, QTY_SCALE, VALUE_SCALE } from '../inventory/decimal.js';
import { companyToday } from '../inventory/doc-common.js';
import { postInventory } from '../inventory/posting.js';
import {
  activeReservationRemaining,
  listActivePhysicalWarehouseIds,
  resolveSellableWarehouses,
} from '../inventory/reservations.js';
import { goodsDeposit } from '../payment/allocation.js';
import { lockPaymentForOrder } from '../payment/lifecycle.js';
import { writeAudit } from '../audit/audit.js';
import type { AuditAction } from '../audit/audit.js';
import { loadActorWarehouseScopes } from '../rbac/enforce.js';
import { readWarehousePriority } from '../registry/parameters.js';
import { lineEventValue } from './line-value.js';
import { lockOrder, transitionOrder } from './payment-ops.js';

const READ = 'fulfillment.read';
const ALLOCATE = 'fulfillment.allocate';
const PACK = 'fulfillment.pack';
const HAND_OVER = 'fulfillment.handOver';
const COST_READ = 'inventory.cost.read';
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
  readonly order: {
    readonly id: string;
    readonly status: string;
    readonly orderNumber: string;
    readonly shippingAmount: string;
  };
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
  const order = await lockOrder(tx, ref.orderId, cid);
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

/** Kerangka mutation fulfillment: otorisasi → validasi → kunci → aksi → Invariant Q → hasil. */
function runFulfillmentMutation<A, R>(
  call: DomainCall,
  operation: string,
  permission: string,
  input: FulfillmentMutationInput & Record<string, unknown>,
  validate: (errors: FieldErrors) => void,
  act: (tx: PoolClient, scope: CompanyScope, locked: Locked) => Promise<A>,
  finish: (tx: PoolClient, locked: Locked, acted: A) => Promise<MutationOutcome<R>>,
): Promise<R> {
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
      const acted = await act(tx, scope, locked);
      // Setiap perubahan fulfillment menaikkan versi order (`expectedUpdatedAt` order.cancelLines,
      // `11` §6), lalu Invariant Q diperiksa (`11` §2.2).
      await tx.query(
        `UPDATE orders SET updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond')
          WHERE id = $1`,
        [locked.order.id],
      );
      await assertInvariantQ(tx, locked.order.id, scope.correlationId);
      return finish(tx, locked, acted);
    },
  );
}

/** Mutation yang hasilnya detail fulfillment terbaru. */
function mutate(
  call: DomainCall,
  operation: string,
  permission: string,
  input: FulfillmentMutationInput & Record<string, unknown>,
  validate: (errors: FieldErrors) => void,
  act: (tx: PoolClient, scope: CompanyScope, locked: Locked) => Promise<void>,
): Promise<FulfillmentDetail> {
  return runFulfillmentMutation(
    call,
    operation,
    permission,
    input,
    validate,
    act,
    async (tx, locked) => ({ result: await detail(tx, locked.fulfillment.id) }),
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
// Handover (`11` §5, ADR-013)
// ---------------------------------------------------------------------------

/** Nilai invoice dan COGS: scope company dan `inventory.cost.read` (`11` §4.1, §5). */
const canSeeValues = (ctx: RequestContext, permission: string): boolean =>
  companyWide(ctx, permission) && companyWide(ctx, COST_READ);

/** Invariant R (`11` §2.2) untuk reservasi baris fulfillment yang akan diserahkan. */
async function assertInvariantR(tx: PoolClient, l: Locked, cid: string): Promise<void> {
  const own = new Set(
    l.lines
      .filter((x) => x.fulfillmentId === l.fulfillment.id && effectiveQty(x) > 0n)
      .flatMap((x) => (x.reservationId === null ? [] : [x.reservationId])),
  );
  const open = new Set(
    l.all.filter((f) => f.status !== 'HANDED_OVER' && f.status !== 'CANCELLED').map((f) => f.id),
  );
  const remaining = await activeReservationRemaining(tx, [...own]);
  for (const id of own) {
    const lines = l.lines.filter((x) => x.reservationId === id && open.has(x.fulfillmentId));
    const sum = lines.reduce((a, x) => a + effectiveQty(x), 0n);
    if (sum !== parseScaled(remaining.get(id) ?? '0', QTY_SCALE)) {
      throw new AppError('CONFLICT', 'Reservasi tidak sesuai qty fulfillment', cid, {
        reason: 'RESERVATION_MISMATCH',
      });
    }
  }
}

interface HandoverOrderLine {
  id: string;
  line_no: number;
  product_name: string;
  sku_name: string;
  qty: string;
  qty_cancelled: string;
  unit_price: string;
  line_net_amount: string;
}

/** Baris barang invoice: nilai = pembagian kumulatif per order line (`11` §2.6). */
async function invoiceGoods(
  tx: PoolClient,
  l: Locked,
  own: readonly FulfillmentLineRow[],
): Promise<SalesInvoiceGoodsLine[]> {
  const { rows } = await tx.query<HandoverOrderLine>(
    `SELECT id, line_no, product_name, sku_name, qty::text, qty_cancelled::text,
            unit_price::text, line_net_amount::text
       FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
    [l.order.id],
  );
  const handedOver = new Set(l.all.filter((f) => f.status === 'HANDED_OVER').map((f) => f.id));
  const out: SalesInvoiceGoodsLine[] = [];
  for (const ol of rows) {
    const line = own.find((x) => x.orderLineId === ol.id);
    if (line === undefined) continue;
    const qty = effectiveQty(line);
    const before =
      (parseScaled(ol.qty_cancelled, QTY_SCALE) ?? 0n) +
      l.lines
        .filter((x) => x.orderLineId === ol.id && handedOver.has(x.fulfillmentId))
        .reduce((a, x) => a + effectiveQty(x), 0n);
    out.push({
      orderLineId: ol.id,
      fulfillmentLineId: line.id,
      skuId: line.skuId,
      description: [...`${ol.product_name} - ${ol.sku_name}`].slice(0, 300).join(''),
      qty: fmtQty(qty),
      unitPrice: ol.unit_price,
      netAmount: lineEventValue({
        lineNet: parseScaled(ol.line_net_amount, VALUE_SCALE) ?? 0n,
        lineQty: parseScaled(ol.qty, QTY_SCALE) ?? 0n,
        before,
        qty,
      }),
    });
  }
  return out;
}

export interface HandOverResult {
  readonly fulfillmentId: string;
  readonly status: 'HANDED_OVER';
  readonly invoiceId: string;
  readonly invoiceNumber: string;
  readonly orderStatus: 'PARTIALLY_FULFILLED' | 'FULFILLED';
  /** `null` tanpa scope company atau tanpa `inventory.cost.read`. */
  readonly cogs: string | null;
}

/**
 * `fulfillment.handOver`: issue stok WAC + konsumsi reservasi, P-03, `cost_snapshots`, invoice
 * + P-02, status fulfillment dan order, audit, dan event dalam satu transaksi (US-010 [K]).
 */
export async function handOverFulfillment(
  call: DomainCall,
  input: FulfillmentMutationInput,
): Promise<HandOverResult> {
  const result = await runFulfillmentMutation<HandOverResult, HandOverResult>(
    call,
    'fulfillment.handOver',
    HAND_OVER,
    { ...input },
    () => {},
    async (tx, scope, l) => {
      const cid = scope.correlationId;
      const f = l.fulfillment;
      requireStatus(f, ['ALLOCATED', 'PICKING', 'PACKED'], cid);
      if (l.order.status === 'CONFIRMED') {
        throw new AppError('INVALID_STATE_TRANSITION', 'Order tidak dapat diproses', cid, {
          reason: 'ORDER_NOT_FULFILLABLE',
        });
      }
      await assertInvariantR(tx, l, cid);
      const own = l.lines.filter((x) => x.fulfillmentId === f.id && effectiveQty(x) > 0n);
      const closes = !l.all.some(
        (o) => o.id !== f.id && o.status !== 'HANDED_OVER' && o.status !== 'CANCELLED',
      );

      // Urutan lock `11` §1.2: payment → kebijakan + periode → inventory → mapping → counter.
      const payment = await lockPaymentForOrder(tx, l.order.id);
      await assertPolicyApproved(tx, scope);
      const period = await resolvePeriod(tx, scope, { mode: 'CURRENT' });
      const today = await companyToday(tx, scope);

      const tracked = own.filter((x) => x.reservationId !== null);
      const posting =
        tracked.length === 0
          ? null
          : await postInventory(tx, scope, {
              postingType: 'ISSUE',
              sourceType: 'FULFILLMENT',
              sourceId: f.id,
              idempotencyKey: `FUL_HO:${f.id}`,
              documentDate: today,
              occurredAt: new Date().toISOString(),
              lines: tracked.map((x) => ({
                sourceLineId: x.id,
                warehouseId: f.warehouseId,
                skuId: x.skuId,
                movementType: 'ISSUE_OUT',
                quantity: fmtQty(effectiveQty(x)),
                consumeReservationId: x.reservationId as string,
              })),
            });
      const cogs =
        posting === null
          ? 0n
          : await recordCostSnapshots(tx, scope, {
              orderId: l.order.id,
              fulfillmentId: f.id,
              // SKU unik per order (keranjang dan order manual), jadi juga per fulfillment.
              lines: tracked.map((x) => ({
                orderLineId: x.orderLineId,
                fulfillmentLineId: x.id,
                posted: posting.lines.find((p) => p.skuId === x.skuId),
              })),
            });

      const invoice = await issueSalesInvoice(tx, scope, {
        orderId: l.order.id,
        orderNumber: l.order.orderNumber,
        fulfillmentId: f.id,
        invoiceDate: today,
        effectivePeriodId: period.periodId,
        goods: await invoiceGoods(tx, l, own),
        shippingAmount: l.order.shippingAmount,
        closingGoodsDeposit: !closes
          ? null
          : payment === null
            ? 0n
            : await goodsDeposit(tx, { payment, shippingAmount: l.order.shippingAmount }),
      });
      await completeHandover(tx, fscope(scope), {
        fulfillment: f,
        userId: scope.userId,
        inventoryPostingId: posting?.postingId ?? null,
        salesInvoiceId: invoice.invoiceId,
      });

      const orderStatus = closes ? 'FULFILLED' : 'PARTIALLY_FULFILLED';
      if (l.order.status !== orderStatus) {
        await transitionOrder(tx, {
          orderId: l.order.id,
          from: l.order.status,
          to: orderStatus,
          reason: 'FULFILLMENT_HANDED_OVER',
          actor: { type: 'STAFF', id: scope.userId },
        });
      }
      await audit(
        tx,
        scope,
        'fulfillment.handed_over',
        f.id,
        { status: f.status, orderStatus: l.order.status },
        {
          status: 'HANDED_OVER',
          orderStatus,
          inventoryPostingId: posting?.postingId ?? null,
          invoiceId: invoice.invoiceId,
          invoiceNumber: invoice.invoiceNumber,
        },
      );
      return {
        fulfillmentId: f.id,
        status: 'HANDED_OVER',
        invoiceId: invoice.invoiceId,
        invoiceNumber: invoice.invoiceNumber,
        orderStatus,
        cogs: formatScaled(cogs, VALUE_SCALE),
      };
    },
    async (_tx, l, r) => ({
      result: r,
      events: [
        {
          eventName: 'fulfillment.handed_over',
          aggregateType: 'fulfillment',
          aggregateId: r.fulfillmentId,
          payload: {
            fulfillmentId: r.fulfillmentId,
            orderId: l.order.id,
            invoiceId: r.invoiceId,
          },
        },
        ...(r.orderStatus === 'FULFILLED'
          ? [
              {
                eventName: 'order.fulfilled',
                aggregateType: 'order',
                aggregateId: l.order.id,
                payload: { orderId: l.order.id },
              },
            ]
          : []),
      ],
    }),
  );
  // Disaring setelah idempotency: replay oleh pemanggil lain mengikuti hak pemanggil itu.
  return canSeeValues(call.ctx, HAND_OVER) ? result : { ...result, cogs: null };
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
  readonly invoiceNumber: string | null;
  /** Nilai: `null` sebelum handover, tanpa scope company, atau tanpa `inventory.cost.read`. */
  readonly invoiceTotal: string | null;
  readonly cogs: string | null;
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

async function detail(
  tx: PoolClient,
  fulfillmentId: string,
  withValues = false,
): Promise<FulfillmentDetail> {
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
  const invoice = f.salesInvoiceId === null ? null : await readSalesInvoice(tx, f.salesInvoiceId);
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
    invoiceNumber: invoice?.invoiceNumber ?? null,
    invoiceTotal: withValues ? (invoice?.total ?? null) : null,
    cogs: withValues && invoice !== null ? await fulfillmentCogs(tx, f.id) : null,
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
    return detail(tx, raw.toLowerCase(), canSeeValues(call.ctx, READ));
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
